// The door for agents: MCP over stdin and stdout (or via api.mjs HTTP RPC).
// V4 adds `preflight` (single-call collision + frozen-wall + prior-failed-tries gate), rich <=2,800B checkout packets on `take_work`/`next_work`,
// `checkpoint_work` (lease renew or hand-off/stuck with failed-try memory), `split_work` (parent-child decomposition),
// `fleet_status` (truthful adoption telemetry excluding handshakes/hooks), and `mcp_call` logging on every RPC.
import { createInterface } from 'node:readline'
import { formatCompass, fullCompass, staticCompass } from './compass.mjs'
import { buildPacket } from './contract.mjs'
import { buildDigest } from './dispatch.mjs'
import { fleetSteps, formatFleet } from './fleet.mjs'
import { board } from './gather.mjs'
import { road } from './guess.mjs'
import { buildProjection } from './project.mjs'
import { doneSteps, findWork, verbs } from './say.mjs'
import { PRIORITIES, priorityRank, readyQueue } from './score.mjs'
import { DISTANCES, DISTANCE_WORDS, STATES } from './state.mjs'
import { runSteps, runStepsAsync } from './steps.mjs'
import { line, page } from './words.mjs'

const word = (description, more = {}) => ({ type: 'string', description, ...more })
const WRITE_TOOLS = new Set(['add_work', 'take_work', 'next_work', 'heartbeat_work', 'release_work', 'checkpoint_work', 'split_work', 'finish_work', 'block_work', 'triage_work'])

