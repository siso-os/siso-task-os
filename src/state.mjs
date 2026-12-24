// Where a piece of work stands. Worked out from its places and from what a person said, never typed in by an agent.
// `new`: asked for in the last day. `lost`: somebody asked for it longer ago and nothing carries it. `quiet`: it stands on a list or has an owner, and nobody has touched it for too long.
export const DISTANCES = ['now', 'month', 'year', 'ten', 'hundred']
export const DISTANCE_WORDS = { now: 'Now', month: 'This month', year: 'This year', ten: 'Ten years', hundred: 'A hundred years' }
export const STATES = ['you', 'lost', 'new', 'quiet', 'moving', 'next', 'later', 'done', 'dropped']
export const QUIET = { now: 2, month: 7, year: 30, ten: 120, hundred: 365 }
const DAY = 864e5, LIVE = ['running', 'open'], OVER = ['done', 'closed', 'merged']

/** `places`: [{ state, moved_at }]. A place's state is one of: running, open, needs-you, left, merged, closed, done, quiet. */
export function standing(work, places, { now, quiet = QUIET } = {}) {
  const distance = work.said_distance ?? work.distance, latest = places.map((one) => one.moved_at).filter(Boolean).sort().at(-1) ?? work.asked_at ?? work.made_at
  const moved = work.said_at && work.said_at > latest ? work.said_at : latest, days = Math.max(0, (now - Date.parse(moved)) / DAY)
  const say = (state, why) => ({ state, why, moved, days, distance })
  if (work.said_state === 'done') return say('done', 'You said it is done')
  if (work.said_state === 'dropped') return say('dropped', 'You let it go')
  if (work.said_state === 'later') return say('later', 'You put it off')
  if (work.ended_at && work.proof) return work.ended_as === 'dropped' ? say('dropped', 'Something later let it go') : say('done', 'Something later shows it is finished')
  if (places.some((one) => one.state === 'needs-you')) return say('you', 'It waits for an answer from you')
  // The check says what only a person can do; until it has looked, the first reading stands.
  const needs = work.checked_at ? work.yours : work.needs_person && distance !== 'ten' && distance !== 'hundred'
  const running = places.find((one) => one.state === 'running')
  if (running) return say('moving', 'Somebody is on it now')
  const open = places.filter((one) => LIVE.includes(one.state))
  if (places.length && places.every((one) => OVER.includes(one.state))) return say('done', 'Every place it stood in is closed')
  if (places.length && places.every((one) => one.facts?.started === false || OVER.includes(one.state))) return say('next', 'It is on the plan and not started')
  // Far work is meant to lie still, so how long is too long depends on how far off it is.
  const long = days > (quiet[distance] ?? QUIET[distance]), carried = open.length || work.said_who || work.who
  if (!carried && needs) return say('you', 'It cannot go on without you')
  if (!carried) return days < 1 ? say('new', 'Asked for in the last day, and nobody has it yet') : say('lost', 'The chat it was asked in ended, and nothing carries it')
  if (long) return say('quiet', `Nobody has touched it for ${Math.round(days)} days`)
  return say('moving', !open.length ? 'It has an owner' : days > 7 ? `It moved ${Math.round(days)} days ago, which is fine for something this far off` : 'It moved lately')
}
