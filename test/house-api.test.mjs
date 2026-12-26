import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createApiServer } from '../src/api.mjs'
import { verbs } from '../src/say.mjs'
import { mark, openStore } from '../src/store.mjs'

const quay = { id: 'quay', sources: [], privacy: { never: ['restricted'] }, app: { home: ['internal'] } }
const hill = { id: 'hill', sources: [] }
const tokens = { quay: randomBytes(32).toString('hex'), hill: randomBytes(32).toString('hex') }
const tasks = '/v1/house/tasks', status = '/v1/house/status'

async function setup(t) {
  const local = openStore(':memory:'), foreign = openStore(':memory:')
  verbs.add(local, { title: 'Mend sails', quote: 'source quote' })
  verbs.add(foreign, { title: 'Other board' })
  verbs.add(foreign, { title: 'Other task' })
  const { server, mounted } = createApiServer([hill, quay], { isolatedHouse: 'quay', tokens, stores: [foreign, local] })
  assert.deepEqual(mounted, ['quay'])
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve))
    local.close()
    foreign.close()
  })
  async function request(route, code, method = 'GET', body, token = tokens.quay) {
    const headers = { 'content-type': 'application/json' }
    if (token) headers.authorization = 'Bearer ' + token
    const res = await fetch('http://127.0.0.1:' + server.address().port + route, {
      method, headers, body: typeof body === 'string' ? body : JSON.stringify(body),
    })
    const result = await res.json()
    assert.equal(res.status, code, route + ' ' + JSON.stringify(result))
    assert.doesNotMatch(JSON.stringify(result), /hill|Other board|Other task|source quote/)
    return result
  }
  return { request, local, foreign }
}

test('isolated startup fails before opening a database on invalid configuration', () => {
  const start = (isolatedHouse, entries = [quay], keys = tokens) => createApiServer(entries, { isolatedHouse, tokens: keys })
  for (const id of ['', ' ', '../quay', 'quay,hill', 'unknown', null]) assert.throws(() => start(id), /isolated house/)
  assert.throws(() => start('quay', [quay, quay]), /ambiguous/)
  assert.throws(() => start('quay', [{ ...quay, privacy: { fenced: true } }]), /fenced/)
  for (const key of [undefined, '', 'short', 'a b'.repeat(32)]) assert.throws(() => start('quay', [quay], { quay: key }), /bearer token/)
})

test('CLI rejects conflicting selectors, alternate doors and registry aliases before listening', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const registry = path.join(dir, 'houses.json'), config = path.join(dir, 'house.json')
  fs.writeFileSync(registry, JSON.stringify({ quay: config }))
  fs.writeFileSync(config, JSON.stringify({ ...hill, name: 'Hill' }))
  for (const args of [['serve'], ['mcp'], ['api', '--all'], ['api', '--house', 'hill'], ['api']]) {
    const result = spawnSync(process.execPath, ['bin/task-os.mjs', ...args, '--port', '0', '--token-dir', dir], {
      env: { ...process.env, TASK_OS_HOUSES: registry, TASK_OS_ISOLATED_HOUSE: 'quay' }, encoding: 'utf8', timeout: 10000,
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /isolated/i)
  }
  assert.equal(fs.existsSync(path.join(dir, 'task-os.db')), false)
})

test('all routes require the selected bearer, even on loopback, and legacy routes disappear', async (t) => {
  const { request, local } = await setup(t)
  for (const [route, method] of [[tasks, 'GET'], [status, 'GET'], [tasks, 'POST'], [tasks + '/quay:T-1', 'PATCH']]) {
    await request(route, 401, method, undefined, null)
    await request(route, 403, method, undefined, tokens.hill)
  }
  for (const route of ['/health', '/status', '/api/board', '/api/stamp']) await request(route, 404)
  for (const route of ['/house/hill/rpc', '/house/quay/rpc', '/api/do']) await request(route, 404, 'POST', {})
  assert.equal(local.one('select count(*) n from work').n, 1)
})

