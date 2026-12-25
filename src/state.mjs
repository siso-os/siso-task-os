// Where a piece of work stands. Worked out from its places, claims, dependencies, proofs and what a person said, never typed in by an agent.
// `new`: asked for recently. `triage`: low-confidence or unverified ask awaiting a quick look. `review`: agent claimed done with unverified proof.
// `blocked`: waiting on another open piece of work. `lost`: asked for past distance loss window and nothing carries it. `quiet`: carried, untouched too long.
export const DISTANCES = ['now', 'month', 'year', 'ten', 'hundred']
export const DISTANCE_WORDS = { now: 'Now', month: 'This month', year: 'This year', ten: 'Ten years', hundred: 'A hundred years' }
export const STATES = ['you', 'review', 'blocked', 'lost', 'new', 'triage', 'quiet', 'moving', 'next', 'later', 'done', 'dropped']
export const QUIET = { now: 2, month: 7, year: 30, ten: 120, hundred: 365 }
export const LOSS_AFTER = { now: 3, month: 14, year: 60, ten: 180, hundred: 365 }
const DAY = 864e5, LIVE = ['running', 'open'], OVER = ['done', 'closed', 'merged']

/**
 * `places`: [{ state, moved_at, facts }]. A place's state is one of: running, open, needs-you, left, merged, closed, done, quiet.
 * Optional V2 inputs: `lossAfter`, `claim` ({ who, until }), `blockedBy` ([{ id, title }]), `unverifiedProof` ({ ref, says }), `completeSources` (bool).
 */
export function standing(work, places, { now = Date.now(), quiet = QUIET, lossAfter, claim = null, blockedBy = [], unverifiedProof = null, completeSources = true, youStaleDays = null } = {}) {
  const distance = work.said_distance ?? work.distance ?? 'month'
  const latest = places.map((one) => one.moved_at).filter(Boolean).sort().at(-1) ?? work.asked_at ?? work.made_at
  const moved = work.said_at && work.said_at > latest ? work.said_at : latest
  const days = Math.max(0, (now - Date.parse(moved)) / DAY)
  const say = (state, why) => ({ state, why, moved, days, distance })

  if (work.said_state === 'done') return say('done', 'You said it is done')
  if (work.said_state === 'dropped') return say('dropped', 'You let it go')
  if (work.said_state === 'later') {
    const wakeAt = work.said_until ? Date.parse(work.said_until) : NaN
    if (!Number.isFinite(wakeAt) || wakeAt > now) {
      return say('later', Number.isFinite(wakeAt) ? `Put off until ${work.said_until.slice(0, 10)}` : 'You put it off')
    }
  }
  if (work.ended_at && work.proof) return work.ended_as === 'dropped' ? say('dropped', 'Something later let it go') : say('done', 'Something later shows it is finished')
  if (unverifiedProof) return say('review', `An agent says it is done; check ${unverifiedProof.ref}`)
  if (places.some((one) => one.state === 'needs-you')) return say('you', 'It waits for an answer from you')
  if (blockedBy.length) return say('blocked', `Waits for ${blockedBy.map((one) => one.id).join(', ')}`)

  // The check says what only a person can do; until it has looked, the first reading stands.
  const needs = work.checked_at ? work.yours : work.needs_person && distance !== 'ten' && distance !== 'hundred'
  const running = places.find((one) => one.state === 'running')
  if (running) return say('moving', 'Somebody is on it now')
  if (claim && claim.until > now) return say('moving', `Held by ${claim.who} until ${new Date(claim.until).toISOString().slice(11, 16)} UTC`)

  const open = places.filter((one) => LIVE.includes(one.state))
  const reopenedAfterPlaces = work.said_state === 'open' && (!latest || (work.said_at && work.said_at >= latest))
  if (places.length && places.every((one) => OVER.includes(one.state)) && !reopenedAfterPlaces) return say('done', 'Every place it stood in is closed')
  if (places.length && places.every((one) => one.facts?.started === false || OVER.includes(one.state))) return say('next', 'It is on the plan and not started')

  // Far work is meant to lie still, so how long is too long depends on how far off it is.
  const long = days > (quiet[distance] ?? QUIET[distance])
  // Note: `desk` is an area/team name, not an active person carrying it; only live places, `said_who` or `who` count as carried.
  const carried = open.length || work.said_who || work.who
  if (!carried && needs) {
    const staleYou = youStaleDays != null && days > youStaleDays && !work.due_at && !['P0', 'P1'].includes(String(work.priority ?? '').toUpperCase()) && work.said_state !== 'open'
    if (staleYou) return say('triage', `Unconfirmed ask older than ${youStaleDays}d; needs verification`)
    return say('you', 'It cannot go on without you')
  }

  // Uncarried items: respect ideas, low-confidence triage, incomplete sources, and distance-specific loss aging.
  if (!carried) {
    if (!work.said_seen && work.kind === 'idea' && !open.length && lossAfter) return say('triage', 'Idea awaiting triage; ideas never auto-mark lost')
    if (!work.said_seen && work.triage_confidence != null && work.triage_confidence < 0.8) {
      return say('triage', work.triage_reason || 'Needs a quick look before calling it lost')
    }
    if (completeSources === false) return say('triage', 'A source could not be read; frozen until the next clean round')
    const lossDays = lossAfter ? (lossAfter[distance] ?? LOSS_AFTER[distance] ?? 3) : 1
    return days < lossDays ? say('new', lossDays <= 1 ? 'Asked for in the last day, and nobody has it yet' : `Asked for within ${lossDays} days, and nobody has it yet`) : say('lost', 'The chat it was asked in ended, and nothing carries it')
  }
  if (long) return say('quiet', `Nobody has touched it for ${Math.round(days)} days`)
  return say('moving', !open.length ? 'It has an owner' : days > 7 ? `It moved ${Math.round(days)} days ago, which is fine for something this far off` : 'It moved lately')
}
