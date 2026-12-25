// $0 live fleet adoption radar (`task-os fleet`):
// Strictly separates phantom handshakes, ambient hook/lease sync, organic agent tool calls, and real work outcomes
// so we never inflate adoption with session startup noise or background hooks.
import fs from 'node:fs'
import path from 'node:path'
import { home } from './house.mjs'
import { runSteps } from './steps.mjs'

const t3CountCache = new Map()
const T3_CACHE_TTL_MS = 60_000
const T3_COUNT = path.join(import.meta.dirname, 't3-count.mjs')

/** T3 Code's own numbers, or null when they can't be had: the rest of the report stands without them. */
function* countT3Runs(house, sinceIso, windowHours, now) {
  const chatSource = (house?.sources ?? []).find((s) => (s.kind === 'chats' || s.kind === 'orphans') && s.db)
  if (!chatSource?.db) return null
  const dbPath = home(chatSource.db, house.folder)
  if (!dbPath || !fs.existsSync(dbPath)) return null
  const cacheKey = `${dbPath}::${windowHours}`
  const cached = t3CountCache.get(cacheKey)
  if (cached && now - cached.at < T3_CACHE_TTL_MS) return cached.value
  const tail = Math.max(6000, Math.min(50000, Number(windowHours) * 400))
  const got = yield { cmd: process.execPath, args: ['--no-warnings', T3_COUNT, dbPath, sinceIso, String(tail)], timeout: 40_000 }
  if (got.status) return null
  const value = JSON.parse(got.stdout)
  if (value) t3CountCache.set(cacheKey, { at: now, value })
  return value
}

/** Build a structured adoption + outcome report for one house over the last `windowHours`. */
export const fleetReport = (store, house, opts) => runSteps(fleetSteps(store, house, opts))

export function* fleetSteps(store, house, { windowHours = 24, now = Date.now() } = {}) {
  const hours = Math.max(1, Number(windowHours) || 24)
  const sinceIso = new Date(now - hours * 3600_000).toISOString()

  const calls = store.all('select method, tool, kind, caller, run, client, via, ok, err_code, ms, work from mcp_call where at >= ?', sinceIso)
  const handshakes = calls.filter((c) => c.kind === 'handshake' || c.kind === 'discovery')
  const ambient = calls.filter((c) => (c.kind === 'read' || c.kind === 'write') && c.via === 'hook')
  const organic = calls.filter((c) => (c.kind === 'read' || c.kind === 'write') && c.via !== 'hook')
  const organicReads = organic.filter((c) => c.kind === 'read')
  const organicWrites = organic.filter((c) => c.kind === 'write')
  const organicErrors = organic.filter((c) => c.ok === 0)

  const byTool = {}
  const byClient = {}
  const byVia = {}
  const errorCounts = {}
  const organicRuns = new Set()
  const organicCallers = new Set()

  for (const c of organic) {
    const t = c.tool || c.method
    byTool[t] = (byTool[t] ?? 0) + 1
    const cli = c.client || 'unknown'
    byClient[cli] = (byClient[cli] ?? 0) + 1
    byVia[c.via || 'mcp'] = (byVia[c.via || 'mcp'] ?? 0) + 1
    if (c.run) organicRuns.add(c.run)
    if (c.caller) organicCallers.add(c.caller)
    if (c.ok === 0) {
      const code = c.err_code || 'error'
      errorCounts[code] = (errorCounts[code] ?? 0) + 1
    }
  }

  // Attempts, leases, and verified proofs within the window.
  const attempts = store.all('select work, who, run, via, status, failed from attempt where started_at >= ?', sinceIso)
  const activeClaims = store.all('select work, who, run, until from claim where until > ?', now)
  const proofs = store.all('select work, kind, by, ok, ran_by from proof where at >= ?', sinceIso)
  const liveLeases = store.all("select work, facts from place where state = 'running' and json_extract(facts, '$.lease_id') is not null")
    .map((r) => ({ work: r.work, facts: JSON.parse(r.facts ?? '{}') }))
    .filter((l) => !l.facts.frozen && (!l.facts.until || Date.parse(l.facts.until) > now))

  const openPrs = store.all("select ref, facts from place where source = 'github' and state = 'open'")
    .map((r) => ({ ref: r.ref, facts: JSON.parse(r.facts ?? '{}') }))
  const prRefs = new Set(openPrs.map((p) => p.ref))
  const prBranches = new Set(openPrs.filter((p) => p.facts.repo && p.facts.headRefName).map((p) => `${p.facts.repo}::${p.facts.headRefName}`))

  const leaseLinked = liveLeases.filter((l) => l.work != null).length
  const leaseOnOpenPr = liveLeases.filter((l) => {
    if (l.work != null) return false
    if (l.facts.pr_ref && prRefs.has(l.facts.pr_ref)) return true
    if (l.facts.repo && l.facts.branch && prBranches.has(`${l.facts.repo}::${l.facts.branch}`)) return true
    return false
  }).length
  const leaseOnly = liveLeases.length - leaseLinked - leaseOnOpenPr
  const failedRecorded = attempts.reduce((n, a) => {
    try { return n + (JSON.parse(a.failed ?? '[]').length > 0 ? 1 : 0) } catch { return n }
  }, 0)

  // Outcomes: preflight collisions/checks, verified closes split by verifier, and T3 ghost gap.
  const preflightCalls = organic.filter((c) => c.tool === 'preflight').length
  const verifiedCloses = {
    total: proofs.filter((p) => p.ok === 1).length,
    git_observe: proofs.filter((p) => p.ok === 1 && p.ran_by === 'git-observe').length,
    agent_proof: proofs.filter((p) => p.ok === 1 && p.kind !== 'person' && p.ran_by !== 'git-observe').length,
    person: proofs.filter((p) => p.ok === 1 && p.kind === 'person').length,
    unverified_to_review: proofs.filter((p) => p.ok === 0).length,
  }

  const t3 = yield* countT3Runs(house, sinceIso, hours, now)
  const trackedRuns = new Set([
    ...organicRuns,
    ...attempts.filter((a) => a.via !== 'lease').map((a) => a.run).filter(Boolean),
    ...activeClaims.map((c) => c.run).filter(Boolean),
  ])

  return {
    house: house?.id ?? 'unknown',
    window_hours: hours,
    since: sinceIso,
    handshakes_excluded: handshakes.length,
    ambient_hook_calls: ambient.length,
    organic: {
      calls: organic.length,
      reads: organicReads.length,
      writes: organicWrites.length,
      errors: organicErrors.length,
      unique_runs: organicRuns.size,
      unique_callers: organicCallers.size,
      by_tool: byTool,
      by_client: byClient,
      by_via: byVia,
      top_errors: Object.entries(errorCounts).sort((a, b) => b[1] - a[1]).slice(0, 5),
    },
    leases: {
      active: liveLeases.length,
      linked_to_work: leaseLinked,
      matched_to_open_pr: leaseOnOpenPr,
      lease_only_unlinked: leaseOnly,
      link_pct: liveLeases.length ? Math.round((leaseLinked / liveLeases.length) * 1000) / 10 : null,
    },
    attempts: {
      total: attempts.length,
      organic: attempts.filter((a) => a.via !== 'lease' && a.via !== 'hook').length,
      lease_sightings: attempts.filter((a) => a.via === 'lease').length,
      active_claims_now: activeClaims.length,
      with_failed_memory: failedRecorded,
    },
    outcomes: {
      preflight_checks: preflightCalls,
      verified_closes: verifiedCloses,
    },
    coverage: {
      tracked_runs: trackedRuns.size,
      t3_threads_in_window: t3?.threads ?? null,
      t3_runs_in_window: t3?.runs ?? null,
      t3_handoffs_in_window: t3?.handoffs ?? null,
      adoption_pct_of_t3_threads: t3?.threads ? Math.round((Math.min(t3.threads, trackedRuns.size) / t3.threads) * 1000) / 10 : null,
    },
  }
}

