// The door for agents: MCP over stdin and stdout.
// V2 adds atomic claiming with expiry + tokens (`take_work`, `heartbeat_work`, `release_work`), one-step `next_work`, scored `ready_work`,
// verified proof checks on `finish_work`, cycle-checked `block_work`, `triage_work`, and `goals_status` with velocity & compression deltas.
import { createInterface } from 'node:readline'
import { formatCompass, fullCompass, staticCompass } from './compass.mjs'
import { buildDigest } from './dispatch.mjs'
import { board } from './gather.mjs'
import { road } from './guess.mjs'
import { buildProjection } from './project.mjs'
import { findWork, verbs } from './say.mjs'
import { PRIORITIES, priorityRank, readyQueue } from './score.mjs'
import { DISTANCES, DISTANCE_WORDS, STATES } from './state.mjs'
import { line, page } from './words.mjs'

const word = (description, more = {}) => ({ type: 'string', description, ...more })
export const TOOLS = [
  { name: 'work', description: 'The open work of this house, sorted by priority and urgency score. Look here before you start something.', inputSchema: { type: 'object', properties: { state: word('Only these.', { enum: STATES }), find: word('Words in the title.'), who: word('Whose.'), priority: word('Priority.', { enum: PRIORITIES }), ready: { type: 'boolean', description: 'Only ready, unblocked, unclaimed work.' } } }, annotations: { readOnlyHint: true } },
  { name: 'ready_work', description: 'Top ready, unblocked, unclaimed work ranked by score with protected share for year/10y/100y goals.', inputSchema: { type: 'object', properties: { limit: { type: 'integer', description: 'Max rows (default 20).' }, distance: word('Filter by distance.', { enum: DISTANCES }), project: word('Filter by project.'), find: word('Words in the title.') } }, annotations: { readOnlyHint: true } },
  { name: 'read_work', description: 'One piece of work: quote, missing result, score breakdown, claim holder, dependencies, proofs, and every place it stands.', inputSchema: { type: 'object', properties: { id: word('T-12') }, required: ['id'] }, annotations: { readOnlyHint: true } },
  { name: 'goals_status', description: 'Every goal of this house with progress, weekly velocity forecast, and timeline compression delta.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'brief', description: 'Capped (<=5 items), urgency-sorted founder brief for this house: real waiting-on-owner, review, and urgent P0/P1 work only.', inputSchema: { type: 'object', properties: { max: { type: 'integer', description: 'Max items (default 5).' } } }, annotations: { readOnlyHint: true } },
  { name: 'compass', description: 'Compact (<=200 tok) directional compass: active focus goal, dream, walls, live repo leases, top ready work, and meta-share drift warning.', inputSchema: { type: 'object', properties: { repo: word('Optional repo filter.'), limit: { type: 'integer', description: 'Max ready items (default 3).' }, static: { type: 'boolean', description: 'Byte-stable Turn-0 North Star only.' } } }, annotations: { readOnlyHint: true } },
  { name: 'client_status', description: 'Read-only prose-free task-os.client-status.v1 JSON projection for external client portals and UI blocks (privacy-fenced, proof-gated).', inputSchema: { type: 'object', properties: { id: word('Optional projection id from house.projections.'), source: word('Optional source id (default: first configured projection or "client").') } }, annotations: { readOnlyHint: true } },
  { name: 'add_work', description: 'Write down something a person asked for that you will not finish now. Not your own steps.', inputSchema: { type: 'object', properties: { title: word('What will be true when it is done.'), quote: word('Their words.'), distance: word('How far off.', { enum: DISTANCES }), priority: word('P0..P3', { enum: PRIORITIES }), due: word('Optional YYYY-MM-DD deadline.'), goal: word('Goal number.'), needs: { type: 'array', items: { type: 'string' }, description: 'IDs this work waits for.' } }, required: ['title'] } },
  { name: 'take_work', description: 'Atomically claim a piece of work so nobody does it twice. Pass your T3 thread id in `run` so running chats auto-renew the claim.', inputSchema: { type: 'object', properties: { id: word('T-12'), who: word('Your name or chat.'), run: word('Your T3 thread id or run id.') }, required: ['id', 'who'] } },
  { name: 'next_work', description: 'Atomically pick the highest-priority ready piece of work and claim it in one step.', inputSchema: { type: 'object', properties: { who: word('Your name or chat.'), run: word('Your T3 thread id or run id.'), distance: word('Optional distance filter.', { enum: DISTANCES }), project: word('Optional project filter.'), find: word('Optional words filter.') }, required: ['who'] } },
  { name: 'heartbeat_work', description: 'Extend an active claim lease for work you hold.', inputSchema: { type: 'object', properties: { id: word('T-12'), run: word('Your run id.'), token: { type: 'integer', description: 'Claim token from take_work or next_work.' } }, required: ['id'] } },
  { name: 'release_work', description: 'Release a claim cleanly so another agent can take the work.', inputSchema: { type: 'object', properties: { id: word('T-12'), run: word('Your run id.'), token: { type: 'integer', description: 'Claim token.' } }, required: ['id'] } },
  { name: 'finish_work', description: 'Mark work done with verifiable proof (https:// link, merged PR, commit SHA, or existing file). Unverified proofs move work to To check.', inputSchema: { type: 'object', properties: { id: word('T-12'), proof: word('A link, merged PR, commit or file that shows it.'), run: word('Your run id.'), token: { type: 'integer', description: 'Claim token.' } }, required: ['id', 'proof'] } },
  { name: 'block_work', description: 'Record that work `id` needs `needs` to finish first. Refuses dependency loops.', inputSchema: { type: 'object', properties: { id: word('T-12'), needs: word('T-5'), why: word('Short reason.') }, required: ['id', 'needs'] } },
  { name: 'triage_work', description: 'Triage a work item: accept, drop, later (with optional wake date), move distance, or merge into another item.', inputSchema: { type: 'object', properties: { id: word('T-12'), action: word('Action.', { enum: ['accept', 'drop', 'later', 'merge', 'distance'] }), distance: word('For distance action.', { enum: DISTANCES }), into: word('Target id for merge.'), until: word('Wake date YYYY-MM-DD for later.'), why: word('Reason for drop.') }, required: ['id', 'action'] } },
]

export function call(store, house, name, given = {}, by = 'agent', { now = Date.now() } = {}) {
  if (name === 'work') {
    const has = (one) => (!given.state || one.state === given.state) && (!given.who || one.who === given.who) && (!given.priority || one.priority === given.priority) && (!given.find || given.find.toLowerCase().split(/\s+/).every((part) => one.title.toLowerCase().includes(part)))
    const raw = board(store, house, { now })
    const all = (given.ready ? readyQueue(raw, { limit: 200, quota: false }) : raw.filter((one) => !['done', 'dropped'].includes(one.state) || given.state === one.state).sort((a, z) => priorityRank(a.priority) - priorityRank(z.priority) || (z.score ?? 0) - (a.score ?? 0))).filter(has)
    return all.length ? `${all.length} in all${all.length > 60 ? ', the first 60' : ''}\n${all.slice(0, 60).map(line).join('\n')}` : 'Nothing like that is open.'
  }
  if (name === 'ready_work') {
    const queue = readyQueue(board(store, house, { now }), { limit: Math.min(60, Number(given.limit ?? 20)), distance: given.distance, project: given.project, find: given.find })
    return queue.length ? `${queue.length} ready (far-work share protected)\n${queue.map(line).join('\n')}` : 'Nothing ready right now.'
  }
  if (name === 'read_work') { const id = findWork(store, given.id).id; return page(board(store, house, { now }).find((one) => one.id === id), house) }
  if (name === 'goals_status') {
    const goals = road(store, house, board(store, house, { now }))
    if (!goals.length) return 'No goals configured in house.json.'
    return goals.map((g) => {
      const latest = g.guesses.at(-1)
      const comp = g.compression ? ` · ${g.compression.text}` : latest ? ` · guessed ${Math.round(latest.days)} days` : ''
      const vel = g.velocity ? ` · velocity ${g.velocity.closedPerWeek}/wk (forecast ${g.velocity.forecastDays}d)` : ''
      return `${g.n}. [${DISTANCE_WORDS[g.distance]}] ${g.title}\n   ${g.done}/${g.of} done · ${g.moving} moving · ${g.lost} lost · ${g.you} waits-on-you${vel}${comp}`
    }).join('\n')
  }
  if (name === 'brief') return buildDigest(house, board(store, house, { now }), { maxItems: Math.min(10, Math.max(1, Number(given.max ?? 5))) })
  if (name === 'compass') return formatCompass(given.static ? staticCompass(house) : fullCompass(store, house, { repo: given.repo, limit: given.limit, now }))
  if (name === 'client_status') {
    const configured = (house?.projections ?? []).find((p) => (given.id ? p.id === given.id : true))
    const spec = configured ?? { id: given.id ?? 'default', source: given.source ?? 'client', prefix: `${given.source ?? 'client'}:` }
    return JSON.stringify(buildProjection(store, house, given.source ? { ...spec, source: given.source, prefix: `${given.source}:` } : spec, { now }), null, 2)
  }
  if (name === 'add_work') return `${verbs.add(store, { ...given, by, now })} is written down.`
  if (name === 'take_work') {
    const claim = verbs.claim(store, { id: given.id, who: given.who, run: given.run ?? given.who, by: given.who, now })
    return `${claim.id} is yours (token ${claim.token}, until ${new Date(claim.until).toISOString()}).`
  }
  if (name === 'next_work') {
    const queue = readyQueue(board(store, house, { now }), { limit: 25, distance: given.distance, project: given.project, find: given.find })
    for (const item of queue) {
      try {
        const claim = verbs.claim(store, { id: item.id, who: given.who, run: given.run ?? given.who, by: given.who, now })
        const full = board(store, house, { now }).find((one) => one.id === claim.id)
        return `Claimed ${claim.id} (token ${claim.token}, until ${new Date(claim.until).toISOString()}).\n\n${page(full, house)}`
      } catch { /* raced with another agent; try next ready item */ }
    }
    return 'No ready work could be claimed right now.'
  }
  if (name === 'heartbeat_work') {
    const cur = verbs.heartbeat(store, { id: given.id, token: given.token, run: given.run, by, now })
    return `${cur.work} claim extended until ${new Date(cur.until).toISOString()}.`
  }
  if (name === 'release_work') return `${verbs.release(store, { id: given.id, token: given.token, run: given.run, by, now })} is released.`
  if (name === 'finish_work') {
    const id = verbs.done(store, { id: given.id, proof: given.proof, token: given.token, run: given.run, by, house, now })
    const cur = board(store, house, { now }).find((one) => one.id === id)
    return cur?.state === 'review' ? `${id} moved to To check: ${cur.unverifiedProof?.says ?? 'proof awaits confirmation'}.` : `${id} is done.`
  }
  if (name === 'block_work') {
    verbs.need(store, { id: given.id, needs: given.needs, why: given.why, source: 'agent', by, now })
    return `${findWork(store, given.id).id} now waits for ${findWork(store, given.needs).id}.`
  }
  if (name === 'triage_work') {
    const id = verbs.triage(store, { ...given, by, person: false, house, now })
    return `${id} triaged (${given.action}).`
  }
  throw new Error(`no tool ${name}`)
}

export function answer(store, house, { id, method, params }) {
  if (id === undefined) return null
  const good = (result) => ({ jsonrpc: '2.0', id, result })
  if (method === 'initialize') {
    const north = formatCompass(staticCompass(house)).replace(/\n/g, ' · ')
    return good({ protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: `task-os-${house.id}`, version: '0.3.0' }, instructions: `[House: ${house.name} (${house.id})] ${north}. Check compass, ready_work, or next_work before starting; claim with your thread id; finish with verifiable proof.` })
  }
  if (method === 'ping') return good({})
  if (method === 'tools/list') return good({ tools: TOOLS })
  if (method === 'tools/call') { try { return good({ content: [{ type: 'text', text: call(store, house, params.name, params.arguments) }] }) } catch (error) { return good({ content: [{ type: 'text', text: error.message }], isError: true }) } }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `no method ${method}` } }
}

export function listen(store, house, { input = process.stdin, output = process.stdout } = {}) {
  createInterface({ input }).on('line', (text) => { if (!text.trim()) return; let said; try { said = answer(store, house, JSON.parse(text)) } catch { said = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'not JSON' } } } if (said) output.write(`${JSON.stringify(said)}\n`) })
}
