import { DISTANCE_WORDS } from './state.mjs'
import { goalsOf } from './guess.mjs'

export const STATE_WORDS = {
  you: 'Waits on you',
  review: 'To check',
  blocked: 'Blocked',
  lost: 'Lost',
  new: 'Just asked',
  triage: 'Triage',
  quiet: 'Gone quiet',
  moving: 'Moving',
  next: 'Next',
  later: 'Later',
  done: 'Done',
  dropped: 'Let go',
}
export const ago = (days) => (days < 1 / 24 ? 'just now' : days < 1 ? `${Math.round(days * 24)} h ago` : days < 60 ? `${Math.round(days)} d ago` : `${Math.round(days / 30)} months ago`)
export const line = (one) => {
  const prio = one.priority ? `[${one.priority}] ` : ''
  const score = one.score ? ` · ★${one.score}` : ''
  const block = one.blockedBy?.length ? ` · waits for ${one.blockedBy.map((b) => b.id).join(',')}` : ''
  return `${one.id.padEnd(6)} ${STATE_WORDS[one.state].padEnd(12)} ${prio}${one.title}${one.who ? ` · ${one.who}` : ''}${block}${score} · ${ago(one.days)}`
}
export function page(one, house) {
  const goal = goalsOf(house).find((had) => String(had.n) === String(one.goal))
  const parts = one.scoreParts ? Object.entries(one.scoreParts).filter(([, v]) => v > 0).map(([k, v]) => `${k}=${v}`).join(', ') : null
  return [
    `${one.id} · ${one.priority ? `[${one.priority}] ` : ''}${one.title}`,
    `${STATE_WORDS[one.state]}: ${one.why}. ${DISTANCE_WORDS[one.distance]}.${one.who ? ` With ${one.who}.` : ''}${one.desk && !one.who ? ` Desk: ${one.desk}.` : ''}`,
    one.claim && `Held by ${one.claim.who} until ${one.claim.until}`,
    one.contract && `Contract: wall=${one.contract.wall}, grade=${one.contract.grade}${one.contract.repo ? `, repo=${one.contract.repo}` : ''}`,
    one.frozenWalls?.length && `Frozen wall: ${one.frozenWalls.map((w) => `${w.id} (${w.reason})`).join('; ')}`,
    one.peerCollisions?.length && `Peer activity: ${one.peerCollisions.map((c) => `${c.who} (${c.reason})`).join('; ')}`,
    one.score != null && `Score: ${one.score}${parts ? ` (${parts})` : ''}`,
    one.due && `Due: ${one.due.slice(0, 10)}`,
    one.said_until && `Wakes: ${one.said_until.slice(0, 10)}`,
    one.needs?.length && `Waits for: ${one.needs.map((n) => `${n.id} ${n.title} (${n.state})`).join('; ')}`,
    one.frees?.length && `Frees: ${one.frees.map((n) => `${n.id} ${n.title} (${n.state})`).join('; ')}`,
    one.quote && `Asked ${one.asked?.slice(0, 10)}: “${one.quote}”`,
    one.left && `Missing: ${one.left}`,
    one.about && `Done when: ${one.about}`,
    goal && `Goal: ${goal.title}`,
    one.proof && `Proof: ${one.proof}`,
    one.unverifiedProof && `Unverified proof: ${one.unverifiedProof.ref} (${one.unverifiedProof.says})`,
    ...one.places.map((place) => `- ${place.source}: ${place.title} (${place.state})${place.url ? ` ${place.url}` : ''}`),
  ].filter(Boolean).join('\n')
}