export function formatFleet(report) {
  const lines = [
    `FLEET ADOPTION · ${report.house} (last ${report.window_hours}h, since ${report.since.slice(0, 16)}Z)`,
    `Organic agent calls: ${report.organic.calls} (${report.organic.reads} reads, ${report.organic.writes} writes, ${report.organic.errors} errors) across ${report.organic.unique_runs} run(s) / ${report.organic.unique_callers} caller(s)`,
    `Excluded noise: ${report.handshakes_excluded} handshakes/discovery · ${report.ambient_hook_calls} ambient hook calls`,
    `Leases: ${report.leases.linked_to_work}/${report.leases.active} linked to work${report.leases.link_pct != null ? ` (${report.leases.link_pct}%)` : ''} · ${report.leases.matched_to_open_pr ?? 0} on open PRs · ${report.leases.lease_only_unlinked} lease-only`,
    `Attempts: ${report.attempts.organic} organic, ${report.attempts.lease_sightings} lease sightings, ${report.attempts.active_claims_now} live claim(s), ${report.attempts.with_failed_memory} with failed-try memory`,
    `Outcomes: ${report.outcomes.preflight_checks} preflight check(s) · ${report.outcomes.verified_closes.total} verified close(s) (${report.outcomes.verified_closes.agent_proof} agent, ${report.outcomes.verified_closes.git_observe} git-observe, ${report.outcomes.verified_closes.person} person, ${report.outcomes.verified_closes.unverified_to_review} to-review)`,
  ]
  if (report.coverage.t3_threads_in_window != null) {
    lines.push(`T3 coverage: ${report.coverage.tracked_runs}/${report.coverage.t3_threads_in_window} active thread(s) tracked (${report.coverage.adoption_pct_of_t3_threads ?? 0}%) · ${report.coverage.t3_runs_in_window} runs`)
  }
  const tools = Object.entries(report.organic.by_tool).sort((a, b) => b[1] - a[1]).slice(0, 6)
  if (tools.length) lines.push(`Top tools: ${tools.map(([k, v]) => `${k}=${v}`).join(', ')}`)
  const vias = Object.entries(report.organic.by_via).sort((a, b) => b[1] - a[1])
  if (vias.length) lines.push(`Channels: ${vias.map(([k, v]) => `${k}=${v}`).join(', ')}`)
  if (report.organic.top_errors.length) {
    lines.push(`Top errors: ${report.organic.top_errors.map(([k, v]) => `${k}=${v}`).join(', ')}`)
  }
  return lines.join('\n')
}
