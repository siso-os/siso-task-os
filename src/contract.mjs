// Execution contracts, wall classification, frozen-wall/peer-collision detection, positive-only hand-out gating,
// and compact <=2,800-byte pull-value agent packets (verbatim owner quote, collisions, prior failed attempts, and checks).
import { createHash } from 'node:crypto'
import { buildRepoMap, canonicalRepo, pathsOverlap } from './paths.mjs'
import { near } from './join.mjs'

export const WALLS = ['agent', 'human_money', 'human_physical', 'human_publish', 'human_decision', 'unsure']
export const GRADES = ['checkable', 'scoped', 'bare']

const HUMAN_MONEY_RE = /\b(billing|invoice|credit\s*card|bank\s+account|wire\s+transfer|pay\s+for|purchase\s+plan|upgrade\s+plan|subscribe|pricing\s+tier|stripe\s+checkout|refund|budget\s+approval|still\s+charging|charging\s+(?:us|me|monthly)|cancel(?:ling|ing)?\s+(?:the\s+)?(?:server|subscription|plan|account)|auto[- ]?renew|payment\s+method)\b/i
const HUMAN_PHYSICAL_RE = /\b(plug\s+in|usb\s*3?\s*cable|physical\s+cable|face\s*id|touch\s*id|phone\s+code|sms\s+code|2fa\s+prompt|in\s+person|physical\s+key|hardware\s+token|apple\s+watch|on\s+your\s+phone)\b/i
const HUMAN_PUBLISH_RE = /\b(publish\s+app|oauth\s+consent|app\s+store\s+submit|send\s+as\s+founder|post\s+publicly|live\s+dns\s+cutover|email\s+client\s+directly|press\s+publish)\b/i
const HUMAN_DECISION_RE = /\b(awaiting\s+your\s+approval|needs?\s+your\s+(?:decision|sign[- ]?off|approval|go[- ]?ahead)|confirm\s+with\s+owner|waiting\s+on\s+founder)\b/i

export function contractHash(contract) {
  const canonical = {
    repo: contract.repo ?? null,
    base: contract.base ?? 'main',
    paths: [...(contract.paths ?? [])].sort(),
    accept: contract.accept ?? null,
    checks: [...(contract.checks ?? [])].sort(),
    guards: [...(contract.guards ?? [])].sort(),
    wall: contract.wall ?? 'unsure',
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 16)
}

/** Classify whether work is safe for autonomous agent hand-out or hits a human wall. */
export function classifyWall(work, places = [], explicitWall = null) {
  if (explicitWall && WALLS.includes(explicitWall)) return explicitWall
  if (work.yours) return 'human_decision'
  if (places.some((p) => p.state === 'needs-you' || p.facts?.needs_person === true)) return 'human_decision'
  const hay = `${work.said_title ?? work.title ?? ''} ${work.left_over ?? work.left ?? ''} ${work.quote ?? ''} ${work.about ?? ''}`
  if (HUMAN_MONEY_RE.test(hay)) return 'human_money'
  if (HUMAN_PHYSICAL_RE.test(hay)) return 'human_physical'
  if (HUMAN_PUBLISH_RE.test(hay)) return 'human_publish'
  if (HUMAN_DECISION_RE.test(hay)) return 'human_decision'
  return 'agent'
}

