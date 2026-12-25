// $0 directional compass for agents (two-tier for prompt-cache stability):
// - Tier A (`staticCompass`): byte-stable Turn-0 North Star (focus_goal, dream, walls; zero timestamps/SHAs/counts).
// - Tier B (`fullCompass`): live fleet leases, top ready items, active claims, and meta-share drift warning.
import { board } from './gather.mjs'
import { goalsOf } from './guess.mjs'
import { readyQueue } from './score.mjs'

export const COMPASS_SCHEMA = 'task-os.compass.v1'

function resolveFocusGoal(house) {
  const goals = goalsOf(house)
  const target = house?.focus_goal != null ? String(house.focus_goal) : null
  if (!target) return null
  const found = goals.find((g) => String(g.n) === target)
  return found ? { n: found.n, distance: found.distance, title: found.title } : { n: target, distance: null, title: null }
}

/** Byte-stable Turn-0 North Star (zero timestamps, zero counts, zero git SHAs — safe for prompt-cache prefixes). */
export function staticCompass(house) {
  const focus = resolveFocusGoal(house)
  const dream = house?.compass?.dream ? String(house.compass.dream).trim() : null
  const walls = (house?.compass?.walls ?? house?.dispatch?.guard_note ?? null)
    ? String(house.compass?.walls ?? house.dispatch?.guard_note).trim()
    : null
  return {
    schema: COMPASS_SCHEMA,
    tier: 'static',
    house: house?.id ?? 'unknown',
    north_star: {
      focus_goal: focus,
      dream,
      walls,
    },
  }
}

/** Live directional compass: Tier A + active repo/house fleet leases, top ready work, and meta-drift warning. */
export function fullCompass(store, house, { repo = null, limit = 3, now = Date.now() } = {}) {
  const base = staticCompass(house)
  const works = board(store, house, { now })
  const open = works.filter((w) => !['done', 'dropped'].includes(w.state))
  const claimedWorks = open.filter((w) => w.claim).length
  const waitsOnYou = open.filter((w) => w.state === 'you').length

  const focusId = base.north_star.focus_goal ? String(base.north_star.focus_goal.n) : null
  const focusOpen = focusId ? open.filter((w) => String(w.goal ?? '') === focusId).length : 0

  const metaGoal = house?.compass?.meta_goal != null ? String(house.compass.meta_goal) : null
  const metaBudgetPct = Number(house?.compass?.meta_budget_pct ?? 20)
  const metaOpen = metaGoal ? open.filter((w) => String(w.goal ?? '') === metaGoal).length : null
  const metaOpenPct = metaGoal && open.length ? Math.round((metaOpen / open.length) * 1000) / 10 : null
  const metaWarn = metaOpenPct != null && metaOpenPct > metaBudgetPct

  // Active non-frozen leases from the house DB (already normalized by leases adapter).
  const repoNeedle = repo ? String(repo).trim().toLowerCase() : null
  const repoShort = repoNeedle ? repoNeedle.split('/').pop() : null
  const rawLeases = store.all("select title, facts from place where state = 'running' and json_extract(facts, '$.lease_id') is not null")
    .map((row) => ({ title: row.title, facts: JSON.parse(row.facts ?? '{}') }))
    .filter((l) => !l.facts.frozen && (!l.facts.until || Date.parse(l.facts.until) > now))
    .filter((l) => {
      if (!repoNeedle) return true
      const r = String(l.facts.repo ?? '').toLowerCase()
      return r === repoNeedle || r.split('/').pop() === repoShort
    })
  const owners = [...new Set(rawLeases.map((l) => String(l.facts.who ?? 'agent').trim()).filter(Boolean))].sort()

  const cap = Math.max(1, Math.min(10, Number(limit) || 3))
  const next = readyQueue(works, { limit: cap, project: repo || null }).map((w) => ({
    id: w.id,
    state: w.state,
    priority: w.priority ?? null,
    goal: w.goal ?? null,
    score: w.score ?? 0,
    title: w.title.slice(0, 72),
  }))

  return {
    ...base,
    tier: 'full',
    repo: repo || null,
    fleet: {
      leases: rawLeases.length,
      owners: owners.slice(0, 5),
      claimed_works: claimedWorks,
    },
    drift: {
      open_total: open.length,
      focus_open: focusOpen,
      waits_on_you: waitsOnYou,
      meta_goal: metaGoal,
      meta_open_pct: metaOpenPct,
      meta_budget_pct: metaGoal ? metaBudgetPct : null,
      meta_warn: metaWarn,
    },
    next,
  }
}

/** Compact <=200-token text format for Turn-0 (static) or live orientation (full). */
export function formatCompass(data) {
  const focus = data.north_star?.focus_goal
  const focusStr = focus ? `g${focus.n}${focus.title ? ` ${focus.title.slice(0, 68)}` : ''}` : 'none'
  if (data.tier === 'static') {
    const lines = [`COMPASS ${data.house} · focus=${focusStr}`]
    const tail = [
      data.north_star?.dream ? `DREAM: ${data.north_star.dream}` : null,
      data.north_star?.walls ? `WALLS: ${data.north_star.walls}` : null,
    ].filter(Boolean)
    if (tail.length) lines.push(tail.join(' | '))
    return lines.join('\n')
  }

  const lines = [
    `COMPASS ${data.house}${data.repo ? ` (${data.repo})` : ''} · focus=${focusStr} (${data.drift.focus_open}/${data.drift.open_total} open, ${data.fleet.claimed_works} claimed, ${data.drift.waits_on_you} waits-on-you)`,
  ]
  if (data.north_star?.dream) lines.push(`DREAM: ${data.north_star.dream}`)
  const ownersStr = data.fleet.owners.length ? ` (${data.fleet.owners.join(', ')})` : ''
  lines.push(`FLEET: ${data.fleet.leases} active lease(s)${ownersStr}`)
  const nextStr = data.next.length
    ? data.next.map((w) => `${w.id}${w.priority ? ` [${w.priority}]` : ''} ${w.title}`).join(' | ')
    : 'none'
  lines.push(`NEXT: ${nextStr}`)
  const status = data.drift.meta_warn
    ? `WARN: meta-share ${data.drift.meta_open_pct}% > ${data.drift.meta_budget_pct}% budget`
    : 'OK: aligned'
  lines.push(`${status}${data.north_star?.walls ? ` | WALLS: ${data.north_star.walls}` : ''}`)
  return lines.join('\n')
}
