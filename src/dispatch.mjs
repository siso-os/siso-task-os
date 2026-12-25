// Safe escalation, probe-verified daily founder brief (<=5 items), and owner-thread dispatch for unclaimed P0/P1 work.
// Structural walls enforced in code:
// - Dry-run by default (`dryRun: true`).
// - NEVER sends to a client chat, client-desk `page say`, or `assistant-reply` (only owner T3 threads or at-most-1/day self-note brief).
// - Separate delivery state (`brief_queued` / `brief_sent` / `brief_failed` in `log`) so a failed send retries cleanly while sent briefs dedupe 1/day.
// - Optional house-configured guard notes (e.g. DEV-only scope) are stamped automatically on outgoing dispatches.
// - Owner lookup tables validate headers loudly and refuse to parse silently if table shape changed.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { board } from './gather.mjs'
import { home } from './house.mjs'
import { compareUrgency, isReady, priorityRank } from './score.mjs'
import { mark } from './store.mjs'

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

/**
 * Run declarative read-only `house.probes` against candidate items (`[{ id, match, cmd, ok_pattern, expect_exit }]`).
 * Passing probes suppress already-solved items from the founder brief so zombies never nag.
 */
export async function runProbes(house, candidates, { runProbe = null } = {}) {
  const specs = Array.isArray(house?.probes) ? house.probes : []
  if (!specs.length || !candidates.length) return new Map()
  const runner = runProbe ?? (async (cmd, cwd) => {
    try {
      const { stdout, stderr } = await exec(cmd[0], cmd.slice(1), { timeout: 15_000, cwd })
      return { exit: 0, output: `${stdout}\n${stderr}` }
    } catch (error) {
      return { exit: typeof error.code === 'number' ? error.code : 1, output: `${error.stdout ?? ''}\n${error.stderr ?? ''}` }
    }
  })
  const cache = new Map(), resolved = new Map()
  for (const item of candidates) {
    const hay = `${item.title} ${item.yours ?? ''} ${item.left ?? ''}`
    for (const spec of specs) {
      if (!spec?.match || !Array.isArray(spec.cmd) || !spec.cmd.length) continue
      let re
      try { re = new RegExp(spec.match, 'iu') } catch { continue }
      if (!re.test(hay)) continue
      const key = JSON.stringify(spec.cmd)
      const outcome = cache.has(key) ? cache.get(key) : await runner(spec.cmd, house.folder)
      cache.set(key, outcome)
      const exitOk = outcome.exit === (spec.expect_exit ?? 0)
      const patternOk = spec.ok_pattern ? new RegExp(spec.ok_pattern, 'iu').test(outcome.output ?? '') : true
      if (exitOk && patternOk) {
        resolved.set(item.id, { probe: spec.id ?? spec.cmd[0], says: `probe ${spec.id ?? spec.cmd[0]} passed` })
        break
      }
    }
  }
  return resolved
}

function compileExclude(raw) {
  if (!raw) return null
  const list = Array.isArray(raw) ? raw.filter(Boolean) : [raw]
  if (!list.length) return null
  const compiled = []
  for (const pat of list) {
    try { compiled.push(new RegExp(String(pat), 'iu')) } catch { /* ignore invalid */ }
  }
  return compiled.length ? compiled : null
}

function excludedFromBrief(work, patterns) {
  if (!patterns?.length) return false
  const hay = `${work.title ?? ''} ${work.yours ?? ''} ${work.project ?? ''} ${work.desk ?? ''}`
  return patterns.some((re) => re.test(hay))
}

/**
 * Select and format the verified founder brief: strictly sorted by priority -> due date -> trust-decay score,
 * probe-filtered, exclude-filtered, and capped at `maxItems` total (default 5) so the owner reads it in <30s.
 */