/** Infer a structured execution contract from existing work + places + house configuration (zero LLM calls). */
export function inferContract(work, places = [], house = null, existing = null) {
  if (existing && (existing.source === 'person' || existing.source === 'agent')) {
    const inferredWall = existing.source === 'person' ? existing.wall : classifyWall(work, places)
    const wall = existing.source === 'person'
      ? (existing.wall ?? 'unsure')
      : (inferredWall && inferredWall.startsWith('human_') ? inferredWall : (existing.wall ?? 'unsure'))
    const parsed = {
      repo: existing.repo ?? null,
      base: existing.base ?? 'main',
      paths: Array.isArray(existing.paths) ? existing.paths : JSON.parse(existing.paths ?? '[]'),
      accept: existing.accept ?? null,
      checks: Array.isArray(existing.checks) ? existing.checks : JSON.parse(existing.checks ?? '[]'),
      guards: Array.isArray(existing.guards) ? existing.guards : JSON.parse(existing.guards ?? '[]'),
      wall,
      grade: existing.grade ?? 'bare',
      hash: existing.hash,
      source: existing.source,
    }
    return parsed
  }

  const repoMap = buildRepoMap(house)
  const houseRepos = new Set([...repoMap.values()])
  let repo = null
  for (const p of places) {
    const cand = canonicalRepo(p.facts?.repo ?? p.facts?.project ?? null, { repoMap })
    if (cand && (!houseRepos.size || houseRepos.has(cand))) { repo = cand; break }
    const refMatch = String(p.ref ?? '').match(/^([a-z0-9_.-]+\/[a-z0-9_.-]+)[#!]\d+$/i)
    if (refMatch) {
      const rc = canonicalRepo(refMatch[1], { repoMap })
      if (rc && (!houseRepos.size || houseRepos.has(rc))) { repo = rc; break }
    }
  }
  if (!repo && work.project) {
    const cand = canonicalRepo(work.project, { repoMap })
    if (cand && (!houseRepos.size || houseRepos.has(cand))) repo = cand
  }

  const paths = []
  for (const p of places) {
    if (Array.isArray(p.facts?.paths)) for (const one of p.facts.paths) if (one && !paths.includes(one)) paths.push(one)
  }
  const accept = (work.about || work.left_over || work.left || work.said_title || work.title || '').trim() || null
  // Only named check IDs declared in house.json are allowed — never arbitrary shell strings from DB text.
  const houseChecks = house?.checks && typeof house.checks === 'object' ? Object.keys(house.checks) : []
  const checks = repo && houseChecks.length
    ? houseChecks.filter((cid) => {
        const spec = house.checks[cid]
        if (spec?.repo && canonicalRepo(spec.repo, { repoMap }) !== repo) return false
        if (Array.isArray(spec?.for) && spec.for.length) {
          return paths.length > 0 && pathsOverlap(spec.for, paths)
        }
        return true
      }).slice(0, 3)
    : []
  const guards = Array.isArray(house?.guards) ? house.guards.filter(Boolean) : []

  let wall = classifyWall(work, places)
  // If a house configures repos and explicitly asks for repo-scoped readiness, unlinked non-repo work stays `unsure`.
  if (wall === 'agent' && house?.require_repo_ready && houseRepos.size > 0 && !repo && !places.some((p) => p.source === 'typed')) {
    wall = 'unsure'
  }
  const grade = repo && accept && checks.length ? 'checkable' : (repo || paths.length) && accept ? 'scoped' : 'bare'
  const built = { repo, base: 'main', paths, accept, checks, guards, wall, grade, source: 'inferred' }
  return { ...built, hash: contractHash(built) }
}

/** Persist an explicit or inferred contract row for a work item. */
export function saveContract(store, workId, contract, at = new Date().toISOString()) {
  const hash = contract.hash ?? contractHash(contract)
  store.run(
    `insert into contract (work, parent, repo, base, paths, accept, checks, guards, wall, grade, hash, source, at)
     values (?,?,?,?,?,?,?,?,?,?,?,?,?)
     on conflict (work) do update set
       parent = coalesce(excluded.parent, contract.parent), repo = excluded.repo, base = excluded.base, paths = excluded.paths, accept = excluded.accept,
       checks = excluded.checks, guards = excluded.guards, wall = excluded.wall, grade = excluded.grade,
       hash = excluded.hash, source = excluded.source, at = excluded.at`,
    workId, contract.parent ?? null, contract.repo ?? null, contract.base ?? 'main', JSON.stringify(contract.paths ?? []),
    contract.accept ?? null, JSON.stringify(contract.checks ?? []), JSON.stringify(contract.guards ?? []),
    contract.wall ?? 'unsure', contract.grade ?? 'bare', hash, contract.source ?? 'inferred', at,
  )
  return { ...contract, hash }
}

/** Check house-configured `walls` AND live frozen policy leases (`facts.frozen === true`) for any overlap. */
export function checkFrozenWalls(store, house, { repo = null, paths = [], title = '', now = Date.now(), snapshot = null } = {}) {
  const repoMap = snapshot?.repoMap ?? buildRepoMap(house)
  const targetRepo = canonicalRepo(repo, { repoMap })
  const hits = []

  // 1. Static walls declared in house.json (`walls: [{ id, repo, paths, keywords, reason }]`).
  for (const wall of house?.walls ?? []) {
    if (!wall) continue
    const wRepo = wall.repo ? canonicalRepo(wall.repo, { repoMap }) : null
    if (wRepo && targetRepo && wRepo !== targetRepo) continue
    if (wRepo && !targetRepo && !wall.keywords?.length) continue
    let matched = false
    if (wall.paths?.length && paths?.length && pathsOverlap(wall.paths, paths)) matched = true
    else if (wall.keywords?.length && title) {
      matched = wall.keywords.some((kw) => {
        try { return new RegExp(kw, 'i').test(title) } catch { return title.toLowerCase().includes(String(kw).toLowerCase()) }
      })
    } else if (wRepo && targetRepo && wRepo === targetRepo && !wall.paths?.length && !wall.keywords?.length) {
      matched = true
    }
    if (matched) hits.push({ id: wall.id ?? 'house-wall', kind: 'house-wall', repo: wRepo, paths: wall.paths ?? [], reason: wall.reason ?? 'Frozen wall in house.json' })
  }

  // 2. Live frozen/dropped policy leases stored in `place` (`facts.frozen = true`).
  const frozenRows = snapshot?.frozenRows ?? store.all("select ref, title, facts from place where state = 'running' and json_extract(facts, '$.lease_id') is not null and json_extract(facts, '$.frozen') = 1")
  for (const row of frozenRows) {
    const f = row._facts ?? JSON.parse(row.facts ?? '{}')
    if (f.until && Date.parse(f.until) <= now) continue
    const lRepo = row._repo !== undefined ? row._repo : canonicalRepo(f.repo, { repoMap })
    if (lRepo && targetRepo && lRepo !== targetRepo) continue
    const lPaths = Array.isArray(f.paths) ? f.paths : []
    const overlapPaths = lPaths.length && paths?.length && pathsOverlap(lPaths, paths)
    const overlapTitle = !paths?.length && title && near(title, [{ id: row.ref, title: row.title }], 1, 0.55).length > 0
    if (overlapPaths || overlapTitle) {
      hits.push({ id: f.lease_id ?? row.ref, kind: 'frozen-lease', repo: lRepo, paths: lPaths, owner: f.who ?? null, reason: row.title })
    }
  }
  return hits
}

/** Find active peer claims, live non-frozen path leases, or open PRs colliding with the given scope. */
export function findPeerCollisions(store, house, { workId = null, repo = null, paths = [], title = '', run = null, now = Date.now(), snapshot = null } = {}) {
  const repoMap = snapshot?.repoMap ?? buildRepoMap(house)
  const targetRepo = canonicalRepo(repo, { repoMap })
  const collisions = []

  // 1. Live active claims on the exact work item or overlapping repo/paths.
  const activeClaims = snapshot?.activeClaims ?? store.all('select c.work, c.who, c.run, c.until, w.title, ct.repo, ct.paths from claim c join work w on w.id = c.work left join contract ct on ct.work = c.work where c.until > ?', now)
  for (const c of activeClaims) {
    if (run && c.run === run) continue
    if (workId && c.work === workId) {
      collisions.push({ kind: 'claim', work: c.work, who: c.who, until: new Date(c.until).toISOString(), title: c.title, reason: 'already claimed' })
      continue
    }
    const cRepo = c._repo !== undefined ? c._repo : canonicalRepo(c.repo, { repoMap })
    const cPaths = c._paths ?? JSON.parse(c.paths ?? '[]')
    if (targetRepo && cRepo && targetRepo === cRepo && paths?.length && cPaths.length && pathsOverlap(paths, cPaths)) {
      collisions.push({ kind: 'claim', work: c.work, who: c.who, until: new Date(c.until).toISOString(), title: c.title, paths: cPaths, reason: 'overlapping active claim paths' })
    }
  }

  // 2. Live non-frozen leases from the path-lease plane.
  const leaseRows = snapshot?.leaseRows ?? store.all("select work, ref, title, url, facts from place where state = 'running' and json_extract(facts, '$.lease_id') is not null")
  for (const row of leaseRows) {
    const f = row._facts ?? JSON.parse(row.facts ?? '{}')
    if (f.frozen) continue
    if (f.until && Date.parse(f.until) <= now) continue
    if (run && (f.thread_id === run || f.lease_id === run)) continue
    const lRepo = row._repo !== undefined ? row._repo : canonicalRepo(f.repo, { repoMap })
    const lPaths = Array.isArray(f.paths) ? f.paths : []
    const sameWork = workId && row.work === workId
    const pathHit = targetRepo && lRepo && targetRepo === lRepo && paths?.length && lPaths.length && pathsOverlap(paths, lPaths)
    const titleHit = !sameWork && !pathHit && title && (!targetRepo || !lRepo || targetRepo === lRepo) && near(title, [{ id: row.ref, title: row.title }], 1, 0.55).length > 0
    if (sameWork || pathHit || titleHit) {
      collisions.push({
        kind: 'lease',
        lease_id: f.lease_id,
        work: row.work ?? null,
        who: f.who ?? 'agent',
        repo: lRepo,
        paths: lPaths,
        pr: f.pr_ref ?? row.url ?? null,
        until: f.until ?? null,
        title: row.title,
        reason: sameWork ? 'linked lease' : pathHit ? 'overlapping lease paths' : 'similar lease goal',
      })
    }
  }
  return collisions
}

/** Positive-only gate deciding whether an item may be handed out to an autonomous agent via `ready_work` / `next_work`. */
export function canHandOut(item, { house = null, failedCount = 0 } = {}) {
  const reasons = []
  if (!['lost', 'new', 'next', 'quiet'].includes(item.state)) reasons.push(`state:${item.state}`)
  if (item.blockedBy?.length) reasons.push(`blocked:${item.blockedBy.map((b) => b.id).join(',')}`)
  if (item.claim) reasons.push(`claimed:${item.claim.who}`)
  if (item.private) reasons.push('private')
  if (item.yours) reasons.push('needs_person')
  if (item.places?.some((p) => p.state === 'needs-you' || p.facts?.needs_person === true)) reasons.push('needs_person_place')
  const wall = item.contract?.wall ?? 'agent'
  if (wall !== 'agent') reasons.push(`wall:${wall}`)
  if (item.frozenWalls?.length) reasons.push(`frozen:${item.frozenWalls[0].id}`)
  if (item.peerCollisions?.length) reasons.push(`peer:${item.peerCollisions[0].who}`)
  if (item.places?.some((p) => p.state === 'open' && /!(\d+)$/.test(p.ref ?? ''))) reasons.push('open_pr')
  if (failedCount >= 2) reasons.push(`failed_attempts:${failedCount}`)
  if (house?.require_repo_ready) {
    const repoMap = buildRepoMap(house)
    const allowed = new Set([...repoMap.values()])
    if (allowed.size && (!item.contract?.repo || !allowed.has(item.contract.repo))) reasons.push('unscoped_repo')
  }
  return { ok: reasons.length === 0, reasons }
}

/** Build a compact (<=2,800 bytes) pull-value checkout packet for an agent claiming or inspecting a work item. */
export function buildPacket(store, house, item, { claim = null, now = Date.now(), maxBytes = 2800 } = {}) {
  const contract = item.contract ?? inferContract(item, item.places ?? [], house)
  const attempts = store.all('select id, who, run, via, status, note, failed, next_step, needs, started_at, ended_at from attempt where work = ? order by id desc limit 5', item.id)
  const walls = item.frozenWalls ?? checkFrozenWalls(store, house, { repo: contract.repo, paths: contract.paths, title: item.title, now })
  const collisions = item.peerCollisions ?? findPeerCollisions(store, house, { workId: item.id, repo: contract.repo, paths: contract.paths, title: item.title, run: claim?.run ?? null, now })

  const lines = []
  lines.push(`${item.id} · ${item.priority ? `[${item.priority}] ` : ''}${item.title}`)
  if (claim) {
    lines.push(`Claim: token ${claim.token}${claim.attempt ? ` · attempt #${claim.attempt}` : ''} · until ${new Date(claim.until).toISOString()}`)
  }
  if (item.quote) lines.push(`Owner asked (${(item.asked ?? '').slice(0, 10) || 'unknown'}): "${String(item.quote).slice(0, 320)}"`)
  if (contract.accept && contract.accept !== item.title) lines.push(`Done when: ${contract.accept.slice(0, 260)}`)
  lines.push(`Contract: wall=${contract.wall} · grade=${contract.grade} · hash=${contract.hash}${contract.repo ? ` · repo=${contract.repo}` : ''}${contract.paths?.length ? ` · paths=${contract.paths.slice(0, 4).join(',')}` : ''}`)
  if (contract.checks?.length) lines.push(`Checks: ${contract.checks.join(', ')}`)
  if (item.due) lines.push(`Due: ${item.due.slice(0, 10)}`)
  if (walls.length) {
    lines.push(`WALLS (${walls.length}): ${walls.slice(0, 2).map((w) => `${w.id}: ${w.reason}`).join(' | ')}`)
  }
  if (collisions.length) {
    lines.push(`PEERS (${collisions.length}): ${collisions.slice(0, 3).map((c) => `${c.who} (${c.kind}: ${c.reason}${c.pr ? `, ${c.pr}` : ''})`).join(' | ')}`)
  }
  // The next step stands on a line of its own: a long list of what failed may not push it out.
  const tries = attempts.filter((a) => !claim || a.id !== claim.attempt).slice(0, 4).map((a) => {
    const failed = (() => { try { return JSON.parse(a.failed ?? '[]') } catch { return [] } })()
    const bits = [`${a.who} [${a.status}/${a.via} ${(a.started_at ?? '').slice(0, 10)}]`]
    if (failed.length) bits.push(`failed: ${failed.slice(0, 2).join('; ')}`)
    if (a.note && !a.next_step) bits.push(a.note)
    return `- ${bits.join(' · ').slice(0, 220)}${a.next_step ? `\n  next: ${a.next_step}` : ''}`
  })
  if (tries.length) tries[0] = `Prior attempts:\n${tries[0]}`
  const rest = []
  if (item.needs?.length) rest.push(`Needs: ${item.needs.slice(0, 4).map((n) => `${n.id}(${n.state})`).join(', ')}`)
  if (item.frees?.length) rest.push(`Unblocks: ${item.frees.slice(0, 4).map((n) => `${n.id}(${n.state})`).join(', ')}`)
  const placeLines = (item.places ?? []).slice(0, 4).map((p) => `- ${p.source}: ${p.title} (${p.state})${p.url ? ` ${p.url}` : ''}`)
  if (placeLines.length) rest.push('Places:', ...placeLines)

  return fitPacket(lines.join('\n'), tries, rest, maxBytes)
}

const CUT = '\n...(truncated)'
const bytes = (text) => Buffer.byteLength(text, 'utf8')
/** The start of a text, in whole letters. */
const startOf = (text, most) => bytes(text) <= most ? text : Buffer.from(text, 'utf8').subarray(0, Math.max(0, most)).toString('utf8').replace(/\uFFFD+$/, '')

/** Over the limit, the last lines go first, and whole. The newest attempt always stays: what comes before it gives way instead. */
function fitPacket(head, tries, rest, most) {
  const all = [head, ...tries, ...rest].join('\n')
  if (bytes(all) <= most) return all
  const room = most - bytes(CUT), [newest, ...older] = tries
  let text = newest ? `${startOf(head, room - bytes(newest) - 1)}\n${newest}` : startOf(head, room)
  for (const part of [...older, ...rest]) {
    if (bytes(text) + 1 + bytes(part) > room) break
    text += `\n${part}`
  }
  return text + CUT
}
