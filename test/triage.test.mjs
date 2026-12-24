import test from 'node:test'
import assert from 'node:assert/strict'
import { intentConfidence, readChat } from '../src/read.mjs'
import { standing, LOSS_AFTER } from '../src/state.mjs'
import { openStore } from '../src/store.mjs'
import { verbs } from '../src/say.mjs'

const now = Date.parse('2026-12-24T12:00:00Z'), day = 864e5, EXPECTED_LOSS = { now: 3, month: 14, year: 60, ten: 180, hundred: 365 }
const ago = (n) => new Date(now - n * day).toISOString()
const base = (more = {}) => ({ distance: 'now', made_at: ago(0), asked_at: ago(0), ...more })
const place = (days = 0) => ({ state: 'left', moved_at: ago(days), facts: {} })

test('information and question intents are discarded, ideas remain triage candidates', () => {
  const typed = 'maybe build a harbour booking board one day'
  assert.equal(intentConfidence({ intent: 'information', quote: typed, title: 'status' }, typed).keep, false)
  assert.equal(intentConfidence({ intent: 'question', quote: typed, title: 'question' }, typed).keep, false)
  const idea = intentConfidence({ intent: 'idea', kind: 'idea', quote: 'maybe build a harbour booking board one day', title: 'Booking board idea' }, typed)
  assert.equal(idea.keep, true)
  assert.match(idea.reason, /idea/i)
  assert.equal(standing(base({ kind: 'idea', asked_at: ago(40) }), [place(40)], { now, lossAfter: {} }).state, 'triage')
})

test('confidence bands keep low-confidence asks in triage and age strong actions by distance', () => {
  const typed = 'please sort the harbour list by price this week'
  const low = intentConfidence({ quote: 'harbour list by price', title: 'list' }, 'harbour list by price')
  assert.ok(low.confidence >= 0.5 && low.confidence < 0.8)
  assert.equal(standing(base({ triage_confidence: low.confidence, triage_reason: low.reason, asked_at: ago(30) }), [place(30)], { now, lossAfter: {} }).state, 'triage')
  for (const [distance, days] of Object.entries(EXPECTED_LOSS)) {
    const work = base({ distance, asked_at: ago(days), made_at: ago(days) })
    assert.equal(standing(work, [place(days)], { now, lossAfter: {} }).state, 'lost', distance)
    assert.equal(standing({ ...work, asked_at: ago(days - 0.01), made_at: ago(days - 0.01) }, [place(days - 0.01)], { now, lossAfter: {} }).state, 'new', distance)
  }
})

test('a failed source freezes loss aging', () => {
  const work = base({ asked_at: ago(100), made_at: ago(100) })
  assert.equal(standing(work, [place(100)], { now, lossAfter: {}, completeSources: false }).state, 'triage')
  assert.match(standing(work, [place(100)], { now, lossAfter: {}, completeSources: false }).why, /source/i)
})

test('readChat filters information and keeps deterministic intent confidence without an LLM call', async () => {
  const store = openStore(':memory:')
  const chat = { ref: 'chat-1', title: 'Harbour asks', turns: () => [{ at: '2026-12-24 10:00Z', said: 'please sort the harbour list by price this week', answer: 'not yet' }] }
  let calls = 0
  const got = await readChat(store, { people: ['Mara'], goals: [] }, async () => { calls++; return { about: 'work', left: [
    { title: 'A status update', quote: 'please sort the harbour list by price this week', intent: 'information' },
    { title: 'A real action', quote: 'please sort the harbour list by price this week', intent: 'action', left: 'sorting' },
  ] } }, chat, now)
  assert.equal(calls, 1); assert.equal(got.left.length, 1); assert.equal(got.left[0].triage_confidence, 1)
  const cached = await readChat(store, { people: ['Mara'], goals: [] }, async () => { throw new Error('cache miss') }, chat, now + 1)
  assert.equal(cached.fresh, false)
  store.close()
})

test('later wakes after said_until and triage verbs cover each action', () => {
  const store = openStore(':memory:'), at = now
  const id = verbs.add(store, { title: 'Sort harbour list', now: at })
  verbs.later(store, { id, until: new Date(at + day).toISOString(), by: 'Mara', now: at })
  assert.equal(standing(store.one('select * from work where id = ?', id), [place(0)], { now: at + 12 * 3600000, lossAfter: {} }).state, 'later')
  assert.notEqual(standing(store.one('select * from work where id = ?', id), [place(0)], { now: at + day, lossAfter: {} }).state, 'later')
  verbs.triage(store, { id, action: 'accept', by: 'Mara', now: at })
  verbs.triage(store, { id, action: 'distance', distance: 'year', by: 'Mara', now: at })
  assert.equal(store.one('select said_distance from work where id = ?', id).said_distance, 'year')
  verbs.triage(store, { id, action: 'drop', why: 'no longer needed', by: 'Mara', now: at })
  assert.equal(store.one('select said_state from work where id = ?', id).said_state, 'dropped')
  const id2 = verbs.add(store, { title: 'Merge harbour list', now: at }), id3 = verbs.add(store, { title: 'Target harbour list', now: at })
  verbs.triage(store, { id: id2, action: 'merge', into: id3, by: 'Mara', now: at }); assert.equal(store.one('select joined from work where id = ?', id2).joined, id3)
  const id4 = verbs.add(store, { title: 'Finish harbour list', now: at }); verbs.triage(store, { id: id4, action: 'done', proof: 'https://harbour.example/done', by: 'Mara', person: false, now: at }); assert.equal(store.one('select said_state from work where id = ?', id4).said_state, 'done')
  store.close()
})
