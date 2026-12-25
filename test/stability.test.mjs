// What keeps many agents on one API going: nobody's check, git or write holds up the others, and a hand-off arrives whole.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { createApiServer, remoteRpc } from '../src/api.mjs'
import { buildPacket } from '../src/contract.mjs'
import { board, gather } from '../src/gather.mjs'
import { call } from '../src/mcp.mjs'
import { verbs } from '../src/say.mjs'
import { runSteps, runStepsAsync } from '../src/steps.mjs'
import { openStore } from '../src/store.mjs'

const NOW = Date.parse('2026-12-25T11:00:00.000Z')
const folderFor = (t) => { const at = fs.mkdtempSync(path.join(os.tmpdir(), 'tos-stable-')); t.after(() => fs.rmSync(at, { recursive: true, force: true })); return at }
const until = async (what, most = 8000) => { const end = Date.now() + most; while (!what()) { if (Date.now() > end) throw new Error('waited too long'); await pause(15) } }
/** A check that says it began, then runs until `<name>.go` is there. It can only end if the API still answers us meanwhile. */
const gated = (folder, name) => ({ cmd: [process.execPath, '-e', `const fs = require('fs'); fs.appendFileSync('order', '${name} began\\n'); setInterval(() => { if (fs.existsSync('${name}.go')) { fs.appendFileSync('order', '${name} ended\\n'); process.exit(0) } }, 10)`], cwd: folder, timeout: 10_000 })
const order = (folder) => { try { return fs.readFileSync(path.join(folder, 'order'), 'utf8').trim().split('\n') } catch { return [] } }

