import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { around, checkQuestion, sayings } from '../src/check.mjs'
import { board, gather } from '../src/gather.mjs'
import { openStore } from '../src/store.mjs'
import { verbs } from '../src/say.mjs'

const now = Date.parse('2026-12-24T12:00:00Z')
/** Two saved chats: Mara asks in the first, and an agent speaks of it days later in the second, which Mara never typed in. */
function world(later) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-')), root = path.join(folder, 'saved'), put = (thread, title, day, text, prompts) => { fs.mkdirSync(path.join(root, thread), { recursive: true }); fs.writeFileSync(path.join(root, thread, `${day}.md`), text); return { thread, title, project: 'quay', path: thread, prompts, created: `${day}T08:00:00.000Z`, updated: `${day}T09:00:00.000Z` } }
  const rows = [put('a', 'Boat list', '2026-12-18', '# a\n\n## 08:00Z · Mara\n\nplease sort the boat list by price for me\n\n### 08:20Z · Agent\n\nI looked at the boat list and will sort it by price tomorrow, nothing is built yet.\n', 1), put('b', 'Night shift', '2026-12-20', `# b\n\n### 08:10Z · Agent\n\n${later}\n`, 0)]
  fs.mkdirSync(path.join(root, 'index')); fs.writeFileSync(path.join(root, 'index', 'all.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  return { id: 'quay', name: 'Quay', people: ['Mara'], folder, sources: [{ id: 'said', kind: 'saved-chats', folder: root, link: 'https://chats.example/{id}' }] }
}
const left = { about: 'boats', left: [{ title: 'The boat list is sorted by price', quote: 'sort the boat list by price', left: 'Nothing is built.', asked: '2026-12-18 08:00Z', distance: 'now', kind: 'job', needs_person: true }] }
const reader = (says, seen = []) => async (question) => { if (question.startsWith('Below is a chat')) return left; if (question.startsWith('Two lists')) return []; seen.push(question); return says }
const round = async (house, says, store = openStore(':memory:'), at = now) => { const seen = [], report = await gather(store, house, { now: at, ask: reader(says, seen) }); return { report, store, seen, all: board(store, house, { now: at }) } }

test('an agent’s later answer finishes what was asked in another chat, and is kept as the proof', async () => {
  const { report, all, seen } = await round(world('The boat list now sorts by price. It is merged and I saw it on the live page.'), [{ n: 1, now: 'done', by: 'L1', left: null, yours: null }])
  assert.match(seen[0], /L1: \[2026-12-20\] The boat list now sorts/); assert.equal(report.finished, 1); assert.equal(all[0].state, 'done'); assert.equal(all[0].proof, 'https://chats.example/b')
})
test('done by a line that was never shown is not done', async () => { const { report, all } = await round(world('The boat list now sorts by price and is on the live page.'), [{ n: 1, now: 'done', by: 'L7' }]); assert.equal(report.finished, 0); assert.equal(all[0].state, 'lost') })
test('only the check may say it waits on the person, and it says what for', async () => {
  const house = world('Nothing about it here, only the weather and the tide tables for tomorrow.')
  assert.equal((await round(house, [{ n: 1, now: 'open', by: null, left: 'Build the sort.', yours: null }])).all[0].state, 'lost')
  const { all } = await round(house, [{ n: 1, now: 'open', by: null, left: 'Pay for it.', yours: 'Pay the harbour fee' }]); assert.equal(all[0].state, 'you'); assert.equal(all[0].yours, 'Pay the harbour fee')
})
test('it is asked once, and again only when something new is said', async () => {
  const house = world('The boat list still does not sort by price, the page is only drawn.'), first = await round(house, [{ n: 1, now: 'open', by: null, left: 'The sort itself.', yours: null }]); assert.equal(first.seen.length, 1)
  assert.equal((await round(house, [], first.store, now + 1000)).seen.length, 0)
  fs.appendFileSync(path.join(house.sources[0].folder, 'b', '2026-12-20.md'), ''); fs.mkdirSync(path.join(house.sources[0].folder, 'c')); fs.writeFileSync(path.join(house.sources[0].folder, 'c', '2026-12-22.md'), '# c\n\n### 10:00Z · Agent\n\nThe boat list sorts by price now, on the live page, seen by Mara.\n')
  fs.appendFileSync(path.join(house.sources[0].folder, 'index', 'all.jsonl'), JSON.stringify({ thread: 'c', title: 'Late', project: 'quay', path: 'c', prompts: 0, created: '2026-12-22T10:00:00.000Z', updated: '2026-12-22T10:00:00.000Z' }) + '\n')
  assert.equal((await round(house, [{ n: 1, now: 'done', by: 'L1' }], first.store, now + 2000)).all[0].state, 'lost', 'not again within the hour'); assert.equal((await round(house, [{ n: 1, now: 'done', by: 'L1' }], first.store, now + 7 * 36e5)).all[0].state, 'done')
})
test('a person who says it is not done is believed over the check', async () => { const house = world('The boat list now sorts by price, merged and live on the page.'), says = [{ n: 1, now: 'done', by: 'L1' }], { store } = await round(house, says); verbs.open(store, { id: 'T-1', by: 'Mara', now: now + 500 }); assert.notEqual((await round(house, says, store, now + 7 * 36e5)).all[0].state, 'done') })
test('a reader that breaks is said, and nothing changes', async () => { const { report, all } = await round(world('Only the tide tables and the weather for tomorrow morning are here.'), 'not a list'); assert.match(report.faults.join(), /checking: the answer was not a list/); assert.equal(all[0].checked, null) })
test('the chat it was asked in does not count as later news, and a long answer is cut to the part that speaks of it', () => {
  const said = sayings(world('The boat list now sorts by price, merged and live on the page.'), { now }); assert.deepEqual(said.find('The boat list is sorted by price', { since: '2026-12-18T00:00:00.000Z', not: ['a'] }).map((line) => line.chat), ['b'])
  assert.match(around(`${'weather '.repeat(200)}the boat list sorts by price ${'tide '.repeat(200)}`, ['boat', 'price']), /boat list sorts by price/)
  assert.match(checkQuestion([{ work: { title: 'x', asked_at: '2026-12-18T00:00:00Z' }, lines: [] }], { person: 'Mara' }), /nothing later speaks of it/)
})
test('a chat that may no longer be read keeps what was found in it', async () => { const house = world('Nothing about it here, only the weather and the tide tables.'), { store } = await round(house, [{ n: 1, now: 'open' }]); house.sources[0].never = 'boat list'; store.run("delete from kept where what = 'seen'"); assert.equal((await round(house, [], store, now + 1000)).all[0].state, 'lost') })
test('a change closed with a note that it landed another way is shown to the check, found by the number the work names', async () => {
  const store = openStore(':memory:'), house = world('Nothing about it here, only the weather and the tide tables for tomorrow.')
  store.run("insert into place (source, ref, title, url, state, moved_at, seen_at, facts) values ('github', 'quay/boats!852', 'Prices first', 'https://git.example/852', 'shut', '2026-12-19T09:00:00.000Z', '2026-12-24T11:00:00.000Z', ?)", JSON.stringify({ last: 'Landed on main inside #925.' }))
  store.run("insert into place (source, ref, title, url, state, moved_at, seen_at, facts) values ('github', 'quay/boats!1852', 'A stranger', null, 'shut', '2026-12-19T09:00:00.000Z', '2026-12-24T11:00:00.000Z', '{}')")
  const named = { ...left, left: [{ ...left.left[0], left: '#852 is not merged yet.' }] }, seen = []
  await gather(store, house, { now, ask: async (question) => { if (question.startsWith('Below is a chat')) return named; if (question.startsWith('Two lists')) return []; seen.push(question); return [{ n: 1, now: 'done', by: 'L1' }] } })
  assert.match(seen[0], /L1: \[2026-12-19\] change quay\/boats#852 was closed without a merge: Prices first\. Its last note: Landed on main inside #925\./); assert.doesNotMatch(seen[0], /A stranger/)
  const all = board(store, house, { now }); assert.equal(all[0].state, 'done'); assert.equal(all[0].proof, 'https://git.example/852')
})