export function selectBriefItems(works, { maxItems = 5, suppressed = new Set(), exclude = null } = {}) {
  const cap = Math.max(1, Number(maxItems) || 5)
  const excl = compileExclude(exclude)
  let excluded = 0
  const visible = works.filter((w) => {
    if (suppressed.has(w.id)) return false
    if (excludedFromBrief(w, excl)) { excluded++; return false }
    return true
  })
  const you = visible.filter((w) => w.state === 'you' || (w.yours && !['done', 'dropped', 'later'].includes(w.state))).sort(compareUrgency)
  const review = visible.filter((w) => w.state === 'review').sort(compareUrgency)
  const urgent = visible.filter((w) => (isReady(w) || (['lost', 'new', 'next', 'quiet'].includes(w.state) && !(w.blockedBy?.length) && !w.claim && !w.private)) && ['P0', 'P1'].includes(w.priority)).sort(compareUrgency)

  const picked = [], seen = new Set()
  const take = (list, role) => {
    for (const item of list) {
      if (picked.length >= cap) break
      if (seen.has(item.id)) continue
      seen.add(item.id)
      picked.push({ role, item })
    }
  }
  take(you, 'you')
  take(review, 'review')
  take(urgent, 'urgent')
  return {
    picked,
    totals: { you: you.length, review: review.length, urgent: urgent.length, suppressed: suppressed.size, excluded },
  }
}

function briefLine({ role, item, houseTag = null }, index = null) {
  const tag = [item.priority, item.due ? `due ${item.due.slice(0, 10)}` : null].filter(Boolean).join(' · ')
  const badge = tag ? ` [${tag}]` : ''
  const action = role === 'you' ? (item.yours || item.title) : role === 'review' ? `${item.title} (check: ${item.unverifiedProof?.ref ?? item.proof ?? 'unverified'})` : item.title
  const prefix = index != null ? `${index + 1}. ` : '- '
  const idPart = houseTag ? `[${houseTag} ${item.id}]` : item.id
  return `${prefix}${idPart}${badge}: ${action}`
}

/** Build a concise, urgency-sorted daily digest capped at `maxItems` (default 5) for the owner's self-note channel. */
export function buildDigest(house, works, { maxItems = 5, suppressed = new Set() } = {}) {
  const { picked, totals } = selectBriefItems(works, { maxItems, suppressed, exclude: house?.dispatch?.brief_exclude })
  const note = house.dispatch?.digest_note ? ` (${house.dispatch.digest_note})` : ''
  const lines = [`Task OS · ${house.name}${note}`]
  const groups = [
    ['you', 'Waits on you'],
    ['review', 'To check'],
    ['urgent', 'Unclaimed P0/P1'],
  ]
  for (const [role, heading] of groups) {
    const rows = picked.filter((entry) => entry.role === role)
    if (rows.length) lines.push(`${heading} (${rows.length}${totals[role] > rows.length ? ` of ${totals[role]}` : ''}):`, ...rows.map((r) => briefLine(r)))
  }
  if (lines.length === 1) lines.push('Nothing urgent waiting.')
  if (totals.suppressed) lines.push(`(${totals.suppressed} resolved by live probe)`)
  return lines.join('\n')
}

/**
 * Probe-verified daily founder brief with separate delivery state (`brief_queued` / `brief_sent` / `brief_failed`).
 * Retries cleanly if delivery fails; enforces max 1 sent brief per day per house.
 */
export async function brief(store, house, { dryRun = true, maxItems = 5, now = Date.now(), sendSelfNote = null, runProbe = null } = {}) {
  const at = new Date(now).toISOString(), day = at.slice(0, 10)
  const works = board(store, house, { now })
  const probeTargets = works.filter((w) => w.state === 'you' || w.state === 'review' || (isReady(w) && ['P0', 'P1'].includes(w.priority)))
  const probeResolved = await runProbes(house, probeTargets, { runProbe })
  const suppressed = new Set(probeResolved.keys())
  const { picked, totals } = selectBriefItems(works, { maxItems, suppressed, exclude: house?.dispatch?.brief_exclude })
  const text = buildDigest(house, works, { maxItems, suppressed })
  const hash = mark([day, picked.map((p) => [p.role, p.item.id])])

  const alreadySent = store.one("select 1 from log where what in ('digest', 'brief_sent') and at like ?", `${day}%`)
  if (alreadySent) {
    return { dryRun, sent: false, why: 'already sent today (max 1/day)', items: picked.map((p) => ({ role: p.role, id: p.item.id, priority: p.item.priority, due: p.item.due, score: p.item.score, bucket: p.item.bucket, title: p.item.title, yours: p.item.yours })), suppressed: [...probeResolved.entries()].map(([id, info]) => ({ id, ...info })), totals, text }
  }
  if (dryRun) {
    return { dryRun: true, sent: false, items: picked.map((p) => ({ role: p.role, id: p.item.id, priority: p.item.priority, due: p.item.due, score: p.item.score, bucket: p.item.bucket, title: p.item.title, yours: p.item.yours })), suppressed: [...probeResolved.entries()].map(([id, info]) => ({ id, ...info })), totals, text }
  }

  store.log(at, null, 'brief_queued', 'dispatch', `${day} ${hash.slice(0, 8)} (${picked.length} items)`)
  const deliverNote = sendSelfNote ?? (async (body) => {
    const child = exec('client-desk', ['self-note'], { timeout: 30_000 })
    child.child.stdin.end(body)
    await child
  })
  try {
    await deliverNote(text)
    store.log(at, null, 'brief_sent', 'dispatch', `${day} ${hash.slice(0, 8)} (${picked.length} items)`)
    return { dryRun: false, sent: true, items: picked.map((p) => ({ role: p.role, id: p.item.id, priority: p.item.priority, due: p.item.due, score: p.item.score, bucket: p.item.bucket, title: p.item.title, yours: p.item.yours })), suppressed: [...probeResolved.entries()].map(([id, info]) => ({ id, ...info })), totals, text }
  } catch (error) {
    store.log(at, null, 'brief_failed', 'dispatch', `${day} ${error.message.slice(0, 200)}`)
    throw error
  }
}