async function api(t, house, store) {
  const made = createApiServer([house], { tokens: { [house.id]: 'quay-token' }, stores: [store] })
  await new Promise((go) => made.server.listen(0, '127.0.0.1', go))
  t.after(() => new Promise((go) => { made.server.close(go); made.server.closeAllConnections() }))
  const url = `http://127.0.0.1:${made.server.address().port}/house/${house.id}/rpc`
  const ask = async (name, args = {}) => (await remoteRpc({ url, token: 'quay-token', payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).result
  return { ...made, url, ask }
}

test('a long list of failures never cuts the next step out of a packet', () => {
  const store = openStore(':memory:'), house = { id: 'quay', name: 'Quay', sources: [] }
  const id = verbs.add(store, { title: 'Rebuild the crane parser', now: NOW })
  const next = `Read the crane log backwards from the last good row, ${'then compare the two halves, '.repeat(7)}and stop at row 7.`
  assert.ok(next.length > 220 && next.length <= 300)
  const claim = verbs.claim(store, { id, who: 'a-helper-with-a-rather-long-name', run: 'run-1', now: NOW })
  verbs.checkpoint(store, { id, status: 'hand_off', failed: ['tried the regex reader '.repeat(12), 'tried the stream reader '.repeat(12)], next, token: claim.token, run: 'run-1', now: NOW })
  const packet = call(store, house, 'take_work', { id, who: 'second', run: 'run-2' }, 'agent', { now: NOW + 1000 })
  assert.ok(packet.includes(`\n  next: ${next}`), packet)
  assert.match(packet, /failed: tried the regex reader/)
  store.close()
})

test('a packet over its limit gives up its last lines, and keeps the newest next step whole', () => {
  const store = openStore(':memory:'), house = { id: 'quay', name: 'Quay', sources: [] }, wide = (n) => 'đường ống cảng '.repeat(50).slice(0, n).trim()
  const id = verbs.add(store, { title: wide(190), quote: wide(600), about: wide(600), now: NOW })
  const steps = []
  for (let n = 0; n < 4; n++) {
    const claim = verbs.claim(store, { id, who: `helper-${n}`, run: `run-${n}`, now: NOW + n }), next = `step ${n}: ${wide(270)} end-${n}`
    verbs.checkpoint(store, { id, status: 'hand_off', failed: [wide(300)], next, token: claim.token, run: `run-${n}`, now: NOW + n })
    steps.push(next)
  }
  const item = { ...board(store, house, { now: NOW + 10 }).find((one) => one.id === id), places: [1, 2, 3, 4].map((n) => ({ source: 'list', title: wide(200), state: 'open', url: `https://quay.example/${n}`, facts: {} })) }
  const packet = buildPacket(store, house, item, { now: NOW + 10 })
  assert.ok(Buffer.byteLength(packet, 'utf8') <= 2800)
  assert.ok(packet.includes(`next: ${steps[3]}`), 'the newest next step is whole')
  assert.match(packet, /\(truncated\)$/)
  assert.doesNotMatch(packet, /\uFFFD/)
  // An older step is there whole or not at all.
  for (const [n, step] of steps.entries()) assert.equal(packet.includes(`step ${n}:`), packet.includes(step))
  store.close()
})

test('others are answered while an agent finishes work with a slow check', async (t) => {
  const folder = folderFor(t), store = openStore(path.join(folder, 'quay.db')), house = { id: 'quay', name: 'Quay', folder, sources: [], checks: { slow: gated(folder, 'slow') } }
  t.after(() => store.close())
  const id = verbs.add(store, { title: 'Sort the boats' }), { ask, busy } = await api(t, house, store)
  let finished = false
  const finishing = ask('finish_work', { id, check_id: 'slow' }).then((got) => { finished = true; return got })
  await until(() => order(folder).includes('slow began'))
  for (const tool of ['work', 'compass', 'ready_work']) assert.ok(!(await ask(tool)).isError)
  assert.match((await ask('take_work', { id: verbs.add(store, { title: 'Paint the shed' }), who: 'Bo' })).content[0].text, /is yours/)
  assert.equal(finished, false)
  assert.equal(busy(), true, 'a restart waits for the answer under way')
  fs.writeFileSync(path.join(folder, 'slow.go'), '')
  assert.match((await finishing).content[0].text, new RegExp(`${id} is done`))
  assert.equal(busy(), false)
  assert.equal(store.one('select ran_by from proof where work = ?', id).ran_by, 'task-os-check')
})

test('others are answered while the fleet report waits for the chat app\'s database', async (t) => {
  const folder = folderFor(t), chats = new DatabaseSync(path.join(folder, 'chats.db')), store = openStore(':memory:')
  t.after(() => { chats.close(); store.close() })
  chats.exec("create table orchestration_v2_projection_runs (thread_id text, requested_at text)")
  chats.prepare('insert into orchestration_v2_projection_runs values (?, ?)').run('chat-1', new Date().toISOString())
  // The chat app holds its database, and lets go only after another agent got an answer.
  chats.exec('begin exclusive')
  const { ask } = await api(t, { id: 'quay', name: 'Quay', folder, sources: [{ id: 'chats', kind: 'chats', db: 'chats.db' }] }, store)
  let reported = false
  const report = ask('fleet_status').then((got) => { reported = true; return got })
  await pause(100)
  assert.ok(!(await ask('work')).isError)
  assert.equal(reported, false)
  chats.exec('commit')
  assert.match((await report).content[0].text, /T3 coverage: .* 1 runs/)
})

test('two checks never run at once', async (t) => {
  const folder = folderFor(t), store = openStore(':memory:'), house = { id: 'quay', name: 'Quay', folder, sources: [], checks: { one: gated(folder, 'one'), two: gated(folder, 'two') } }
  t.after(() => store.close())
  const a = verbs.add(store, { title: 'Sort the boats' }), b = verbs.add(store, { title: 'Paint the shed' }), { ask } = await api(t, house, store)
  const first = ask('finish_work', { id: a, check_id: 'one' })
  await until(() => order(folder).includes('one began'))
  fs.writeFileSync(path.join(folder, 'two.go'), '')
  const second = ask('finish_work', { id: b, check_id: 'two' })
  await ask('work'); await pause(150)
  assert.deepEqual(order(folder), ['one began'])
  fs.writeFileSync(path.join(folder, 'one.go'), '')
  await Promise.all([first, second])
  assert.deepEqual(order(folder), ['one began', 'one ended', 'two began', 'two ended'])
})

test('work that went to someone else during a check is not closed by the first agent', async (t) => {
  const folder = folderFor(t), store = openStore(':memory:'), house = { id: 'quay', name: 'Quay', folder, sources: [], checks: { slow: gated(folder, 'slow') } }
  t.after(() => store.close())
  const id = verbs.add(store, { title: 'Sort the boats' }), mine = verbs.claim(store, { id, who: 'Ada', run: 'run-ada' }), { ask } = await api(t, house, store)
  const finishing = ask('finish_work', { id, check_id: 'slow', run: 'run-ada', token: mine.token })
  await until(() => order(folder).includes('slow began'))
  verbs.claim(store, { id, who: 'Bo', run: 'run-bo', force: true })
  fs.writeFileSync(path.join(folder, 'slow.go'), '')
  const got = await finishing
  assert.equal(got.isError, true)
  assert.match(got.content[0].text, /held by Bo/)
  assert.equal(store.one('select said_state from work where id = ?', id).said_state, null)
  assert.equal(store.one('select who from claim where work = ?', id).who, 'Bo')
})

test('a check that runs out of time is stopped with everything it started', async (t) => {
  const folder = folderFor(t), pidFile = path.join(folder, 'pid')
  const program = { cmd: 'sh', args: ['-c', `sleep 30 & echo $! > ${pidFile}; echo half; wait`], cwd: folder, timeout: 400 }
  const got = await runStepsAsync((function* () { return yield program })())
  assert.deepEqual([got.status !== 0, got.timedOut, got.stdout], [true, true, 'half\n'])
  const pid = Number(fs.readFileSync(pidFile, 'utf8'))
  await until(() => { try { process.kill(pid, 0); return false } catch { return true } })
})

test('both ways of running a program give the same answer', async () => {
  for (const [cmd, args] of [['sh', ['-c', 'echo out; echo err >&2']], ['sh', ['-c', 'echo no; exit 3']], ['no-such-program-here', []], ['sh', ['a\0b']]]) {
    const steps = function* () { return yield { cmd, args, timeout: 5000 } }
    let waited
    try { waited = runSteps(steps()) } catch { waited = { status: 1, stdout: '' } }
    const later = await runStepsAsync(steps())
    assert.deepEqual([later.status, later.stdout], [waited.status, waited.stdout], cmd)
  }
})

test('a commit is checked over the API, and one that is not here is not looked up on the network', async (t) => {
  const folder = folderFor(t), git = (...args) => execFileSync('git', ['-C', folder, '-c', 'user.name=Quay', '-c', 'user.email=quay@example.com', ...args], { encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main'); fs.writeFileSync(path.join(folder, 'a.txt'), 'a'); git('add', 'a.txt'); git('commit', '-qm', 'Sort the boats')
  // A partial clone whose origin leaves a mark if anything asks it for a commit.
  const asked = path.join(folder, 'asked')
  git('config', 'core.repositoryformatversion', '1'); git('config', 'extensions.partialclone', 'origin'); git('config', 'remote.origin.promisor', 'true')
  git('config', 'remote.origin.url', `ext::sh -c touch% ${asked}`); git('config', 'protocol.ext.allow', 'always')
  const store = openStore(':memory:'), house = { id: 'quay', name: 'Quay', folder, sources: [] }
  t.after(() => store.close())
  const a = verbs.add(store, { title: 'Sort the boats' }), b = verbs.add(store, { title: 'Paint the shed' }), { ask } = await api(t, house, store)
  const sha = git('rev-parse', 'HEAD')
  assert.match((await ask('finish_work', { id: a, proof: sha.slice(0, 10) })).content[0].text, /is done/)
  assert.deepEqual({ ...store.one('select sha, tree, ran_by from proof where work = ?', a) }, { sha, tree: git('rev-parse', 'HEAD^{tree}'), ran_by: 'git-verify' })
  assert.match((await ask('finish_work', { id: b, proof: 'f'.repeat(40) })).content[0].text, /moved to To check/)
  assert.equal(fs.existsSync(asked), false)
})

test('looking things up goes on while another program holds the file, and the call is still counted', async (t) => {
  const folder = folderFor(t), file = path.join(folder, 'quay.db'), store = openStore(file)
  t.after(() => store.close())
  verbs.add(store, { title: 'Sort the boats' })
  const { ask } = await api(t, { id: 'quay', name: 'Quay', folder, sources: [] }, store)
  // It lets go only when told to.
  const other = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `import { DatabaseSync } from 'node:sqlite'
    const db = new DatabaseSync(${JSON.stringify(file)}); db.exec('begin immediate'); console.log('held'); process.stdin.once('data', () => { db.exec('commit'); db.close(); process.exit(0) })`])
  t.after(() => other.kill())
  await new Promise((go) => other.stdout.once('data', go))
  // How long each try for the file would have waited, read as it is made: no clock, so a busy machine changes nothing.
  const waits = [], exec = store.db.exec.bind(store.db)
  store.db.exec = (sql) => { if (sql === 'begin immediate') waits.push(store.one('pragma busy_timeout').timeout); return exec(sql) }
  for (const tool of ['work', 'compass', 'read_work']) assert.ok(!(await ask(tool, { id: 'T-1' })).isError)
  assert.ok(waits.length >= 3 && waits.every((ms) => ms === 0), `a look-up waited for the file: ${waits}`)
  const counted = () => store.one("select count(*) n from mcp_call where kind = 'read'").n
  assert.equal(counted(), 0)
  other.stdin.write('go\n')
  await until(() => counted() === 3)
  assert.equal(store.one('pragma busy_timeout').timeout, 15_000, 'a write still waits its turn')
})

test('a round holds no lock while it waits for a source or a model', async (t) => {
  const folder = folderFor(t), file = path.join(folder, 'quay.db'), store = openStore(file), other = openStore(file)
  t.after(() => { store.close(); other.close() })
  other.db.exec('pragma busy_timeout = 0')
  const at = new Date(NOW).toISOString()
  fs.writeFileSync(path.join(folder, 'list.json'), JSON.stringify(['Paint the old shed door', 'Paint the old shed doors', 'Paint the old shed door red'].map((title, id) => ({ id, title, state: 'open', at }))))
  const house = { id: 'quay', name: 'Quay', folder, sources: [{ id: 'list', kind: 'command', file: 'list.json', map: { ref: 'id', title: 'title', state: 'state', moved_at: 'at' }, states: { '*': 'open' } }] }
  let asked = 0
  await gather(store, house, { now: NOW, ask: async () => {
    asked++
    await pause(5)
    other.db.exec('begin immediate'); other.db.exec('commit')
    throw new Error('no model here')
  } })
  assert.ok(asked > 0)
})

test('a body that is no request gets an answer, and the API stays up', async (t) => {
  const store = openStore(':memory:'), { url, ask } = await api(t, { id: 'quay', name: 'Quay', sources: [] }, store)
  t.after(() => store.close())
  const got = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer quay-token' }, body: 'null' })
  assert.equal(got.status, 400)
  assert.ok(!(await ask('work')).isError)
})
