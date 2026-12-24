// Priority normalization, Taskwarrior-stretched urgency score across five distances with blocker inheritance, and the ready frontier
// with protected turn share for far work (14 near, 4 year, 2 ten/hundred-year per 20 picks).
import { QUIET } from './state.mjs'

const DAY = 864e5
export const PRIORITIES = ['P0', 'P1', 'P2', 'P3']
export const PRIORITY_BOOST = { P0: 14, P1: 8, P2: 2, P3: 0 }
export const READY_STATES = new Set(['lost', 'new', 'next', 'quiet'])

export function normalizePriority(raw) {
  if (raw == null || raw === '') return null
  const text = String(raw).trim().toUpperCase()
  if (PRIORITIES.includes(text)) return text
  if (/^P?0$|CRIT|URGENT|SEV0|BLOCKER/.test(text)) return 'P0'
  if (/^P?1$|HIGH|SEV1/.test(text)) return 'P1'
  if (/^P?2$|MED|NORMAL|SEV2/.test(text)) return 'P2'
  if (/^P?3$|LOW|MINOR|SEV3/.test(text)) return 'P3'
  return null
}

export const priorityRank = (priority) => {
  const n = PRIORITIES.indexOf(normalizePriority(priority) ?? 'P2')
  return n < 0 ? 2 : n
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

/** Compute raw urgency score and its transparent component breakdown for one work item. */
export function scoreItem(work, { now = Date.now(), quiet = QUIET, openDependents = 0 } = {}) {
  const distance = work.distance ?? 'month'
  const patience = quiet[distance] ?? QUIET[distance] ?? 7
  const askedMs = Date.parse(work.asked ?? work.asked_at ?? work.made_at ?? new Date(now).toISOString())
  const daysSinceAsked = Math.max(0, (now - (Number.isFinite(askedMs) ? askedMs : now)) / DAY)

  const late = 0.2 + 0.8 * Math.min(1, daysSinceAsked / (1.5 * Math.max(1, patience)))
  const dueMs = work.due || work.due_at ? Date.parse(work.due ?? work.due_at) : NaN
  const due = Number.isFinite(dueMs) ? clamp(1 - (dueMs - now) / (Math.max(1, patience) * DAY), 0, 1.5) : 0
  const times = Math.max(1, Number(work.times || 1))
  const asked = 1 - Math.pow(2, -(times - 1))
  const frees = 1 - Math.pow(2, -Math.max(0, openDependents))
  const priority = normalizePriority(work.priority) ?? 'P2'
  const priorityPts = PRIORITY_BOOST[priority] ?? 2
  const goalPts = work.goal ? (work.kind === 'goal' ? 1 : 0.5) : 0
  const age = Math.min(1, daysSinceAsked / 365)

  const own = 12 * late + 8 * due + 6 * asked + 5 * goalPts + 2 * age + priorityPts
  const total = own + 8 * frees
  return {
    score: Math.round(total * 10) / 10,
    parts: {
      late: Math.round(12 * late * 10) / 10,
      due: Math.round(8 * due * 10) / 10,
      asked: Math.round(6 * asked * 10) / 10,
      frees: Math.round(8 * frees * 10) / 10,
      priority: priorityPts,
      goal: Math.round(5 * goalPts * 10) / 10,
      age: Math.round(2 * age * 10) / 10,
      inherited: 0,
    },
  }
}

/**
 * Score every item on a board and propagate blocker inheritance:
 * if item A unblocks item B, score(A) >= score(B) + 0.01.
 */
export function scoreBoard(works, { now = Date.now(), quiet = QUIET, freesMap = new Map(), openFreesCount = () => 0 } = {}) {
  const byId = new Map()
  for (const work of works) {
    const openDeps = openFreesCount(work.id)
    const computed = scoreItem(work, { now, quiet, openDependents: openDeps })
    byId.set(work.id, { work, ...computed, openDeps })
  }
  // Fixed-point relaxation up to 16 hops for blocker inheritance.
  for (let pass = 0; pass < 16; pass++) {
    let changed = false
    for (const [id, entry] of byId) {
      let maxChild = 0
      for (const dep of freesMap.get(id) ?? []) {
        if (['done', 'dropped'].includes(dep.state)) continue
        const child = byId.get(dep.id)
        if (child && child.score > maxChild) maxChild = child.score
      }
      if (maxChild > 0 && maxChild + 0.01 > entry.score) {
        const next = Math.round((maxChild + 0.01) * 100) / 100
        entry.parts.inherited = Math.round((next - entry.score + entry.parts.inherited) * 100) / 100
        entry.score = next
        changed = true
      }
    }
    if (!changed) break
  }
  return byId
}

export const isReady = (work) => READY_STATES.has(work.state) && !(work.blockedBy?.length) && !work.claim

/**
 * Return ready items ordered by score with protected far-work turn share (14 near, 4 year, 2 far per 20).
 * Empty buckets yield their slots to the highest-scoring remaining items so nothing is wasted.
 */
export function readyQueue(works, { limit = 60, quota = true, distance = null, project = null, find = null } = {}) {
  const words = find ? find.toLowerCase().split(/\s+/).filter(Boolean) : []
  const pool = works.filter((one) => {
    if (!isReady(one)) return false
    if (distance && one.distance !== distance) return false
    if (project && (one.project ?? '').toLowerCase() !== project.toLowerCase()) return false
    if (words.length && !words.every((w) => `${one.id} ${one.title} ${one.left ?? ''} ${one.project ?? ''}`.toLowerCase().includes(w))) return false
    return true
  }).sort((a, z) => (z.score ?? 0) - (a.score ?? 0) || priorityRank(a.priority) - priorityRank(z.priority) || (a.id < z.id ? -1 : 1))

  if (!quota || distance || pool.length <= 1) return pool.slice(0, limit)

  const buckets = {
    near: pool.filter((one) => one.distance === 'now' || one.distance === 'month'),
    year: pool.filter((one) => one.distance === 'year'),
    far: pool.filter((one) => one.distance === 'ten' || one.distance === 'hundred'),
  }
  const picked = [], used = new Set()
  const takeFrom = (bucket, n) => {
    let took = 0
    while (bucket.length && took < n && picked.length < limit) {
      const next = bucket.shift()
      if (!used.has(next.id)) { used.add(next.id); picked.push(next); took++ }
    }
    return took
  }
  while (picked.length < limit && (buckets.near.length || buckets.year.length || buckets.far.length)) {
    const before = picked.length
    takeFrom(buckets.near, 14)
    takeFrom(buckets.year, 4)
    takeFrom(buckets.far, 2)
    // Fill any unspent slots of this 20-turn cycle from whatever remains, highest score first.
    const slack = Math.min(limit - picked.length, 20 - (picked.length - before))
    if (slack > 0) {
      const rest = [...buckets.near, ...buckets.year, ...buckets.far].sort((a, z) => (z.score ?? 0) - (a.score ?? 0))
      for (const item of rest.slice(0, slack)) {
        if (!used.has(item.id) && picked.length < limit) {
          used.add(item.id); picked.push(item)
          for (const key of ['near', 'year', 'far']) {
            const idx = buckets[key].indexOf(item); if (idx >= 0) buckets[key].splice(idx, 1)
          }
        }
      }
    }
    if (picked.length === before) break
  }
  return picked
}