test('reads omit private rows and internal fields, foreign selectors and colliding IDs cannot write', async (t) => {
  const { request, local, foreign } = await setup(t)
  verbs.add(local, { title: 'Internal meeting' })
  verbs.add(local, { title: 'Hidden' })
  const hiddenId = verbs.add(local, { title: 'Reviewed' })
  local.keep('home', hiddenId, mark(['Reviewed', '']), true, new Date().toISOString())
  local.run("update place set facts = ? where work = 'T-3'", JSON.stringify({ private: true }))
  assert.deepEqual(await request(status, 200), { house: 'quay', total: 1, counts: { new: 1 } })
  const before = await request(tasks + '?house=quay', 200)
  assert.deepEqual(before.tasks, [{ house: 'quay', id: 'quay:T-1', title: 'Mend sails', status: 'new', owner: null, notes: null }])
  for (const query of ['?house=hill', '?house=quay&house=hill', '?%68ouse=hill', '?houseId=hill']) {
    await request(tasks + query, 403)
    await request(status + query, 403)
    await request(tasks + query, 403, 'POST', { title: 'Bad' })
    await request(tasks + '/quay:T-1' + query, 403, 'PATCH', { owner: 'Bad' })
  }
  await request(tasks, 403, 'POST', { title: 'Bad', house: 'hill' })
  await request(tasks + '/quay:T-1', 403, 'PATCH', { house: 'hill', status: 'dropped' })
  for (const id of ['hill:T-1', 'hill%3AT-2', 'T-1', 'quay:T-2', 'quay:T-3', 'quay:T-4', 'quay:T-99']) {
    await request(tasks + '/' + id, 404, 'PATCH', { status: 'dropped', notes: 'Bad' })
  }
  assert.deepEqual(await request(tasks, 200), before)
  for (const store of [local, foreign]) assert.equal(store.one('select count(*) n from work where said_state is not null or about is not null').n, 0)
  assert.equal(foreign.one('select count(*) n from work').n, 2)
})

test('typed writes persist in one store, preserve proof rules and roll back disallowed data', async (t) => {
  const { request, local, foreign } = await setup(t)
  const created = await request(tasks, 201, 'POST', { title: 'Raise sail', owner: 'crew', notes: 'At noon' })
  assert.deepEqual(created, { house: 'quay', id: 'quay:T-2', title: 'Raise sail', owner: 'crew', notes: 'At noon', status: 'moving' })
  const route = tasks + '/' + encodeURIComponent(created.id)
  const later = await request(route, 200, 'PATCH', { status: 'later', owner: 'pilot', notes: 'Wind' })
  assert.deepEqual(later, { ...created, status: 'later', owner: 'pilot', notes: 'Wind' })
  for (const body of [null, [], {}, '{', { status: 'done' }, { proof: 'x' }, { status: 'done', proof: 'file:///x' },
    { owner: 1 }, { notes: {} }, { status: 'bogus' }, { title: 'Rename' }, { person: true }]) await request(route, 400, 'PATCH', body)
  for (const body of [{ title: '' }, { title: 1 }, { title: 'x', id: 'hill:T-2' }]) await request(tasks, 400, 'POST', body)
  await request(tasks, 413, 'POST', { title: 'a'.repeat(270000) })
  await request(tasks, 403, 'POST', { title: 'restricted' })
  await request(route, 403, 'PATCH', { status: 'dropped', notes: 'restricted' })
  assert.deepEqual((await request(tasks, 200)).tasks.find((row) => row.id === created.id), later)
  assert.equal(local.one('select count(*) n from work').n, 2)
  const done = await request(route, 200, 'PATCH', { status: 'done', owner: null, notes: null, proof: 'https://example.org/receipt' })
  assert.deepEqual(done, { ...created, status: 'done', owner: null, notes: null })
  assert.equal((await request(status, 200)).counts.done, 1)
  assert.equal(foreign.one("select title from work where id = 'T-2'").title, 'Other task')
})

test('status and owner edits cannot take over an active claim', async (t) => {
  const { local, request } = await setup(t)
  verbs.claim(local, { id: 'T-1', who: 'crew', run: 'watch' })
  for (const body of [{ status: 'dropped' }, { owner: 'pilot' }]) await request(tasks + '/quay:T-1', 409, 'PATCH', body)
  const row = await request(tasks + '/quay:T-1', 200, 'PATCH', { notes: 'High tide' })
  assert.equal(row.owner, 'crew')
  assert.equal(row.notes, 'High tide')
  assert.equal(local.one('select count(*) n from claim').n, 1)
})
