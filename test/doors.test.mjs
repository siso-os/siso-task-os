import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { openStore } from '../src/store.mjs'
import { answer } from '../src/mcp.mjs'
import { deviceOf, server } from '../src/serve.mjs'
import { steps } from '../src/sources.mjs'
import { verbs } from '../src/say.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const house = { id: 'quay', name: 'Quay', people: ['Mara'], devices: ['maras-phone'], sources: [] }
async function open(run, more = {}) { const store = openStore(':memory:'); verbs.add(store, { title: 'Sort the boats', by: 'Mara' }); const at = server([{ ...house, ...more }], { stores: [store], run: async () => ({ stdout: 'https://quay.example/#/door/once' }), who: async (ip) => ({ '192.0.2.1': 'maras-phone', '192.0.2.2': 'a-client' })[ip] ?? null }); await new Promise((go) => at.listen(0, '127.0.0.1', go)); const { port } = at.address(); try { await run((options, body) => new Promise((good, bad) => { const req = http.request({ host: '127.0.0.1', port, path: '/api/board', headers: {}, ...options }, (res) => { let text = ''; res.on('data', (part) => (text += part)).on('end', () => good({ status: res.statusCode, text })) }); req.on('error', bad); req.end(body) }), port, store) } finally { at.close(); at.closeAllConnections() } }

test('its own devices get in, a client’s laptop on the same network does not, nor does a made-up host', () => open(async (get) => {
  assert.equal((await get({})).status, 200); assert.equal((await get({ headers: { 'x-forwarded-for': '192.0.2.1' } })).status, 200)
  for (const headers of [{ 'x-forwarded-for': '192.0.2.2' }, { 'x-forwarded-for': '9.9.9.9' }, { 'x-forwarded-for': '192.0.2.2, 192.0.2.1' }, { host: 'evil.example' }]) assert.equal((await get({ headers })).status, 403, JSON.stringify(headers))
}))
test('only the page changes things, and not outside its folder', () => open(async (get, port, store) => {
  const does = (headers, body = { house: 'quay', verb: 'done', id: 'T-1' }) => get({ method: 'POST', path: '/api/do', headers: { 'content-type': 'application/json', host: `localhost:${port}`, ...headers } }, JSON.stringify(body)), origin = `http://localhost:${port}`
  assert.equal((await does({})).status, 403); assert.equal((await does({ origin: 'https://evil.example' })).status, 403); assert.equal((await does({ origin, 'content-type': 'text/plain' })).status, 403)
  assert.equal((await does({ origin }, { house: 'quay', verb: 'constructor' })).status, 400); assert.equal((await does({ origin }, { house: 'quay', verb: 'done', id: 'T-9' })).status, 400)
  assert.equal((await does({ origin })).status, 200); assert.equal(store.one('select said_state from work').said_state, 'done')
  for (const bad of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json']) assert.equal((await get({ path: bad })).status, 404)
}))
test('a device nobody can look up is nobody', async () => { assert.equal(await deviceOf('1.2.3.4; rm', async () => ({ stdout: '{"Node":{"Name":"x.y"}}' })), null); assert.equal(await deviceOf('1.2.3.4', async () => { throw new Error('no') }), null) })
test('an agent finds, takes and finishes, and is told no without proof', () => {
  const store = openStore(':memory:'), call = (name, args) => answer(store, house, { id: 1, method: 'tools/call', params: { name, arguments: args } }).result; verbs.add(store, { title: 'Sort the boats', by: 'Mara' })
  assert.match(call('work', {}).content[0].text, /T-1 .*Just asked.*Sort the boats/); assert.match(call('take_work', { id: 'T-1', who: 'Boats chat' }).content[0].text, /is yours/); assert.match(call('read_work', { id: '1' }).content[0].text, /With Boats chat/)
  assert.equal(call('finish_work', { id: 'T-1' }).isError, true); assert.match(call('finish_work', { id: 'T-1', proof: 'https://quay.example/boats' }).content[0].text, /done/); assert.equal(answer(store, house, { method: 'notifications/initialized' }), null); assert.equal(answer(store, house, { id: 2, method: 'nope' }).error.code, -32601)
})
test('steps are read as people write them', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-')); fs.writeFileSync(path.join(folder, 'plan.md'), '| | Step | When | Who | Today |\n|---|---|---|---|---|\n| 🟡 | **1. One version is ready** | every check is green | Boats | 24 Dec 13:35, nearly |\n| ⬜ | **2. Three good days** | three in a row | Mara | none yet |\n| ✅ | **3. It floats** | it floats | Boats | 1 Dec |\n- [ ] Buy rope\n- [x] Buy paint\n')
  const got = await steps({ id: 'plan', file: 'plan.md', year: 2026 }, { folder }); assert.deepEqual(got.map((one) => [one.ref, one.state, one.facts.started]), [['plan:1', 'open', true], ['plan:2', 'open', false], ['plan:3', 'done', true], ['plan:Buy rope', 'open', undefined], ['plan:Buy paint', 'done', undefined]]); assert.equal(got[0].moved_at, '2026-12-24T13:35:00.000Z'); assert.equal(got[0].facts.who, 'Boats')
})
test('words that are no verb are looked for, and a verb spelt wrong is said', async () => {
  const { execFileSync, spawnSync } = await import('node:child_process'), folder = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-')), env = { ...process.env, TASK_OS_HOUSES: path.join(folder, 'houses.json') }, bin = new URL('../bin/task-os.mjs', import.meta.url).pathname, go = (...args) => execFileSync(process.execPath, ['--no-warnings', bin, ...args], { env, encoding: 'utf8' })
  go('init', 'quay', path.join(folder, 'quay')); go('add', 'Sort the boat list'); go('add', 'Paint the shed')
  assert.match(go('boat', 'list'), /Sort the boat list/); assert.doesNotMatch(go('boat', 'list'), /Paint/); assert.match(spawnSync(process.execPath, ['--no-warnings', bin, 'shwo', 'T-1'], { env, encoding: 'utf8' }).stderr, /No shwo/)
  fs.rmSync(folder, { recursive: true, force: true })
})
test('the page gives its own devices a way in to the app, and nobody else', () => open(async (get, port) => {
  const ask = (headers = {}) => get({ method: 'POST', path: '/api/app', headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}`, ...headers } }, JSON.stringify({ house: 'quay' }))
  assert.deepEqual(JSON.parse((await ask()).text), { url: 'https://quay.example/#/door/once' })
  assert.equal((await ask({ origin: 'https://evil.example' })).status, 403); assert.equal((await ask({ 'x-forwarded-for': '192.0.2.2' })).status, 403)
  assert.equal(JSON.parse((await get({})).text).houses[0].app, true)
}, { app: { link: ['way-in'] } }))
