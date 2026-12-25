// Generic, prose-free, privacy-fenced status projector (`task-os.client-status.v1`).
// Projects verified Task OS work progress (active claims/leases/open PRs, merged PRs/verified proofs, or verified deploy proofs)
// back to external client portals or block consumers without exposing internal text, quotes, people, or private items.
import { spawnSync } from 'node:child_process'
import { board } from './gather.mjs'
import { compileNever, houseNeverPatterns } from './privacy.mjs'
import { mark } from './store.mjs'

export const CLIENT_STATUS_SCHEMA = 'task-os.client-status.v1'
const CANONICAL_GH_REF = /^[a-z0-9_.-]+\/[a-z0-9_.-]+[!#]\d+$/i
const COMMIT_SHA = /^[0-9a-f]{7,40}$/i

const maxIso = (values) => {
  let best = 0
  for (const raw of values) {
    if (!raw) continue
    const ms = typeof raw === 'number' ? raw : Date.parse(String(raw))
    if (Number.isFinite(ms) && ms > best) best = ms
  }
  return best ? new Date(best).toISOString() : null
}

/** Sanitize evidence refs so tokens, query params, userinfo, and internal paths never leave the house. */
export function sanitizeRef(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return null
  if (CANONICAL_GH_REF.test(text)) return text.toLowerCase()
  if (COMMIT_SHA.test(text)) return `commit:${text.slice(0, 12).toLowerCase()}`
  if (/^https?:\/\//i.test(text)) {
    try {
      const parsed = new URL(text)
      if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) return null
      // Strip userinfo, query string, and fragment so signed URLs or tokens can never leak.
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
    } catch { return null }
  }
  return null
}

const unique = (list) => [...new Set(list.filter(Boolean))]

/**
 * Pure, deterministic projection of verified work status for one external source (e.g. a client portal).
 * Emits ONLY structured IDs, stage (`working` | `built` | `live_verified`), timestamps, and sanitized refs — zero prose.
 */
