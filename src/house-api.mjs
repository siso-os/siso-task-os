// The client gets a projection of one board. Never serialize a board row, a claim or a house.
import { board } from './gather.mjs'
import { privacyDecision } from './privacy.mjs'
import { verbs } from './say.mjs'

/** @typedef {{house?: string, title: string, owner?: string|null, notes?: string|null}} CreateTask */
/** @typedef {{house?: string, status?: 'open'|'later'|'dropped'|'done', proof?: string, owner?: string|null, notes?: string|null}} UpdateTask */
/** @typedef {{id: string, house: string, title: string, status: string, owner: string|null, notes: string|null}} HouseTask */

const tasksPath = '/v1/house/tasks'
const by = 'house-api'

function fail(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode })
}

function visibleTasks({ store, house }) {
  return board(store, house).filter((row) => privacyDecision(row, house, { destination: 'house', store }).allow)
}

/** @returns {HouseTask} */
function task(house, row) {
  // Local numbers repeat across databases. A task ID from another server must never match.
  return { id: house.id + ':' + row.id, house: house.id, title: row.title, status: row.state, owner: row.who, notes: row.about }
}

function validate(body, house, create) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'expected a JSON object')
  if ('house' in body && body.house !== house.id) fail(403, 'forbidden')
  const fields = create ? ['title', 'owner', 'notes'] : ['status', 'owner', 'notes', 'proof']
  if (Object.keys(body).some((key) => key !== 'house' && !fields.includes(key))) fail(400, 'unknown field')
  if (!fields.some((key) => key in body)) fail(400, 'empty write')
  const text = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit && !value.includes('\0')
  if (create && !text(body.title, 200)) fail(400, 'invalid title')
  if (body.owner != null && !text(body.owner, 100)) fail(400, 'invalid owner')
  if (body.notes != null && !text(body.notes, 4000)) fail(400, 'invalid notes')
  if ('status' in body && !['open', 'later', 'dropped', 'done'].includes(body.status)) fail(400, 'invalid status')
  if (body.status === 'done') {
    if (!text(body.proof, 2048) || !/^https:\/\//.test(body.proof) || !URL.canParse(body.proof)
      || !new URL(body.proof).hostname.includes('.')) fail(400, 'done requires HTTPS proof')
  } else if ('proof' in body) fail(400, 'unexpected proof')
}

/** @param {CreateTask} body */
function add({ store, house }, body) {
  return verbs.add(store, { title: body.title, who: body.owner?.trim(), about: body.notes, house, by })
}

/** @param {UpdateTask} body */
function update(entry, publicId, body) {
  const { house, store } = entry
  const row = visibleTasks(entry).find((item) => task(house, item).id === publicId)
  if (!row) fail(404, 'not found')
  if (row.claim && ('owner' in body || body.status)) fail(409, 'task is claimed')
  const id = row.id
  if (body.status) {
    const action = body.status === 'dropped' ? 'drop' : body.status
    verbs[action](store, { id, house, by, proof: body.proof })
  }
  if ('owner' in body || 'notes' in body) {
    if ('owner' in body) store.run('update work set said_who = ?, who = null where id = ?', body.owner?.trim() ?? null, id)
    if ('notes' in body) store.run('update work set about = ? where id = ?', body.notes, id)
    const at = new Date().toISOString()
    store.run('update work set said_at = ?, said_from = ? where id = ?', at, by, id)
    store.log(at, id, 'edited', by)
  }
  return id
}

export async function houseRequest(entry, req, url, readJsonBody) {
  const { house, store } = entry
  for (const [key, value] of url.searchParams) {
    if (key !== 'house' || value !== house.id) fail(403, 'forbidden')
  }
  if (req.method === 'GET' && url.pathname === '/v1/house/status') {
    const rows = visibleTasks(entry), counts = {}
    for (const row of rows) counts[row.state] = (counts[row.state] ?? 0) + 1
    return [200, { house: house.id, total: rows.length, counts }]
  }
  if (req.method === 'GET' && url.pathname === tasksPath) {
    return [200, { house: house.id, tasks: visibleTasks(entry).map((row) => task(house, row)) }]
  }
  const create = req.method === 'POST' && url.pathname === tasksPath
  const patch = req.method === 'PATCH' && url.pathname.match(/^\/v1\/house\/tasks\/([^/]+)$/)
  if (!create && !patch) fail(404, 'not found')
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) fail(415, 'expected JSON')
  const body = await readJsonBody(req)
  validate(body, house, create)
  let publicId
  if (patch) {
    try { publicId = decodeURIComponent(patch[1]) } catch { fail(400, 'invalid task ID') }
  }
  return store.inOne(() => {
    const id = create ? add(entry, body) : update(entry, publicId, body)
    const row = visibleTasks(entry).find((item) => item.id === id)
    if (!row) fail(403, 'forbidden') // Roll back a write that crossed a privacy fence.
    return [create ? 201 : 200, task(house, row)]
  })
}
