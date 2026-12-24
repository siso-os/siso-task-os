import test from 'node:test'
import assert from 'node:assert/strict'
import { recordVelocity, velocityForecast, compressionDelta, guess, road, UNIT_WEIGHT, isoWeek } from '../src/guess.mjs'
import { openStore } from '../src/store.mjs'
import { verbs } from '../src/say.mjs'

const now = Date.parse('2026-12-24T12:00:00Z'), house = { name: 'Quay', goals: [{ title: 'Harbour goal', distance: 'year' }] }

test('recordVelocity aggregates deterministic job, goal and idea weights by ISO week', () => {
  const store = openStore(':memory:'), at = new Date(now).toISOString()
  for (const [kind, n] of [['job', 1], ['goal', 1], ['idea', 1]]) for (let i = 0; i < n; i++) { const id = verbs.add(store, { title: `${kind} ${i}`, goal: '1', now: at }); store.run("update work set kind=? where id=?", kind, id); store.run("update work set said_state='done', said_at=? where id=?", at, id) }
  const rows = recordVelocity(store, house, now); assert.equal(rows[0].closed_units, UNIT_WEIGHT.job + UNIT_WEIGHT.goal + UNIT_WEIGHT.idea); assert.equal(rows[0].week, isoWeek(now)); store.close()
})

test('velocityForecast uses median of up to eight weeks, a point-one floor and deterministic days', () => {
  const store = openStore(':memory:'); for (let i = 0; i < 9; i++) store.run('insert into velocity values (?,?,?,?)', '1', `2026-W${String(i + 1).padStart(2, '0')}`, i + 1, 'test')
  const got = velocityForecast(store, 1, [{ kind: 'job', state: 'new' }, { kind: 'idea', state: 'new' }]); assert.equal(got.weeksSampled, 8); assert.equal(got.closedPerWeek, 5.5); assert.equal(got.remainingUnits, 1.5); assert.equal(got.forecastDays, 2); assert.equal(velocityForecast(store, 2, [{ kind: 'job', state: 'new' }]).closedPerWeek, 0.1); store.close()
})

test('guess re-runs for new model, week elapsed or force and preserves history', async () => {
  const store = openStore(':memory:'), answers = async () => ({ days: 100, why: 'people', faster: 'boats' }); let calls = 0, ask = async () => { calls++; return answers() }
  assert.equal((await guess(store, house, { ask, by: 'v1', now })).length, 1); assert.equal(calls, 1)
  await guess(store, house, { ask, by: 'v1', now: now + 2 * 864e5 }); assert.equal(calls, 1)
  await guess(store, house, { ask, by: 'v2', now: now + 2 * 864e5 }); assert.equal(calls, 2)
  await guess(store, house, { ask, by: 'v2', now: now + 2 * 864e5 + 1, force: true }); assert.equal(calls, 3); assert.equal(store.all('select * from guess where work = ?', 'goal:1').length, 3); store.close()
})

test('compressionDelta reports both compression and expansion and road exposes history', () => {
  assert.equal(compressionDelta([{ days: 100 }, { days: 60 }]).text, 'was 100 days -> now 60 days, -40%'); assert.equal(compressionDelta([{ days: 100 }, { days: 125 }]).text, 'was 100 days -> now 125 days, +25%')
  const store = openStore(':memory:'); store.run('insert into guess values (?,?,?,?,?)', 'goal:1', '2026-12-20', 100, 'v1', '{"why":"x"}'); store.run('insert into guess values (?,?,?,?,?)', 'goal:1', '2026-12-24', 60, 'v1', '{"why":"y"}'); const got = road(store, house, []); assert.equal(got[0].compression.compressed, true); assert.equal(got[0].guesses.length, 2); store.close()
})
