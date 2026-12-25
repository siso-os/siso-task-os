// Priority normalization, trust-decay urgency scoring with sharp deadline ramps, active-constraint goal boost, blocker inheritance,
// discrete buckets (NOW/QUEUE/BACKLOG/REAP), and the ready frontier with protected far-work share (14 near, 4 year, 2 far per 20).
import { QUIET } from './state.mjs'

const DAY = 864e5
export const PRIORITIES = ['P0', 'P1', 'P2', 'P3']
export const PRIORITY_BOOST = { P0: 28, P1: 16, P2: 4, P3: 0 }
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

/** Sharp deadline urgency ramp: overdue (+30), <=2d (+24..30), <=7d (+18..24), <=14d (+10..18), <=30d (+4..10). */
function duePoints(dueMs, now) {
  if (!Number.isFinite(dueMs)) return 0
  const daysLeft = (dueMs - now) / DAY
  if (daysLeft <= 0) return 30
  if (daysLeft <= 2) return 24 + 6 * (1 - daysLeft / 2)
  if (daysLeft <= 7) return 18 + 6 * (1 - (daysLeft - 2) / 5)
  if (daysLeft <= 14) return 10 + 8 * (1 - (daysLeft - 7) / 7)
  if (daysLeft <= 30) return 4 + 6 * (1 - (daysLeft - 14) / 16)
  return 0
}

/**
 * Trust-decay freshness (replaces inverted age inflation):
 * fresh near-term asks peak at +6, decay gently across patience, and stale unprioritized items with no due date or dependents
 * decay negative (-10) into REAP instead of outranking real urgent work.
 */
function freshnessPoints(daysSince, { distance, patience, protectedItem }) {
  const far = distance === 'year' || distance === 'ten' || distance === 'hundred'
  if (far) return daysSince <= patience ? 2 : Math.max(0, 2 * (1 - (daysSince - patience) / Math.max(1, patience)))
  if (daysSince <= 2) return 6
  if (daysSince <= patience) return 6 - 4 * ((daysSince - 2) / Math.max(1, patience - 2))
  const decay = 2 - 12 * clamp((daysSince - patience) / Math.max(7, patience * 2), 0, 1)
  return protectedItem ? Math.max(0, decay) : decay
}

export function bucketOf(score, { priority, duePts, state, freshness }) {
  if (priority === 'P0' || duePts >= 18 || score >= 28) return 'NOW'
  if (state === 'you' && (priority === 'P1' || freshness >= 0)) return 'NOW'
  if (score >= 10) return 'QUEUE'
  if (score >= 0) return 'BACKLOG'
  return 'REAP'
}

/** Compute trust-decay urgency score, discrete bucket, and transparent breakdown for one work item. */
export function scoreItem(work, { now = Date.now(), quiet = QUIET, openDependents = 0, focusGoal = null } = {}) {
  const distance = work.distance ?? 'month'
  const patience = quiet[distance] ?? QUIET[distance] ?? 7
  const askedMs = Date.parse(work.asked ?? work.asked_at ?? work.made_at ?? new Date(now).toISOString())
  const daysSinceAsked = Math.max(0, (now - (Number.isFinite(askedMs) ? askedMs : now)) / DAY)

  const dueMs = work.due || work.due_at ? Date.parse(work.due ?? work.due_at) : NaN
  const due = duePoints(dueMs, now)
  const times = Math.max(1, Number(work.times || 1))
  const asked = 6 * (1 - Math.pow(2, -(times - 1)))
  const frees = 10 * (1 - Math.pow(2, -Math.max(0, openDependents)))
  const priority = normalizePriority(work.priority) ?? 'P2'
  const priorityPts = PRIORITY_BOOST[priority] ?? 4
  const protectedItem = priority === 'P0' || priority === 'P1' || Number.isFinite(dueMs) || times >= 2 || openDependents > 0 || work.state === 'moving'
  const freshness = freshnessPoints(daysSinceAsked, { distance, patience, protectedItem })
  const focusMatch = focusGoal != null && work.goal != null && String(work.goal) === String(focusGoal)
  const goalPts = work.goal ? (focusMatch ? 8 : work.kind === 'goal' ? 4 : 2) : 0
  const youPts = work.state === 'you' && (freshness >= 0 || priority === 'P0' || priority === 'P1' || due > 0) ? 6 : 0

  const total = priorityPts + due + freshness + asked + goalPts + youPts + frees
  const rounded = Math.round(total * 10) / 10
  return {
    score: rounded,
    bucket: bucketOf(rounded, { priority, duePts: due, state: work.state, freshness }),
    parts: {
      freshness: Math.round(freshness * 10) / 10,
      due: Math.round(due * 10) / 10,
      asked: Math.round(asked * 10) / 10,
      frees: Math.round(frees * 10) / 10,
      priority: priorityPts,
      goal: Math.round(goalPts * 10) / 10,
      you: youPts,
      inherited: 0,
    },
  }
}

/**
 * Score every item on a board and propagate blocker inheritance:
 * if item A unblocks item B, score(A) >= score(B) + 0.01.
 */
export function scoreBoard(works, { now = Date.now(), quiet = QUIET, freesMap = new Map(), openFreesCount = () => 0, focusGoal = null } = {}) {
  const byId = new Map()
  for (const work of works) {
    const openDeps = openFreesCount(work.id)
    const computed = scoreItem(work, { now, quiet, openDependents: openDeps, focusGoal })
    byId.set(work.id, { work, ...computed, openDeps })
  }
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
        if (entry.score >= 28) entry.bucket = 'NOW'
        else if (entry.score >= 10 && entry.bucket !== 'NOW') entry.bucket = 'QUEUE'
        changed = true
      }
    }
    if (!changed) break
  }
  return byId
}

export const isReady = (work) => (
  READY_STATES.has(work.state)
  && !(work.blockedBy?.length)
  && !work.claim
  && work.canHandOut !== false
  && !work.private
  && !work.yours
  && (work.contract?.wall ?? 'agent') === 'agent'
  && !(work.frozenWalls?.length)
)

/** Compare items for founder/ready ordering: priority first (explicit P0/P1), then nearest due date, then score desc. */
export function compareUrgency(a, z) {
  const pa = priorityRank(a.priority), pz = priorityRank(z.priority)
  if (pa !== pz) return pa - pz
  const da = a.due ? Date.parse(a.due) : Infinity, dz = z.due ? Date.parse(z.due) : Infinity
  if (da !== dz) return da - dz
  if ((z.score ?? 0) !== (a.score ?? 0)) return (z.score ?? 0) - (a.score ?? 0)
  return a.id < z.id ? -1 : a.id > z.id ? 1 : 0
}

/**
 * Return ready items ordered by score with protected far-work turn share (14 near, 4 year, 2 far per 20).
 * Empty buckets yield their slots to the highest-scoring remaining items so nothing is wasted.
 */
export function readyQueue(works, { limit = 60, quota = true, distance = null, project = null, find = null, onlyCheckable = false } = {}) {
  const words = find ? find.toLowerCase().split(/\s+/).filter(Boolean) : []
  const pool = works.filter((one) => {
    if (!isReady(one)) return false
    if (onlyCheckable && one.contract?.grade !== 'checkable') return false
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
