import { DISTANCE_WORDS } from './state.mjs'
import { goalsOf } from './guess.mjs'

export const STATE_WORDS = { you: 'Waits on you', lost: 'Lost', new: 'Just asked', quiet: 'Gone quiet', moving: 'Moving', next: 'Next', later: 'Later', done: 'Done', dropped: 'Let go' }
export const ago = (days) => (days < 1 / 24 ? 'just now' : days < 1 ? `${Math.round(days * 24)} h ago` : days < 60 ? `${Math.round(days)} d ago` : `${Math.round(days / 30)} months ago`)
export const line = (one) => `${one.id.padEnd(6)} ${STATE_WORDS[one.state].padEnd(12)} ${one.title}${one.who ? ` · ${one.who}` : ''} · ${ago(one.days)}`
export function page(one, house) {
  const goal = goalsOf(house).find((had) => String(had.n) === String(one.goal))
  return [`${one.id} · ${one.title}`, `${STATE_WORDS[one.state]}: ${one.why}. ${DISTANCE_WORDS[one.distance]}.${one.who ? ` With ${one.who}.` : ''}`, one.quote && `Asked ${one.asked?.slice(0, 10)}: “${one.quote}”`, one.left && `Missing: ${one.left}`, one.about && `Done when: ${one.about}`, goal && `Goal: ${goal.title}`, one.proof && `Proof: ${one.proof}`, ...one.places.map((place) => `- ${place.source}: ${place.title} (${place.state})${place.url ? ` ${place.url}` : ''}`)].filter(Boolean).join('\n')
}
