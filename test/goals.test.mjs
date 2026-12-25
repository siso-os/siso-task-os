import test from 'node:test'
import assert from 'node:assert/strict'
import { assignGoals } from '../src/goals.mjs'
import { openStore } from '../src/store.mjs'
import { verbs } from '../src/say.mjs'

const at = '2026-12-24T12:00:00.000Z'
const house = (more = {}) => ({ name: 'Quay', goals: [{ title: 'Harbour delivery', distance: 'now' }, { title: 'Harbour growth', distance: 'year' }], ...more })
function place(store, work, facts = {}, source = 'command') { store.run("insert into place (source, ref, work, title, state, seen_at, facts) values (?,?,?,?,?,?,?)", source, `${source}:${work}`, work, 'work', 'open', at, JSON.stringify(facts)) }

test('person goal overrides lock and survives later gathers', async () => {
  const store = openStore(':memory:'), id = verbs.add(store, { title: 'Ship harbour parcel', now: at })
  verbs.goal(store, { id, goal: '2', by: 'Mara', now: at }); const first = await assignGoals(store, house(), { at })
  assert.equal(first.byPerson, 1); assert.equal(store.one('select goal_id from goal_assignment where work = ?', id).goal_id, '2'); assert.equal(store.one('select locked from goal_assignment where work = ?', id).locked, 1)
  store.run('update work set goal = null where id = ?', id); await assignGoals(store, house({ goal_map: [{ goal: 1, source: 'typed' }] }), { at: at + 'x' })
  assert.equal(store.one('select goal_id from goal_assignment where work = ?', id).goal_id, '2'); store.close()
})

test('goal_map matches source, repo, project, desk, label and keywords at confidence one', async () => {
  const store = openStore(':memory:'), h = house({ goal_map: [
    { goal: 1, source: 'github' }, { goal: 1, repo: 'quay/harbour' }, { goal: 1, project: 'harbour' }, { goal: 1, desk: 'dock' }, { goal: 1, label: 'urgent' }, { goal: 1, keywords: 'sail' },
  ] })
  const ids = []
  for (const [n, facts] of [['source', {}], ['repo', { repo: 'quay/harbour' }], ['project', { project: 'harbour-app' }], ['desk', { desk: 'dock' }], ['label', { labels: ['urgent'] }], ['keyword', {}]]) {
    const id = verbs.add(store, { title: n === 'keyword' ? 'Sail the harbour' : `Work ${n}`, desk: facts.desk, now: at }); ids.push(id); place(store, id, facts, n === 'source' ? 'github' : 'command')
  }
  const report = await assignGoals(store, h, { at }); assert.equal(report.byRule, 6)
  for (const id of ids) { assert.equal(store.one('select goal_id from goal_assignment where work = ?', id).goal_id, '1'); assert.equal(store.one('select confidence from goal_assignment where work = ?', id).confidence, 1) }
  store.close()
})

test('joined place facts.goal propagates and model rejects invalid, weak or uncited evidence', async () => {
  const store = openStore(':memory:'), h = house(), source = verbs.add(store, { title: 'Source carries goal', now: at }), invalid = verbs.add(store, { title: 'Model invalid', now: at }), weak = verbs.add(store, { title: 'Model weak', now: at }), uncited = verbs.add(store, { title: 'Model uncited', now: at })
  place(store, source, { goal: 2 }); let calls = 0
  const ask = async (question) => { calls++; const ids = [...question.matchAll(/^(T-\d+)/gm)].map((m) => m[1]); return { assignments: ids.map((id) => id === invalid ? { id, goal: 99, confidence: 1, evidence: 'Model invalid' } : id === weak ? { id, goal: 1, confidence: 0.2, evidence: 'Model weak' } : id === uncited ? { id, goal: 1, confidence: 0.9, evidence: 'hallucinated' } : { id, goal: 1, confidence: 0.9, evidence: 'Model' }) } }
  const report = await assignGoals(store, h, { ask, at, modelVersion: 'v1' }); assert.equal(report.bySource, 1); assert.equal(report.byModel, 0); assert.ok(report.unassigned >= 3); assert.equal(calls, 1)
  assert.equal(store.one('select goal_id from goal_assignment where work = ?', source).goal_id, '2'); assert.equal(store.one('select goal_id from goal_assignment where work = ?', invalid).goal_id, null)
  store.close()
})

test('model batches at forty, cache hits cost zero calls, and map changes invalidate cache', async () => {
  const store = openStore(':memory:'), h = house({ goal_map: [] }), ids = Array.from({ length: 81 }, (_, n) => verbs.add(store, { title: `Unmapped harbour task ${n}`, now: at })); let calls = 0
  const ask = async (question) => { calls++; const list = [...question.matchAll(/(T-\d+)/g)].map((m) => m[1]); return { assignments: list.map((id) => ({ id, goal: 1, confidence: 0.9, evidence: 'harbour' })) } }
  const first = await assignGoals(store, h, { ask, at, modelVersion: 'v1' }); assert.equal(calls, 3); assert.equal(first.byModel, 81)
  calls = 0; store.run('update work set goal=null where goal=\'1\''); const second = await assignGoals(store, h, { ask, at, modelVersion: 'v1' }); assert.equal(calls, 0); assert.equal(second.byModel, 81)
  store.run('update work set goal=null where goal=\'1\''); await assignGoals(store, { ...h, goal_map: [{ goal: 1, keywords: 'never-match' }] }, { ask, at, modelVersion: 'v1' }); assert.equal(calls, 3)
  assert.equal(store.all("select * from goal_assignment where goal_id not in ('1','2') and goal_id is not null").length, 0); store.close()
})

test('a hundred non-chat roots achieve at least ninety-five percent assignment with valid IDs', async () => {
  const store = openStore(':memory:'), h = house({ goal_map: [{ goal: 1, source: 'command' }] })
  for (let n = 0; n < 100; n++) { const id = verbs.add(store, { title: `Ledger item ${n}`, now: at }); place(store, id, {}, 'command') }
  const report = await assignGoals(store, h, { at }); const assigned = store.all("select * from goal_assignment where goal_id is not null").length
  assert.ok(assigned >= 95); assert.equal(store.all("select * from goal_assignment where goal_id not in ('1','2')").length, 0); assert.equal(report.faults.length, 0); store.close()
})

test('a goal said while writing a piece down beats the keyword rules, and a guess stays a guess', async () => {
  const store = openStore(':memory:'), h = house({ goal_map: [{ goal: 1, keywords: 'sail' }] }), of = (id) => { const { goal, said_goal } = store.one('select goal, said_goal from work where id = ?', id); return [goal, said_goal] }
  const said = verbs.add(store, { title: 'Sail further next year', goal: 2, now: at }), left = verbs.add(store, { title: 'Sail on Sunday', goal: '', now: at })
  await assignGoals(store, h, { at }); assert.deepEqual(of(said), ['2', '2']); assert.deepEqual(of(left), ['1', null])
  const part = (id) => verbs.splitWork(store, { id, parts: ['Mend the big sail'], now: at }).children[0]
  assert.deepEqual(of(part(said)), ['2', '2']); assert.deepEqual(of(part(left)), ['1', null]); store.close()
})
