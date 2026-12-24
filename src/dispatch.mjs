// Safe escalation and owner-thread dispatch for unclaimed P0/P1 work.
// Structural walls enforced in code:
// - Dry-run by default (`dryRun: true`).
// - NEVER sends to a client chat, client-desk `page say`, or `assistant-reply` (only owner T3 threads or at-most-1/day self-note digest).
// - Optional house-configured guard notes (e.g. DEV-only scope) are stamped automatically on outgoing dispatches.
// - Deduped in `log` per (work, state) so no item nags repeatedly.
// - Owner lookup tables (OWNERS-NOW.md style) validate headers loudly and refuse to parse silently if table shape changed.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { board } from './gather.mjs'
import { home } from './house.mjs'
import { isReady, priorityRank } from './score.mjs'

const exec = promisify(execFile)

/** Parse a markdown owner routing table (`| What | T3 thread | ... |`), failing loudly if expected columns disappear. */
export function parseOwnersTable(markdown) {
  const lines = String(markdown ?? '').split('\n')
  const headerIdx = lines.findIndex((line) => /^\|\s*What\s*\|\s*T3 thread\s*\|/i.test(line))
  if (headerIdx < 0) throw new Error('owners table header changed: expected "| What | T3 thread | ..."')
  const entries = []
  for (const line of lines.slice(headerIdx + 2)) {
    if (!line.trim().startsWith('|')) break
    const cells = line.split('|').slice(1, -1).map((c) => c.trim())
    if (cells.length < 2 || !cells[0]) continue
    const uriMatch = cells[1].match(/t3-thread:\/\/v2\/[^/]+\/([^\s)]+)/i)
    const uuidMatch = cells[1].match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)
    const threadId = uriMatch?.[1] ?? uuidMatch?.[0] ?? null
    if (threadId) entries.push({ area: cells[0].replace(/\*\*/g, '').trim(), threadId })
  }
  return entries
}

/** Find a `t3` binary matching the running server version in `~/.t3/userdata/server-runtime.json`. */
export function resolveT3Binary(runtimeFile = path.join(os.homedir(), '.t3/userdata/server-runtime.json')) {
  try {
    const info = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'))
    const ver = info.serverVersion
    if (ver) {
      const versioned = path.join(os.homedir(), '.local/share/t3/versions', ver, 't3')
      if (fs.existsSync(versioned)) return versioned
    }
  } catch { /* fall through to PATH */ }
  return 't3'
}

/** Build a concise daily digest for the owner's own self-note channel (never a client channel). */
export function buildDigest(house, works, { maxItems = 8 } = {}) {
  const you = works.filter((w) => w.state === 'you').slice(0, 4)
  const urgent = works.filter((w) => isReady(w) && ['P0', 'P1'].includes(w.priority)).sort((a, z) => (z.score ?? 0) - (a.score ?? 0)).slice(0, maxItems)
  const review = works.filter((w) => w.state === 'review').slice(0, 4)
  const note = house.dispatch?.digest_note ? ` (${house.dispatch.digest_note})` : ''
  const lines = [`Task OS · ${house.name}${note}`]
  if (you.length) lines.push(`Waits on you (${you.length}):`, ...you.map((w) => `- ${w.id}: ${w.yours || w.title}`))
  if (review.length) lines.push(`To check (${review.length}):`, ...review.map((w) => `- ${w.id}: ${w.title} (${w.unverifiedProof?.ref ?? w.proof ?? 'unverified'})`))
  if (urgent.length) lines.push(`Unclaimed P0/P1 (${urgent.length}):`, ...urgent.map((w) => `- ${w.id} [${w.priority}]: ${w.title}`))
  if (lines.length === 1) lines.push('Nothing urgent waiting.')
  return lines.join('\n')
}

export async function dispatch(store, house, { dryRun = true, now = Date.now(), sendThread = null, sendSelfNote = null, digest = false } = {}) {
  const at = new Date(now).toISOString(), day = at.slice(0, 10)
  const works = board(store, house, { now })
  const cfg = house.dispatch ?? {}
  const minHours = Number(cfg.unclaimed_hours ?? 4)
  const owners = cfg.owners_file ? parseOwnersTable(fs.readFileSync(home(cfg.owners_file, house.folder), 'utf8')) : []

  // Dedup check: work+state already dispatched stays silent.
  const sent = new Set(store.all("select work, line from log where what = 'dispatched'").map((r) => `${r.work}\0${r.line?.split(' ')[0] ?? ''}`))
  const candidates = works.filter((w) => {
    if (!isReady(w)) return false
    if (!['P0', 'P1'].includes(w.priority)) return false
    if (w.days * 24 < minHours) return false
    if (sent.has(`${w.id}\0${w.state}`)) return false
    return true
  }).sort((a, z) => priorityRank(a.priority) - priorityRank(z.priority) || (z.score ?? 0) - (a.score ?? 0))

  const actions = [], skipped = []
  for (const work of candidates) {
    const hay = `${work.project ?? ''} ${work.desk ?? ''} ${work.title}`.toLowerCase()
    const owner = owners.find((entry) => hay.includes(entry.area.toLowerCase()))
    if (!owner) { skipped.push({ id: work.id, priority: work.priority, why: 'no owner thread matched (goes to daily digest)' }); continue }
    const guard = cfg.guard_note ? `\nScope: ${cfg.guard_note}` : ''
    const message = `[Task OS dispatch] ${work.id} [${work.priority}] ${work.title}${work.left ? `\nMissing: ${work.left}` : ''}${guard}\nClaim first: take_work(id="${work.id}", who="<your name>", run="<this thread id>")`
    actions.push({ id: work.id, priority: work.priority, state: work.state, area: owner.area, threadId: owner.threadId, message })
  }

  const executed = []
  if (!dryRun) {
    const t3 = resolveT3Binary()
    const deliver = sendThread ?? (async (threadId, message) => {
      const child = exec(t3, ['thread', 'send', threadId, '-'], { timeout: 30_000 })
      child.child.stdin.end(message)
      await child
    })
    for (const act of actions) {
      await deliver(act.threadId, act.message)
      store.log(at, act.id, 'dispatched', 'dispatch', `${act.state} -> ${act.threadId}`)
      executed.push({ id: act.id, threadId: act.threadId })
    }
  }

  let digestResult = null
  if (digest) {
    const alreadyToday = store.one("select 1 from log where what = 'digest' and at like ?", `${day}%`)
    const text = buildDigest(house, works)
    if (alreadyToday) {
      digestResult = { sent: false, why: 'already sent today (max 1/day)', text }
    } else if (dryRun) {
      digestResult = { sent: false, dryRun: true, text }
    } else {
      const deliverNote = sendSelfNote ?? (async (body) => {
        const child = exec('client-desk', ['self-note'], { timeout: 30_000 })
        child.child.stdin.end(body)
        await child
      })
      await deliverNote(text)
      store.log(at, null, 'digest', 'dispatch', day)
      digestResult = { sent: true, text }
    }
  }

  return { dryRun, candidates: candidates.length, actions, skipped, executed, digest: digestResult }
}