export function buildProjection(store, house, spec, { now = Date.now() } = {}) {
  const sourceId = String(spec?.source ?? '')
  const prefix = spec?.prefix !== undefined ? String(spec.prefix) : `${sourceId}:`
  const generatedAt = new Date(now).toISOString()
  const skipped = { private: 0, never_pattern: 0, not_progressed: 0, invalid_fence: 0 }

  // Fail closed if any house or projection `never` regex is invalid.
  const houseNever = compileNever(houseNeverPatterns(house))
  const specNever = compileNever(spec?.never_regex ?? [])
  if (!houseNever.ok || !specNever.ok) {
    skipped.invalid_fence = 1
    return {
      schema: CLIENT_STATUS_SCHEMA,
      house: house?.id ?? 'unknown',
      source: sourceId,
      generated_at: generatedAt,
      items: [],
      skipped,
      error: !houseNever.ok ? houseNever.reason : specNever.reason,
    }
  }
  const neverList = [...houseNever.list, ...specNever.list]

  const allBoard = board(store, house, { now })
  const proofsByWork = new Map()
  for (const row of store.all('select work, kind, ref, ok, checked_at, at from proof where ok = 1')) {
    const list = proofsByWork.get(row.work) ?? []
    list.push(row)
    proofsByWork.set(row.work, list)
  }
  const linksByWork = new Map()
  for (const row of store.all('select work, scheme, ref from link')) {
    const list = linksByWork.get(row.work) ?? []
    list.push(row)
    linksByWork.set(row.work, list)
  }
  const claimAtByWork = new Map(store.all('select work, at from claim where until > ?', now).map((r) => [r.work, r.at]))
  const leaseMovedById = new Map(
    store.all("select moved_at, facts from place where work is null and state = 'running' and json_extract(facts, '$.lease_id') is not null")
      .map((r) => [JSON.parse(r.facts).lease_id, r.moved_at]),
  )

  const items = []
  for (const work of allBoard) {
    const sourcePlaces = (work.places ?? []).filter((place) => place.source === sourceId)
    if (!sourcePlaces.length) continue

    // Hard privacy wall #1: explicit private flag on the work or ANY joined place drops every linked external ID.
    const isPrivate = work.private === true || (work.places ?? []).some((place) => place.facts?.private === true || place.private === true)
    if (isPrivate) {
      skipped.private += sourcePlaces.length
      continue
    }

    // Hard privacy wall #2: `never` regexes across all work & place text drop unconditionally.
    const corpus = [
      work.title, work.left, work.quote, work.proof, work.about, work.yours, work.project,
      ...(work.places ?? []).flatMap((place) => [place.title, place.url, place.ref, JSON.stringify(place.facts ?? {})]),
    ].filter(Boolean).join('\n')
    if (neverList.some((re) => re.test(corpus))) {
      skipped.never_pattern += sourcePlaces.length
      continue
    }

    // Strict proof ladder: NEVER promote to `live_verified` without a verified deploy proof; NEVER promote to `built` from chat-only `done`.
    const okProofs = proofsByWork.get(work.id) ?? []
    const deployProofs = okProofs.filter((p) => p.kind === 'deploy')
    const mergedPrs = (work.places ?? []).filter((p) => p.source === 'github' && p.state === 'merged')
    const buildProofs = okProofs.filter((p) => ['pr', 'commit', 'file', 'command', 'url'].includes(p.kind))
    const openPrs = (work.places ?? []).filter((p) => p.source === 'github' && p.state === 'open' && String(p.ref ?? '').includes('!'))
    const runningPlaces = (work.places ?? []).filter((p) => p.source !== sourceId && p.state === 'running')
    const claimUntilMs = work.claim?.until ? Date.parse(work.claim.until) : 0
    const activeClaim = work.claim && claimUntilMs > now ? work.claim : null

    let stage = null
    let evidenceKind = null
    let evidenceAt = null
    let evidenceRefs = []

    if (deployProofs.length > 0) {
      stage = 'live_verified'
      evidenceKind = 'deploy_proof'
      evidenceAt = maxIso(deployProofs.map((p) => p.checked_at || p.at))
      evidenceRefs = unique(deployProofs.map((p) => sanitizeRef(p.ref))).slice(0, 8)
    } else if (mergedPrs.length > 0 || buildProofs.length > 0) {
      stage = 'built'
      evidenceKind = mergedPrs.length > 0 ? 'merged_pr' : `${buildProofs[0].kind}_proof`
      evidenceAt = maxIso([
        ...mergedPrs.map((p) => p.moved || p.moved_at || p.seen_at),
        ...buildProofs.map((p) => p.checked_at || p.at),
      ])
      evidenceRefs = unique([
        ...mergedPrs.map((p) => sanitizeRef(p.ref)),
        ...buildProofs.map((p) => sanitizeRef(p.ref)),
      ]).slice(0, 8)
    } else if (activeClaim || openPrs.length > 0 || runningPlaces.length > 0) {
      stage = 'working'
      evidenceKind = openPrs.length > 0 ? 'open_pr' : activeClaim?.derived ? 'active_lease' : activeClaim ? 'active_claim' : 'active_run'
      const claimAt = activeClaim ? (activeClaim.derived ? leaseMovedById.get(activeClaim.run) : claimAtByWork.get(work.id)) : null
      evidenceAt = maxIso([
        claimAt,
        ...openPrs.map((p) => p.moved || p.moved_at || p.seen_at),
        ...runningPlaces.map((p) => p.moved || p.moved_at || p.seen_at),
      ])
      evidenceRefs = unique(openPrs.map((p) => sanitizeRef(p.ref))).slice(0, 8)
    }

    if (!stage || !evidenceAt) {
      skipped.not_progressed += sourcePlaces.length
      continue
    }

    const issueRefs = unique([
      ...(linksByWork.get(work.id) ?? []).filter((l) => l.scheme === 'github-issue').map((l) => sanitizeRef(l.ref)),
      ...(work.places ?? []).filter((p) => p.source === 'github' && /^[^!#]+#\d+$/.test(String(p.ref ?? ''))).map((p) => sanitizeRef(p.ref)),
    ]).slice(0, 12)

    for (const sourcePlace of sourcePlaces) {
      const rawRef = String(sourcePlace.ref ?? '')
      const externalId = prefix && rawRef.startsWith(prefix) ? rawRef.slice(prefix.length) : rawRef
      if (!externalId) continue
      items.push({
        external_id: externalId,
        work_id: work.id,
        stage,
        evidence_at: evidenceAt,
        evidence_kind: evidenceKind,
        evidence_refs: evidenceRefs,
        issue_refs: issueRefs,
      })
    }
  }

  items.sort((a, z) => a.external_id.localeCompare(z.external_id) || a.work_id.localeCompare(z.work_id))
  return {
    schema: CLIENT_STATUS_SCHEMA,
    house: house?.id ?? 'unknown',
    source: sourceId,
    generated_at: generatedAt,
    items,
    skipped,
  }
}

export const projectionDigest = (payload) => mark({
  schema: payload.schema,
  house: payload.house,
  source: payload.source,
  items: payload.items,
})

function defaultExec(cmd, input, timeoutMs) {
  const [bin, ...args] = cmd
  const got = spawnSync(bin, args, { input, encoding: 'utf8', timeout: timeoutMs })
  if (got.error) throw got.error
  if (got.status !== 0) {
    const err = (got.stderr || got.stdout || `exit ${got.status}`).trim().split('\n')[0].slice(0, 200)
    throw new Error(err)
  }
  return (got.stdout ?? '').trim()
}

/**
 * Run all enabled projections configured in `house.projections`.
 * Dry-run by default (`send: false`); deduplicates unchanged payloads via SHA-256 hash when sending.
 * Only skips a projection if its own `spec.source` is in `failedSources` — unrelated gather faults never freeze projections.
 */
export function runProjections(store, house, { send = false, force = false, only = null, failedSources = null, now = Date.now(), exec = defaultExec } = {}) {
  const at = new Date(now).toISOString()
  const specs = (house?.projections ?? []).filter((spec) => (only ? spec.id === only : spec.enabled !== false))
  const results = []
  const faults = []

  for (const spec of specs) {
    if (failedSources?.has(spec.source)) {
      results.push({ id: spec.id, status: 'skipped-source-fault', changed: false, items: 0, skipped: { private: 0, invalid_id: 0 } })
      continue
    }
    const payload = buildProjection(store, house, spec, { now })
    if (payload.error) {
      const msg = `projection ${spec.id}: ${payload.error}`
      faults.push(msg)
      results.push({ id: spec.id, status: 'blocked', error: payload.error, items: 0, skipped: payload.skipped })
      continue
    }
    const digest = projectionDigest(payload)
    const unchanged = store.kept('projection_hash', spec.id, digest) !== undefined

    if (!send) {
      results.push({ id: spec.id, status: 'dry-run', changed: !unchanged, items: payload.items.length, skipped: payload.skipped, payload })
      continue
    }
    if (unchanged && !force) {
      results.push({ id: spec.id, status: 'unchanged', changed: false, items: payload.items.length, skipped: payload.skipped })
      continue
    }
    try {
      const stdout = exec(spec.run, `${JSON.stringify(payload)}\n`, Number(spec.timeout_ms ?? 20_000))
      let parsed = null
      try { parsed = stdout ? JSON.parse(stdout) : null } catch { parsed = stdout || null }
      store.keep('projection_hash', spec.id, digest, { at, items: payload.items.length }, at)
      results.push({ id: spec.id, status: 'sent', changed: true, items: payload.items.length, skipped: payload.skipped, response: parsed })
    } catch (error) {
      const msg = `projection ${spec.id}: ${error.message}`
      faults.push(msg)
      results.push({ id: spec.id, status: 'failed', error: error.message, items: payload.items.length, skipped: payload.skipped })
    }
  }

  return { results, faults }
}
