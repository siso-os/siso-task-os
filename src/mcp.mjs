// The door for agents: MCP over stdin and stdout, a handful of tools. An agent reads all of its house, takes work, and closes it with proof.
import { createInterface } from 'node:readline'
import { board } from './gather.mjs'
import { findWork, verbs } from './say.mjs'
import { DISTANCES, STATES } from './state.mjs'
import { line, page } from './words.mjs'

const word = (description, more = {}) => ({ type: 'string', description, ...more })
export const TOOLS = [
  { name: 'work', description: 'The open work of this house. Look here before you start something: it may be asked for, taken or finished already.', inputSchema: { type: 'object', properties: { state: word('Only these.', { enum: STATES }), find: word('Words in the title.'), who: word('Whose.') } }, annotations: { readOnlyHint: true } },
  { name: 'read_work', description: 'One piece of work: what was asked in their own words, what is missing, and every place it stands.', inputSchema: { type: 'object', properties: { id: word('T-12') }, required: ['id'] }, annotations: { readOnlyHint: true } },
  { name: 'add_work', description: 'Write down something a person asked for that you will not finish now. Not your own steps.', inputSchema: { type: 'object', properties: { title: word('What will be true when it is done.'), quote: word('Their words.'), distance: word('How far off.', { enum: DISTANCES }) }, required: ['title'] } },
  { name: 'take_work', description: 'Say you are on it, so nobody does it twice.', inputSchema: { type: 'object', properties: { id: word('T-12'), who: word('Your name or chat.') }, required: ['id', 'who'] } },
  { name: 'finish_work', description: 'It is done, and here is where to see it.', inputSchema: { type: 'object', properties: { id: word('T-12'), proof: word('A link, commit or file that shows it.') }, required: ['id', 'proof'] } },
]
export function call(store, house, name, given = {}, by = 'agent') {
  if (name === 'work') { const has = (one) => (!given.state || one.state === given.state) && (!given.who || one.who === given.who) && (!given.find || given.find.toLowerCase().split(/\s+/).every((part) => one.title.toLowerCase().includes(part))), all = board(store, house).filter((one) => !['done', 'dropped'].includes(one.state) || given.state === one.state).filter(has); return all.length ? `${all.length} in all${all.length > 60 ? ', the first 60' : ''}\n${all.slice(0, 60).map(line).join('\n')}` : 'Nothing like that is open.' }
  if (name === 'read_work') { const id = findWork(store, given.id).id; return page(board(store, house).find((one) => one.id === id), house) }
  if (name === 'add_work') return `${verbs.add(store, { ...given, by })} is written down.`
  if (name === 'take_work') return `${verbs.take(store, { id: given.id, who: given.who, by: given.who })} is yours.`
  if (name === 'finish_work') return `${verbs.done(store, { id: given.id, proof: given.proof, by })} is done.`
  throw new Error(`no tool ${name}`)
}
export function answer(store, house, { id, method, params }) {
  if (id === undefined) return null
  const good = (result) => ({ jsonrpc: '2.0', id, result })
  if (method === 'initialize') return good({ protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'task-os', version: '0.1.0' }, instructions: `The work of ${house.name}: what was asked, what is moving, what got lost.` })
  if (method === 'ping') return good({})
  if (method === 'tools/list') return good({ tools: TOOLS })
  if (method === 'tools/call') { try { return good({ content: [{ type: 'text', text: call(store, house, params.name, params.arguments) }] }) } catch (error) { return good({ content: [{ type: 'text', text: error.message }], isError: true }) } }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `no method ${method}` } }
}
export function listen(store, house, { input = process.stdin, output = process.stdout } = {}) {
  createInterface({ input }).on('line', (text) => { if (!text.trim()) return; let said; try { said = answer(store, house, JSON.parse(text)) } catch { said = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'not JSON' } } } if (said) output.write(`${JSON.stringify(said)}\n`) })
}
