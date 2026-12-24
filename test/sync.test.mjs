import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { enqueueOutbox, markOutboxSent, reserveBudget, rowOf } from '../src/app.mjs'
import { openStore } from '../src/store.mjs'
import { verbs } from '../src/say.mjs'
import { mark } from '../src/store.mjs'

test('outbox re-sends when a value flips P1 -> P0 -> P1 instead of skipping the return', () => {
  const store = openStore(':memory:'), t0 = Date.parse('2026-12-24T12:00:00Z')
  const a = enqueueOutbox(store, { entity: 'Work', entityId: 'T-1', payload: { Priority: 'P1' }, now: t0 })
  assert.equal(a.alreadySent, false); markOutboxSent(store, [a.id])
  const same = enqueueOutbox(store, { entity: 'Work', entityId: 'T-1', payload: { Priority: 'P1' }, now: t0 + 1000 })
  assert.equal(same.alreadySent, true)
  const b = enqueueOutbox(store, { entity: 'Work', entityId: 'T-1', payload: { Priority: 'P0' }, now: t0 + 2000 })
  assert.equal(b.alreadySent, false); markOutboxSent(store, [b.id])
  const back = enqueueOutbox(store, { entity: 'Work', entityId: 'T-1', payload: { Priority: 'P1' }, now: t0 + 3000 })
  assert.equal(back.alreadySent, false); store.close()
})

test('reserveBudget enforces round and rolling UTC-hour deed limits', () => {
  const store = openStore(':memory:'), budget = { changes: 0 }
  assert.equal(reserveBudget(store, { now: Date.parse('2026-12-24T12:00:00Z'), deeds: 2, maxDeedsPerHour: 2, roundUsed: budget }).ok, true)
  assert.equal(reserveBudget(store, { now: Date.parse('2026-12-24T12:30:00Z'), deeds: 1, maxDeedsPerHour: 2, roundUsed: budget }).ok, false)
  assert.equal(reserveBudget(store, { now: Date.parse('2026-12-24T13:00:00Z'), deeds: 1, maxDeedsPerHour: 2, roundUsed: budget }).ok, true)
  assert.equal(reserveBudget(store, { now: Date.now(), changes: 3, maxChangesPerRound: 2, roundUsed: budget }).why, 'round-change-limit'); store.close()
})

test('outbox desired hashes and once keys are deterministic and idempotent', () => {
  const store = openStore(':memory:'), p = { row: 'row/T-1', values: { Job: 'Harbour work' } }, a = mark(p), b = mark(p); assert.equal(a, b)
  store.run('insert into sync_outbox values (?,?,?,?,?,?,?,?,?)', 'Work:T-1:x', 'Work', 'T-1', a, JSON.stringify(p), 'sent', 1, '2026-12-24T12:00:00Z', 'v2')
  assert.equal(store.one('select status from sync_outbox where entity=? and entity_id=? and desired_hash=?', 'Work', 'T-1', a).status, 'sent'); store.close()
})

test('rowOf populates Priority, Score, Waits for, Held until and Due, masking private blockers', () => {
  const store = openStore(':memory:'), folder = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-sync-')), house = { id: 'quay', app: { page: 'https://quay.example' } }, blocker = { id: 'T-9', title: 'Private blocker' }, one = { id: 'T-1', title: 'Harbour work', state: 'new', distance: 'now', priority: 'P1', score: 12.34, blockedBy: [blocker], claim: { until: '2026-12-25T00:00:00.000Z' }, due: '2026-12-26T00:00:00.000Z', places: [] }
  fs.mkdirSync(folder, { recursive: true }); const row = rowOf(store, house, one, [], new Map(), [], { homeIds: new Set(['T-9']) }); assert.deepEqual({ Priority: row.Priority, Score: row.Score, waits: row['Waits for'], held: row['Held until'], due: row.Due }, { Priority: 'P1', Score: 12.3, waits: 'something kept at home', held: '2026-12-25', due: '2026-12-26' }); fs.rmSync(folder, { recursive: true, force: true }); store.close()
})

test('take-back conflicts are represented by an atomic claim refusal', () => {
  const store = openStore(':memory:'), id = verbs.add(store, { title: 'Claim conflict', now: Date.now() }); verbs.claim(store, { id, who: 'Mara', run: 'run-a', now: Date.now() }); assert.throws(() => verbs.claim(store, { id, who: 'Aldous', run: 'run-b', now: Date.now() }), /already held by Mara/); store.close()
})