export const TOOLS = [
  { name: 'preflight', description: 'Call BEFORE editing: checks existing work, frozen walls, peer leases/claims, and prior failed attempts for what you were asked to do.', inputSchema: { type: 'object', properties: { ask: word('What you were asked to do.'), id: word('Optional T-12 if known.'), repo: word('Optional org/repo.'), paths: { type: 'array', items: { type: 'string' }, description: 'Planned repo paths/globs.' }, run: word('Your T3 thread id or run id.') } }, annotations: { readOnlyHint: true } },
  { name: 'work', description: 'The open work of this house, sorted by priority and urgency score. Look here before you start something.', inputSchema: { type: 'object', properties: { state: word('Only these.', { enum: STATES }), find: word('Words in the title.'), who: word('Whose.'), priority: word('Priority.', { enum: PRIORITIES }), ready: { type: 'boolean', description: 'Only ready, unblocked, unclaimed work.' } } }, annotations: { readOnlyHint: true } },
  { name: 'ready_work', description: 'Top ready, unblocked, unclaimed, agent-safe work ranked by score with protected share for year/10y/100y goals.', inputSchema: { type: 'object', properties: { limit: { type: 'integer', description: 'Max rows (default 20).' }, distance: word('Filter by distance.', { enum: DISTANCES }), project: word('Filter by project.'), find: word('Words in the title.'), only_checkable: { type: 'boolean', description: 'Only return grade=checkable work with repo+paths+checks (recommended for autonomous loops).' } } }, annotations: { readOnlyHint: true } },
  { name: 'read_work', description: 'One piece of work: quote, contract, collisions, prior failed attempts, dependencies, proofs, and every place it stands.', inputSchema: { type: 'object', properties: { id: word('T-12') }, required: ['id'] }, annotations: { readOnlyHint: true } },
  { name: 'goals_status', description: 'Every goal of this house with progress, weekly velocity forecast, and timeline compression delta.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'brief', description: 'Capped (<=5 items), urgency-sorted founder brief for this house: real waiting-on-owner, review, and urgent P0/P1 work only.', inputSchema: { type: 'object', properties: { max: { type: 'integer', description: 'Max items (default 5).' } } }, annotations: { readOnlyHint: true } },
  { name: 'compass', description: 'Compact (<=200 tok) directional compass: active focus goal, dream, walls, live repo leases, top ready work, and meta-share drift warning.', inputSchema: { type: 'object', properties: { repo: word('Optional repo filter.'), limit: { type: 'integer', description: 'Max ready items (default 3).' }, static: { type: 'boolean', description: 'Byte-stable Turn-0 North Star only.' } } }, annotations: { readOnlyHint: true } },
  { name: 'fleet_status', description: 'Live agent adoption & outcome radar (separating organic tool calls from handshakes and hooks).', inputSchema: { type: 'object', properties: { window_hours: { type: 'integer', description: 'Lookback hours (default 24).' } } }, annotations: { readOnlyHint: true } },
  { name: 'client_status', description: 'Read-only prose-free task-os.client-status.v1 JSON projection for external client portals and UI blocks (privacy-fenced, proof-gated).', inputSchema: { type: 'object', properties: { id: word('Optional projection id from house.projections.'), source: word('Optional source id (default: first configured projection or "client").') } }, annotations: { readOnlyHint: true } },
  { name: 'add_work', description: 'Write down something a person asked for that you will not finish now. Not your own steps.', inputSchema: { type: 'object', properties: { title: word('What will be true when it is done.'), quote: word('Their words.'), about: word('Done-when acceptance criteria.'), repo: word('Optional org/repo.'), paths: { type: 'array', items: { type: 'string' }, description: 'Optional repo paths/globs.' }, distance: word('How far off.', { enum: DISTANCES }), priority: word('P0..P3', { enum: PRIORITIES }), due: word('Optional YYYY-MM-DD deadline.'), goal: word('Goal number.'), needs: { type: 'array', items: { type: 'string' }, description: 'IDs this work waits for.' }, request_id: word('Optional idempotency key.') }, required: ['title'] } },
  { name: 'take_work', description: 'Atomically claim a piece of work and receive its full execution packet (owner quote, walls, peer collisions, prior failed attempts).', inputSchema: { type: 'object', properties: { id: word('T-12'), who: word('Your name or chat.'), run: word('Your T3 thread id or run id.'), request_id: word('Optional idempotency key.') }, required: ['id', 'who'] } },
  { name: 'next_work', description: 'Atomically pick the highest-priority agent-safe ready piece of work, claim it, and return its full execution packet.', inputSchema: { type: 'object', properties: { who: word('Your name or chat.'), run: word('Your T3 thread id or run id.'), distance: word('Optional distance filter.', { enum: DISTANCES }), project: word('Optional project filter.'), find: word('Optional words filter.'), only_checkable: { type: 'boolean', description: 'Only claim grade=checkable work with repo+paths+checks (recommended for autonomous loops).' } }, required: ['who'] } },
  { name: 'checkpoint_work', description: 'Extend your claim (`going`) OR hand off / mark stuck (`hand_off`/`stuck`) while saving what failed and the next step for the next agent.', inputSchema: { type: 'object', properties: { id: word('T-12'), status: word('going | hand_off | stuck', { enum: ['going', 'hand_off', 'stuck'] }), note: word('Progress or blocker summary.'), failed: { type: 'array', items: { type: 'string' }, description: 'Approaches already tried that failed (prevents cross-vendor retry loops).' }, next: word('Recommended next step for the next agent.'), needs: { type: 'array', items: { type: 'string' }, description: 'Work IDs (T-N) or missing prerequisites.' }, run: word('Your run id.'), token: { type: 'integer', description: 'Claim token.' }, request_id: word('Optional idempotency key.') }, required: ['id'] } },
  { name: 'split_work', description: 'Split a parent piece of work into 1..12 subtasks inheriting repo/goal/checks and blocking the parent until all finish.', inputSchema: { type: 'object', properties: { id: word('Parent T-12'), parts: { type: 'array', items: { type: 'object', properties: { title: word('Subtask title.'), paths: { type: 'array', items: { type: 'string' } }, accept: word('Done-when criteria.'), priority: word('P0..P3', { enum: PRIORITIES }) }, required: ['title'] }, description: '1..12 subtasks.' }, request_id: word('Optional idempotency key.') }, required: ['id', 'parts'] } },
  { name: 'heartbeat_work', description: 'Extend an active claim lease for work you hold.', inputSchema: { type: 'object', properties: { id: word('T-12'), run: word('Your run id.'), token: { type: 'integer', description: 'Claim token from take_work or next_work.' } }, required: ['id'] } },
  { name: 'release_work', description: 'Release a claim cleanly so another agent can take the work.', inputSchema: { type: 'object', properties: { id: word('T-12'), run: word('Your run id.'), token: { type: 'integer', description: 'Claim token.' } }, required: ['id'] } },
  { name: 'finish_work', description: 'Mark work done with verifiable proof (https:// link, merged PR, commit SHA, house check_id, or non-system file). Unverified proofs move work to To check.', inputSchema: { type: 'object', properties: { id: word('T-12'), proof: word('A link, merged PR, commit or file that shows it.'), check_id: word('Optional named check from house.json checks.'), run: word('Your run id.'), token: { type: 'integer', description: 'Claim token.' }, request_id: word('Optional idempotency key.') }, required: ['id'] } },
  { name: 'block_work', description: 'Record that work `id` needs `needs` to finish first. Refuses dependency loops.', inputSchema: { type: 'object', properties: { id: word('T-12'), needs: word('T-5'), why: word('Short reason.') }, required: ['id', 'needs'] } },
  { name: 'triage_work', description: 'Triage a work item: accept, drop, later (with optional wake date), move distance, or merge into another item.', inputSchema: { type: 'object', properties: { id: word('T-12'), action: word('Action.', { enum: ['accept', 'drop', 'later', 'merge', 'distance'] }), distance: word('For distance action.', { enum: DISTANCES }), into: word('Target id for merge.'), until: word('Wake date YYYY-MM-DD for later.'), why: word('Reason for drop.') }, required: ['id', 'action'] } },
]

function formatPreflight(pf) {
  const lines = [`PREFLIGHT action=${pf.action}${pf.repo ? ` · repo=${pf.repo}` : ''}`]
  if (pf.walls.length) lines.push(`WALLS: ${pf.walls.map((w) => `${w.id} (${w.reason})`).join(' | ')}`)
  if (pf.collisions.length) lines.push(`COLLISIONS: ${pf.collisions.map((c) => `${c.who} [${c.kind}: ${c.reason}${c.pr ? ` ${c.pr}` : ''}]`).join(' | ')}`)
  if (pf.matches.length) {
    lines.push(`MATCHES: ${pf.matches.map((m) => `${m.id} (${m.state}, wall=${m.wall}${m.claimed_by ? `, held=${m.claimed_by}` : ''}) ${m.title}`).join(' | ')}`)
  }
  if (pf.prior_attempts.length) {
    lines.push('PRIOR ATTEMPTS:')
    for (const a of pf.prior_attempts.slice(0, 4)) {
      lines.push(`- ${a.who} [${a.status}/${a.via}]: ${a.failed.length ? `failed: ${a.failed.join('; ')}` : ''}${a.next_step ? ` · next: ${a.next_step}` : ''}${a.note && !a.next_step ? ` · ${a.note}` : ''}`)
    }
  }
  if (pf.packet) lines.push('', pf.packet)
  return lines.join('\n')
}

export const call = (...given) => runSteps(callSteps(...given))

function* callSteps(store, house, name, given = {}, by = 'agent', { now = Date.now(), via = 'mcp' } = {}) {
  if (name === 'preflight') {
    const pf = verbs.preflight(store, house, { ask: given.ask, id: given.id, repo: given.repo, paths: given.paths, run: given.run, now })
    return formatPreflight(pf)
  }
  if (name === 'work') {
    const has = (one) => (!given.state || one.state === given.state) && (!given.who || one.who === given.who) && (!given.priority || one.priority === given.priority) && (!given.find || given.find.toLowerCase().split(/\s+/).every((part) => one.title.toLowerCase().includes(part)))
    const raw = board(store, house, { now })
    const all = (given.ready ? readyQueue(raw, { limit: 200, quota: false }) : raw.filter((one) => !['done', 'dropped'].includes(one.state) || given.state === one.state).sort((a, z) => priorityRank(a.priority) - priorityRank(z.priority) || (z.score ?? 0) - (a.score ?? 0))).filter(has)
    return all.length ? `${all.length} in all${all.length > 60 ? ', the first 60' : ''}\n${all.slice(0, 60).map(line).join('\n')}` : 'Nothing like that is open.'
  }
  if (name === 'ready_work') {
    const queue = readyQueue(board(store, house, { now }), { limit: Math.min(60, Number(given.limit ?? 20)), distance: given.distance, project: given.project, find: given.find, onlyCheckable: Boolean(given.only_checkable) })
    return queue.length ? `${queue.length} ready (agent-safe, far-work share protected)\n${queue.map(line).join('\n')}` : 'Nothing ready right now.'
  }
  if (name === 'read_work') {
    const id = findWork(store, given.id).id
    const full = board(store, house, { now }).find((one) => one.id === id)
    const attempts = store.all('select who, status, via, failed, next_step, note, started_at from attempt where work = ? order by id desc limit 4', id)
    const base = page(full, house)
    if (!attempts.length) return base
    const lines = attempts.map((a) => {
      const f = (() => { try { return JSON.parse(a.failed ?? '[]') } catch { return [] } })()
      return `- Attempt ${a.who} [${a.status}/${a.via} ${(a.started_at ?? '').slice(0, 10)}]${f.length ? ` failed: ${f.join('; ')}` : ''}${a.next_step ? ` · next: ${a.next_step}` : ''}${a.note && !a.next_step ? ` · ${a.note}` : ''}`
    })
    return `${base}\n${lines.join('\n')}`
  }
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
  if (name === 'fleet_status') return formatFleet(yield* fleetSteps(store, house, { windowHours: Number(given.window_hours ?? 24), now }))
  if (name === 'client_status') {
    const configured = (house?.projections ?? []).find((p) => (given.id ? p.id === given.id : true))
    const spec = configured ?? { id: given.id ?? 'default', source: given.source ?? 'client', prefix: `${given.source ?? 'client'}:` }
    return JSON.stringify(buildProjection(store, house, given.source ? { ...spec, source: given.source, prefix: `${given.source}:` } : spec, { now }), null, 2)
  }
  if (name === 'add_work') return `${verbs.add(store, { ...given, house, by, now })} is written down.`
  if (name === 'take_work') {
    const claim = verbs.claim(store, { id: given.id, who: given.who, run: given.run ?? given.who, via, house, by: given.who, now, request_id: given.request_id })
    const full = board(store, house, { now }).find((one) => one.id === claim.id)
    const header = `${claim.id} is yours (token ${claim.token}, until ${new Date(claim.until).toISOString()}).`
    return full ? `${header}\n\n${buildPacket(store, house, full, { claim, now })}` : header
  }
  if (name === 'next_work') {
    const queue = readyQueue(board(store, house, { now }), { limit: 25, distance: given.distance, project: given.project, find: given.find, onlyCheckable: Boolean(given.only_checkable) })
    for (const item of queue) {
      try {
        const claim = verbs.claim(store, { id: item.id, who: given.who, run: given.run ?? given.who, via, house, by: given.who, now })
        const full = { ...item, claim: { who: claim.who, run: claim.run, token: claim.token, until: new Date(claim.until).toISOString() } }
        return `Claimed ${claim.id} (token ${claim.token}, until ${new Date(claim.until).toISOString()}).\n\n${buildPacket(store, house, full, { claim, now })}`
      } catch (error) {
        // Only skip expected race/wall conflicts; rethrow unexpected DB or programming errors.
        if (!/already held|blocked by|frozen wall|requires a person/i.test(String(error?.message ?? ''))) throw error
      }
    }
    return 'No ready work could be claimed right now.'
  }
  if (name === 'checkpoint_work') {
    const out = verbs.checkpoint(store, { id: given.id, status: given.status ?? 'going', note: given.note, failed: given.failed, next: given.next, needs: given.needs, token: given.token, run: given.run, by, now, request_id: given.request_id })
    return out.released
      ? `${out.id} checkpointed (${out.status}) and released for hand-off.`
      : `${out.id} checkpointed (going, token ${out.token}, until ${out.until}).`
  }
  if (name === 'split_work') {
    const out = verbs.splitWork(store, { id: given.id, parts: given.parts, house, by, now, request_id: given.request_id })
    return `${out.parent} split into ${out.children.join(', ')} (parent blocked until all finish).`
  }
  if (name === 'heartbeat_work') {
    const cur = verbs.heartbeat(store, { id: given.id, token: given.token, run: given.run, by, now })
    return `${cur.work} claim extended until ${new Date(cur.until).toISOString()}.`
  }
  if (name === 'release_work') return `${verbs.release(store, { id: given.id, token: given.token, run: given.run, by, now })} is released.`
  if (name === 'finish_work') {
    const id = yield* doneSteps(store, { id: given.id, proof: given.proof, checkId: given.check_id, token: given.token, run: given.run, by, house, now, request_id: given.request_id })
    const cur = board(store, house, { now }).find((one) => one.id === id)
    return cur?.state === 'review' ? `${id} moved to To check: ${cur.unverifiedProof?.says ?? 'proof awaits confirmation'}.` : `${id} is done.`
  }
  if (name === 'block_work') {
    verbs.need(store, { id: given.id, needs: given.needs, why: given.why, source: 'agent', by, now })
    return `${findWork(store, given.id).id} now waits for ${findWork(store, given.needs).id}.`
  }
  if (name === 'triage_work') {
    const id = given.action === 'done'
      ? yield* doneSteps(store, { id: given.id, proof: given.proof, by, house, now })
      : verbs.triage(store, { ...given, by, person: false, house, now })
    return `${id} triaged (${given.action}).`
  }
  throw new Error(`no tool ${name}`)
}

function classifyErrorCode(message) {
  const m = String(message ?? '')
  if (/already held/i.test(m)) return 'already_held'
  if (/frozen wall/i.test(m)) return 'frozen_wall'
  if (/blocked by/i.test(m)) return 'blocked'
  if (/stale|token/i.test(m)) return 'stale_token'
  if (/show it|proof/i.test(m)) return 'invalid_proof'
  if (/there is no/i.test(m)) return 'not_found'
  if (/no tool/i.test(m)) return 'unknown_tool'
  return 'error'
}

/** One request, one answer. `answerAsync` is for a door others wait at: a check or git runs beside it, not in front of everyone. */
export const answer = (...given) => runSteps(answerSteps(...given))
export const answerAsync = (...given) => runStepsAsync(answerSteps(...given))

function* answerSteps(store, house, { id, method, params }, meta = {}) {
  if (id === undefined) return null
  const began = Date.now()
  const sisoMeta = params?._meta?.siso ?? {}
  const client = meta.client ?? params?.clientInfo?.name ?? sisoMeta.client ?? null
  const caller = meta.caller ?? sisoMeta.caller ?? params?.arguments?.who ?? null
  const run = meta.run ?? sisoMeta.thread_id ?? params?.arguments?.run ?? null
  const via = meta.via ?? sisoMeta.via ?? 'mcp'
  const good = (result) => ({ jsonrpc: '2.0', id, result })

  if (method === 'initialize') {
    const north = formatCompass(staticCompass(house)).replace(/\n/g, ' · ')
    store.recordCall?.({ method, kind: 'handshake', client, caller, run, via, ok: 1, ms: Date.now() - began })
    return good({ protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: `task-os-${house.id}`, version: '0.4.0' }, instructions: `[House: ${house.name} (${house.id})] ${north}. Call preflight before editing, take_work/next_work for your packet (quote + collisions + prior failed tries), checkpoint_work to hand off or record failed tries, finish_work with verified proof.` })
  }
  if (method === 'ping') {
    store.recordCall?.({ method, kind: 'handshake', client, caller, run, via, ok: 1, ms: Date.now() - began })
    return good({})
  }
  if (method === 'tools/list') {
    store.recordCall?.({ method, kind: 'discovery', client, caller, run, via, ok: 1, ms: Date.now() - began })
    return good({ tools: TOOLS })
  }
  if (method === 'tools/call') {
    const toolName = params?.name
    const args = params?.arguments ?? {}
    const kind = WRITE_TOOLS.has(toolName) ? 'write' : 'read'
    const workRef = args.id ? String(args.id).toUpperCase() : null
    try {
      const text = yield* callSteps(store, house, toolName, args, caller ?? 'agent', { via })
      store.recordCall?.({ method, tool: toolName, kind, client, caller, run, via, ok: 1, ms: Date.now() - began, work: workRef })
      return good({ content: [{ type: 'text', text }] })
    } catch (error) {
      store.recordCall?.({ method, tool: toolName, kind, client, caller, run, via, ok: 0, errCode: classifyErrorCode(error.message), ms: Date.now() - began, work: workRef })
      return good({ content: [{ type: 'text', text: error.message }], isError: true })
    }
  }
  store.recordCall?.({ method: String(method ?? 'unknown'), kind: 'handshake', client, caller, run, via, ok: 0, errCode: 'no_method', ms: Date.now() - began })
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `no method ${method}` } }
}

export function listen(store, house, { input = process.stdin, output = process.stdout } = {}) {
  let sessionClient = null
  createInterface({ input }).on('line', async (text) => {
    if (!text.trim()) return
    let said
    try {
      const req = JSON.parse(text)
      if (req.method === 'initialize' && req.params?.clientInfo?.name) sessionClient = req.params.clientInfo.name
      said = await answerAsync(store, house, req, { client: sessionClient })
    } catch {
      said = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'not JSON' } }
    }
    if (said) output.write(`${JSON.stringify(said)}\n`)
  })
}