/**
 * Unified cross-house founder brief (`<=maxItems` total across all non-fenced houses).
 * Skips fenced/localOnly houses, deduplicates titles, numbers 1..N for easy voice reply, and logs delivery per house.
 */
export async function briefAll(entries, { dryRun = true, maxItems = 5, now = Date.now(), sendSelfNote = null, runProbe = null } = {}) {
  const at = new Date(now).toISOString(), day = at.slice(0, 10)
  const cap = Math.max(1, Number(maxItems) || 5)
  const active = entries.filter(({ house }) => !house?.privacy?.fenced && !house?.dispatch?.exclude_from_all)
  const pool = []
  let suppressedCount = 0
  const includedHouses = []
  const alreadySentHouses = []

  for (const { store, house } of active) {
    if (store.one("select 1 from log where what in ('digest', 'brief_sent') and at like ?", `${day}%`)) {
      alreadySentHouses.push(house.id)
    }
    includedHouses.push({ store, house })
    const works = board(store, house, { now })
    const probeTargets = works.filter((w) => w.state === 'you' || w.state === 'review' || (isReady(w) && ['P0', 'P1'].includes(w.priority)))
    const probeResolved = await runProbes(house, probeTargets, { runProbe })
    suppressedCount += probeResolved.size
    const suppressed = new Set(probeResolved.keys())
    const { picked } = selectBriefItems(works, { maxItems: cap * 2, suppressed, exclude: house?.dispatch?.brief_exclude })
    for (const p of picked) pool.push({ ...p, houseId: house.id, houseTag: house.name.toUpperCase() })
  }

  const roleRank = { you: 0, review: 1, urgent: 2 }
  pool.sort((a, z) => (roleRank[a.role] ?? 9) - (roleRank[z.role] ?? 9) || compareUrgency(a.item, z.item))

  const picked = [], seenTitles = new Set()
  for (const entry of pool) {
    if (picked.length >= cap) break
    const norm = String(entry.item.yours || entry.item.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    if (norm && seenTitles.has(norm)) continue
    if (norm) seenTitles.add(norm)
    picked.push(entry)
  }

  const names = includedHouses.map(({ house }) => house.name).join(' + ')
  const lines = [`Task OS · ${names || 'Portfolio'} (${day})`]
  if (picked.length) {
    picked.forEach((entry, idx) => lines.push(briefLine(entry, idx)))
  } else {
    lines.push('Nothing urgent waiting.')
  }
  if (suppressedCount) lines.push(`(${suppressedCount} resolved by live probe)`)
  const text = lines.join('\n')
  const hash = mark([day, picked.map((p) => [p.houseId, p.role, p.item.id])])
  const serializedItems = picked.map((p, idx) => ({ n: idx + 1, house: p.houseId, role: p.role, id: p.item.id, priority: p.item.priority, due: p.item.due, score: p.item.score, bucket: p.item.bucket, title: p.item.title, yours: p.item.yours }))

  if (alreadySentHouses.length && alreadySentHouses.length === includedHouses.length) {
    return { dryRun, sent: false, why: 'already sent today (max 1/day)', houses: includedHouses.map((e) => e.house.id), items: serializedItems, suppressed: suppressedCount, text }
  }
  if (dryRun) {
    return { dryRun: true, sent: false, houses: includedHouses.map((e) => e.house.id), items: serializedItems, suppressed: suppressedCount, text }
  }

  for (const { store } of includedHouses) store.log(at, null, 'brief_queued', 'dispatch', `${day} ${hash.slice(0, 8)} (${picked.length} items, portfolio)`)
  const deliverNote = sendSelfNote ?? (async (body) => {
    const child = exec('client-desk', ['self-note'], { timeout: 30_000 })
    child.child.stdin.end(body)
    await child
  })
  try {
    await deliverNote(text)
    for (const { store } of includedHouses) store.log(at, null, 'brief_sent', 'dispatch', `${day} ${hash.slice(0, 8)} (${picked.length} items, portfolio)`)
    return { dryRun: false, sent: true, houses: includedHouses.map((e) => e.house.id), items: serializedItems, suppressed: suppressedCount, text }
  } catch (error) {
    for (const { store } of includedHouses) store.log(at, null, 'brief_failed', 'dispatch', `${day} ${error.message.slice(0, 200)}`)
    throw error
  }
}

function loadOwners(cfg, folder) {
  if (Array.isArray(cfg.owners) && cfg.owners.length) return cfg.owners
  if (cfg.owners_json) {
    const parsed = JSON.parse(fs.readFileSync(home(cfg.owners_json, folder), 'utf8'))
    return Array.isArray(parsed) ? parsed : (parsed?.owners ?? [])
  }
  if (cfg.owners_file) return parseOwnersTable(fs.readFileSync(home(cfg.owners_file, folder), 'utf8'))
  return []
}

function matchOwner(owners, work) {
  const hay = `${work.project ?? ''} ${work.desk ?? ''} ${work.title ?? ''}`.toLowerCase()
  const repos = new Set((work.places ?? []).map((p) => String(p.facts?.repo ?? '').toLowerCase()).filter(Boolean))
  for (const entry of owners) {
    const threadId = entry?.threadId ?? entry?.thread_id ?? entry?.thread ?? null
    if (!threadId) continue
    const normalized = { ...entry, threadId, area: entry.area ?? entry.name ?? 'owner' }
    if (Array.isArray(entry.repos) && entry.repos.some((r) => {
      const low = String(r).toLowerCase()
      return repos.has(low) || [...repos].some((have) => have.endsWith(`/${low}`))
    })) return normalized
    if (Array.isArray(entry.projects) && entry.projects.some((p) => hay.includes(String(p).toLowerCase()))) return normalized
    if (Array.isArray(entry.keywords) && entry.keywords.some((kw) => {
      try { return new RegExp(String(kw), 'iu').test(hay) } catch { return hay.includes(String(kw).toLowerCase()) }
    })) return normalized
    if (!entry.repos && !entry.projects && !entry.keywords && entry.area && hay.includes(String(entry.area).toLowerCase())) return normalized
  }
  return null
}

export async function dispatch(store, house, { dryRun = true, now = Date.now(), sendThread = null, sendSelfNote = null, runProbe = null, digest = false, maxItems = 5 } = {}) {
  const at = new Date(now).toISOString()
  const works = board(store, house, { now })
  const cfg = house.dispatch ?? {}
  const minHours = Number(cfg.unclaimed_hours ?? 4)
  const maxActions = Math.max(1, Number(cfg.max_actions ?? 3))
  const owners = loadOwners(cfg, house.folder)

  // Dedup check: work+state already dispatched stays silent.
  const sent = new Set(store.all("select work, line from log where what = 'dispatched'").map((r) => `${r.work}\0${r.line?.split(' ')[0] ?? ''}`))
  const candidates = works.filter((w) => {
    if (!isReady(w)) return false
    if (!['P0', 'P1'].includes(w.priority)) return false
    if (w.days * 24 < minHours) return false
    if (sent.has(`${w.id}\0${w.state}`)) return false
    return true
  }).sort(compareUrgency)

  const actions = [], skipped = []
  for (const work of candidates) {
    const owner = matchOwner(owners, work)
    if (!owner) { skipped.push({ id: work.id, priority: work.priority, why: 'no owner thread matched (goes to daily digest)' }); continue }
    if (actions.length >= maxActions) { skipped.push({ id: work.id, priority: work.priority, why: `capped at max_actions=${maxActions}` }); continue }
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
    digestResult = await brief(store, house, { dryRun, maxItems, now, sendSelfNote, runProbe })
  }

  return { dryRun, candidates: candidates.length, actions, skipped, executed, digest: digestResult }
}
