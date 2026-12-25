import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { board, gather } from '../src/gather.mjs'
import { near } from '../src/join.mjs'
import { openStore } from '../src/store.mjs'
import { verbs } from '../src/say.mjs'

const now = Date.parse('2026-12-24T12:00:00Z'), day = 864e5
function world(list) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-')), put = (rows) => fs.writeFileSync(path.join(folder, 'list.json'), JSON.stringify(rows))
  put(list)
  return { put, folder, house: { id: 'quay', name: 'Quay', people: ['Mara'], folder, reader: false, sources: [{ id: 'list', kind: 'command', file: 'list.json', map: { ref: 'id', title: 'title', state: 'state', moved_at: 'at' }, states: { closed: 'done', '*': 'open' } }] } }
}
const row = (id, title, state = 'open', days = 1) => ({ id, title, state, at: new Date(now - days * day).toISOString() })
const titles = (store, house, state) => board(store, house, { now }).filter((one) => one.state === state).map((one) => one.title)

test('a second round makes nothing twice', async () => { const { house } = world([row(1, 'Sort the boats'), row(2, 'Paint the shed')]), store = openStore(':memory:'); assert.equal((await gather(store, house, { now })).made, 2); assert.equal((await gather(store, house, { now: now + 1000 })).made, 0); assert.equal(titles(store, house, 'moving').length, 2) })
test('closed there is done here, and gone from the list is let go', async () => { const { house, put } = world([row(1, 'Sort the boats'), row(2, 'Paint the shed'), row(3, 'Call the bank')]), store = openStore(':memory:'); await gather(store, house, { now }); put([row(1, 'Sort the boats', 'closed'), row(3, 'Call the bank')]); await gather(store, house, { now: now + 1000 }); assert.deepEqual(titles(store, house, 'done').sort(), ['Paint the shed', 'Sort the boats']) })
test('a source that breaks is said, and nothing it held is lost or closed', async () => { const { house, folder } = world([row(1, 'Sort the boats')]), store = openStore(':memory:'); await gather(store, house, { now }); fs.rmSync(path.join(folder, 'list.json')); const report = await gather(store, house, { now: now + 1000 }); assert.equal(report.faults.length, 1); assert.deepEqual(titles(store, house, 'moving'), ['Sort the boats']) })
test('what a person said stays said, whatever the next round reads', async () => {
  const { house } = world([row(1, 'Sort the boats'), row(2, 'Paint the shed')]), store = openStore(':memory:'); await gather(store, house, { now })
  verbs.name(store, { id: 'T-1', title: 'Boats by price', by: 'Mara' }); verbs.drop(store, { id: 'T-2', why: 'sold the shed', by: 'Mara' }); await gather(store, house, { now: now + 1000 })
  const all = board(store, house, { now }); assert.equal(all.find((one) => one.id === 'T-1').title, 'Boats by price'); assert.equal(all.find((one) => one.id === 'T-2').state, 'dropped')
})
test('the reader joins two that are one, and split takes them apart for good', async () => {
  const { house } = world([row(1, 'Sort the boat list by price'), row(2, 'The boat list is sorted by price')]), store = openStore(':memory:'), ask = async (question) => [question.startsWith('Two lists') ? { n: 1, same: 'T-1' } : { n: 1, missed: null, into: 'T-1' }]
  assert.equal((await gather(store, house, { now, ask })).joined, 1); assert.equal(board(store, house, { now }).length, 1); assert.equal(board(store, house, { now })[0].places.length, 2)
  assert.equal(verbs.split(store, { id: 'T-1', by: 'Mara' }), 'T-2'); assert.equal((await gather(store, house, { now: now + 1000, ask })).joined, 0); assert.equal(board(store, house, { now }).length, 2)
})
test('nothing is folded away while something in it would be missed', async () => {
  const { house } = world([row(1, 'Eric is signed in on the laptop'), row(2, 'Cam is signed in on the laptop')]), store = openStore(':memory:'), asked = []
  const ask = async (question) => { asked.push(question); return [question.startsWith('Two lists') ? { n: 1, same: 'T-1' } : { n: 1, missed: 'Cam', into: null }] }
  assert.equal((await gather(store, house, { now, ask })).joined, 0); assert.equal(titles(store, house, 'moving').length, 2); assert.match(asked[1], /gone: Cam is signed in[^]*stays, T-1: Eric is signed in/)
  await gather(store, house, { now: now + 1000, ask }); assert.equal(asked.length, 2, 'and it is asked once'); store.close()
})
test('an answer that was never on the list joins nothing', async () => { const { house } = world([row(1, 'Sort the boat list by price'), row(2, 'The boat list is sorted by price')]), store = openStore(':memory:'); assert.equal((await gather(store, house, { now, ask: async () => [{ n: 1, same: 'T-99', by: 'x' }] })).joined, 0) })
test('an agent cannot say done without showing it; a person can', async () => { const { house } = world([row(1, 'Sort the boats')]), store = openStore(':memory:'); await gather(store, house, { now }); assert.throws(() => verbs.done(store, { id: 'T-1', by: 'agent' }), /Show it/); verbs.done(store, { id: '1', by: 'Mara', person: true }); assert.deepEqual(titles(store, house, 'done'), ['Sort the boats']); verbs.open(store, { id: 'T-1', by: 'Mara' }); assert.deepEqual(titles(store, house, 'moving'), ['Sort the boats']) })
test('near finds the same words in another shape, and not a stranger', () => { const all = [{ title: 'The phone rings when a server breaks' }, { title: 'Paint the shed green' }, { title: 'New sails for the boat' }]; assert.equal(near('Mara’s phone rings if any server breaks', all)[0], all[0]); assert.equal(near('Bake bread for the morning', all).length, 0) })
