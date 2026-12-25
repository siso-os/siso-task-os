import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore } from '../src/store.mjs'
import { addEdge, graphOf } from '../src/deps.mjs'
import { scoreBoard, readyQueue } from '../src/score.mjs'
import { gather, renewRunningClaims } from '../src/gather.mjs'
import { call } from '../src/mcp.mjs'
import { verbs, verifyProof } from '../src/say.mjs'

const at = Date.parse('2026-12-24T12:00:00Z'), iso = new Date(at).toISOString(), house = { id: 'quay', name: 'Quay' }
const add = (store, title, more = {}) => verbs.add(store, { title, now: iso, ...more })

test('dependency cycles are rejected with the existing order named', () => {
  const store = openStore(':memory:'), a = add(store, 'One'), b = add(store, 'Two'), c = add(store, 'Three')
  assert.throws(() => addEdge(store, { work: a, needs: a, now: at }), /T-1.*itself/)
  addEdge(store, { work: a, needs: b, now: at }); assert.throws(() => addEdge(store, { work: b, needs: a, now: at }), /T-1 needs T-2/)
  addEdge(store, { work: b, needs: c, now: at }); assert.throws(() => addEdge(store, { work: c, needs: a, now: at }), /T-1|T-2|loop/)
  store.close()
})

test('open blockers make work blocked and closing or dropping them frees it', () => {
  const store = openStore(':memory:'), blocker = add(store, 'Blocker'), dependent = add(store, 'Dependent'); verbs.need(store, { id: dependent, needs: blocker, now: at });
  const works = [blocker, dependent].map((id) => store.one('select * from work where id = ?', id)); assert.equal(graphOf(store, works.map((w) => ({ ...w, state: w.id === blocker ? 'new' : 'blocked' }))).openNeeds(dependent).length, 1)
  assert.throws(() => verbs.claim(store, { id: dependent, who: 'Mara', run: 'r', now: at }), /blocked/); verbs.done(store, { id: blocker, proof: 'https://harbour.example/blocker', person: true, by: 'Mara', now: at }); assert.equal(graphOf(store, works.map((w) => ({ ...w, state: w.id === blocker ? 'done' : 'new' }))).openNeeds(dependent).length, 0)
  const blocker2 = add(store, 'Second blocker'); verbs.need(store, { id: dependent, needs: blocker2, now: at }); verbs.drop(store, { id: blocker2, why: 'removed', by: 'Mara', now: at }); assert.equal(graphOf(store, [store.one('select * from work where id = ?', dependent), store.one('select * from work where id = ?', blocker2)].map((w) => ({ ...w, state: w.id === blocker2 ? 'dropped' : 'new' }))).openNeeds(dependent).length, 0); store.close()
})

test('scoreBoard boosts priorities, inherits blockers, and readyQueue protects far-work share', () => {
  const works = [], frees = new Map(), now = at
  for (const p of ['P0', 'P1', 'P2', 'P3']) works.push({ id: `p${p}`, title: p, state: 'new', distance: 'now', priority: p, asked: iso })
  const blocker = { id: 'blocker', title: 'blocker', state: 'new', distance: 'now', priority: 'P3', asked: iso }, blocked = { id: 'blocked', title: 'blocked', state: 'new', distance: 'now', priority: 'P3', asked: iso }; works.push(blocker, blocked); frees.set(blocker.id, [{ id: blocked.id, state: 'new' }])
  const board = scoreBoard(works, { now, freesMap: frees }); assert.ok(board.get('pP0').score > board.get('pP1').score); assert.ok(board.get('blocker').score >= board.get('blocked').score + 0.01)
  const many = Array.from({ length: 14 }, (_, n) => ({ id: `n${n}`, title: 'near', state: 'new', distance: 'now', score: 1 })).concat(Array.from({ length: 4 }, (_, n) => ({ id: `y${n}`, title: 'year', state: 'new', distance: 'year', score: 1 })), Array.from({ length: 2 }, (_, n) => ({ id: `f${n}`, title: 'far', state: 'new', distance: 'ten', score: 1 })))
  const q = readyQueue(many, { limit: 20 }); assert.equal(q.filter((x) => x.distance === 'now').length, 14); assert.equal(q.filter((x) => x.distance === 'year').length, 4); assert.equal(q.filter((x) => x.distance === 'ten').length, 2)
})

test('claims are atomic, expiry increments tokens, stale tokens cannot act, and running chats renew freely', () => {
  const store = openStore(':memory:'), id = add(store, 'Atomic work'), first = verbs.claim(store, { id, who: 'Mara', run: 'run-a', now: at, ttlMs: 120000 }); assert.equal(first.token, 1)
  assert.throws(() => verbs.claim(store, { id, who: 'Aldous', run: 'run-b', now: at + 1000 }), /already held.*Mara/)
  const takeover = verbs.claim(store, { id, who: 'Aldous', run: 'run-b', now: at + 120000 }); assert.equal(takeover.token, 2)
  assert.throws(() => verbs.heartbeat(store, { id, token: 1, run: 'run-b', now: at + 120001 }), /token mismatch/); assert.throws(() => verbs.release(store, { id, token: 1, run: 'run-a', now: at + 120001 }), /token does not match/); assert.throws(() => verbs.done(store, { id, proof: 'https://harbour.example/x', token: 1, run: 'run-a', now: at + 120001 }), /stale/)
  store.run("insert into place (source, ref, state, title, seen_at) values ('chat', 'run-b', 'running', 'chat', ?)", iso); const before = store.one('select until from claim where work = ?', id).until; assert.equal(renewRunningClaims(store, at + 130000), 1); assert.ok(store.one('select until from claim where work = ?', id).until > before); store.close()
})

