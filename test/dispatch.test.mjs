import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseOwnersTable, dispatch } from '../src/dispatch.mjs'
import { openStore } from '../src/store.mjs'
import { verbs } from '../src/say.mjs'

const now = Date.parse('2026-12-24T12:00:00Z')
const table = `| What | T3 thread |\n|---|---|\n| Harbour | 11111111-1111-1111-1111-111111111111 |\n`

test('owners table parses and shape changes throw loudly', () => { assert.deepEqual(parseOwnersTable(table), [{ area: 'Harbour', threadId: '11111111-1111-1111-1111-111111111111' }]); assert.throws(() => parseOwnersTable('| Area | Thread |'), /header changed/) })

test('dispatch dry-runs by default, sends matched urgent work once and stamps staging guard note', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-dispatch-')); t.after(() => fs.rmSync(folder, { recursive: true, force: true })); const owners = path.join(folder, 'OWNERS.md'); fs.writeFileSync(owners, table)
  const store = openStore(':memory:'), house = { id: 'harbour', name: 'Harbour', folder, dispatch: { owners_file: owners, unclaimed_hours: 0, guard_note: 'STAGING ONLY (production is frozen)' } }, id = verbs.add(store, { title: 'Harbour urgent task', priority: 'P0', now: now - 8 * 3600000 }); let sent = []
  const dry = await dispatch(store, house, { now, sendThread: async (...args) => sent.push(args) }); assert.equal(dry.dryRun, true); assert.equal(sent.length, 0); assert.equal(dry.actions.length, 1)
  const first = await dispatch(store, house, { now, dryRun: false, sendThread: async (...args) => sent.push(args) }); assert.equal(first.executed.length, 1); assert.match(sent[0][1], /STAGING ONLY.*production is frozen/)
  const second = await dispatch(store, house, { now, dryRun: false, sendThread: async (...args) => sent.push(args) }); assert.equal(second.executed.length, 0); assert.equal(sent.length, 1)
  const unmatched = verbs.add(store, { title: 'Other area urgent', priority: 'P1', now: now - 8 * 3600000 }); const digest = await dispatch(store, { ...house, id: 'quay', name: 'Quay' }, { now, dryRun: false, digest: true, sendSelfNote: async (body) => sent.push(['digest', body]) }); assert.equal(digest.digest.sent, true); const again = await dispatch(store, { ...house, id: 'quay', name: 'Quay' }, { now, dryRun: false, digest: true, sendSelfNote: async () => sent.push(['digest2']) }); assert.match(again.digest.why, /max 1\/day/); assert.ok(unmatched); store.close()
})