test('proof verification rejects prose and absent files, records files and merged or open PRs', () => {
  const store = openStore(':memory:'), id = add(store, 'Proof work'); assert.throws(() => verifyProof(store, 'trust me'), /not a valid proof/); assert.throws(() => verifyProof(store, '/no/such/file'), /does not exist/)
  const file = path.join(os.tmpdir(), 'task-os-proof.txt'); fs.writeFileSync(file, 'harbour'); const proof = verifyProof(store, file); assert.equal(proof.kind, 'file'); assert.match(proof.says, /sha256:/)
  store.run("insert into place (source, ref, title, state, seen_at) values ('github', 'quay/harbour!9', 'PR', 'merged', ?)", iso); assert.equal(verifyProof(store, 'quay/harbour!9').ok, 1); store.run("insert into place (source, ref, title, state, seen_at) values ('github', 'quay/harbour!10', 'PR', 'open', ?)", iso); assert.equal(verifyProof(store, 'https://github.com/quay/harbour/pull/10').ok, 0)
  verbs.done(store, { id, proof: 'quay/harbour!10', by: 'agent', now: at }); assert.equal(store.one('select said_state from work where id = ?', id).said_state, null); assert.equal(store.one('select ok from proof where work = ?', id).ok, 0); store.close()
})

test('MCP take_work and next_work expose atomic claim behavior', () => {
  const store = openStore(':memory:'), id = add(store, 'MCP work'); assert.match(call(store, house, 'take_work', { id, who: 'Mara', run: 'thread-a' }, 'agent', { now: at }), /token 1/); assert.throws(() => call(store, house, 'take_work', { id, who: 'Aldous', run: 'thread-b' }, 'agent', { now: at + 1 }), /already held/); const other = add(store, 'Next work'); assert.match(call(store, house, 'next_work', { who: 'Aldous', run: 'thread-c' }, 'agent', { now: at + 2 }), /Claimed/); store.close()
})

test('four child writers add one hundred unique IDs and twenty claims', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-race-')); t.after(() => fs.rmSync(folder, { recursive: true, force: true })); const file = path.join(folder, 'race.sqlite')
  const source = `import { openStore } from ${JSON.stringify(new URL('../src/store.mjs', import.meta.url).pathname)}; import { verbs } from ${JSON.stringify(new URL('../src/say.mjs', import.meta.url).pathname)}; const s=openStore(process.argv[1]); for(let i=0;i<25;i++) verbs.add(s,{title:'child',now:'2026-12-24'}); s.close()`
  await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve, reject) => { const p = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', source, file]); p.on('exit', (code) => code ? reject(new Error(`child ${code}`)) : resolve()) })))
  const store = openStore(file), rows = store.all('select id from work'); assert.equal(rows.length, 100); const ids = new Set(rows.map((r) => r.id)); assert.equal(ids.size, 100); for (const id of rows.slice(0, 20).map((r) => r.id)) verbs.claim(store, { id, who: 'Mara', run: `r-${id}`, now: at }); assert.equal(store.all('select * from claim').length, 20); store.close()
})

test('what a plan names apart is never folded together, not by the reader and not by a shared number', async () => {
  const store = openStore(':memory:'), house = { id: 'quay', name: 'Quay', people: ['Mara'], sources: [] }
  const whole = add(store, 'Every shed is painted within a day quay/harbour#7'), north = add(store, 'The north shed is painted within a day quay/harbour#7'), south = add(store, 'The south shed is painted within a day quay/harbour#7'), tar = add(store, 'The south shed is tarred before it is painted within a day'), twice = add(store, 'The south shed is painted within one day')
  verbs.need(store, { id: whole, needs: north, now: at }); verbs.need(store, { id: whole, needs: south, now: at }); verbs.need(store, { id: south, needs: tar, now: at })
  // A reader that calls everything the same: it may join only what no plan names apart.
  const ask = async (question) => [...question.matchAll(/^(\d+)\. .*\n {3}(?:stays, )?(T-\d+):/gm)].map(([, n, id]) => ({ n: Number(n), same: id, into: id }))
  await gather(store, house, { now: at, ask })
  const into = Object.fromEntries(store.all('select id, joined from work').map((one) => [one.id, one.joined]))
  assert.deepEqual([into[whole], into[north], into[south]], [null, null, null]); assert.ok(![whole, south].includes(into[tar])); assert.ok(into[twice]); store.close()
})
