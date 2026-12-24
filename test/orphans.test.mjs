import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { orphans } from '../src/sources.mjs'

const now = Date.parse('2026-12-24T12:00:00Z'), old = new Date(now - 3 * 3600000).toISOString(), fresh = new Date(now - 20 * 60000).toISOString()

test('orphans returns exactly stalled, dead and unread local children, excluding decoys and groups remote failures', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-orphans-')), file = path.join(folder, 'chats.sqlite'); t.after(() => fs.rmSync(folder, { recursive: true, force: true }))
  const db = new DatabaseSync(file); db.exec(`create table projection_projects(project_id text, title text); create table orchestration_v2_projection_threads(thread_id text primary key, project_id text, title text, updated_at text, created_at text, deleted_at text, payload_json text); create table orchestration_v2_projection_subagents(subagent_id text, thread_id text, child_thread_id text, status text, updated_at text, completed_at text, completion_delivery_state text, origin text, payload_json text); create table orchestration_v2_projection_runs(thread_id text, ordinal integer, status text, requested_at text, completed_at text)`); db.run?.()
  db.prepare('insert into projection_projects values (?,?)').run('p', 'Quay')
  const thread = (id, title, payload = '{}', updated = old) => db.prepare('insert into orchestration_v2_projection_threads values (?,?,?,?,?,null,?)').run(id, 'p', title, updated, updated, payload)
  thread('parent', 'Parent', '{}', old); thread('dead-parent', 'Dead Parent', '{}', old); thread('parent-running', 'Parent running', '{}', old); thread('missing-parent', 'Missing', '{}', old)
  const sub = (id, parent, status, updated, result = '', delivery = null, child = `${id}-child`) => db.prepare('insert into orchestration_v2_projection_subagents values (?,?,?,?,?,?,?,?,?)').run(id, parent, child, status, updated, status === 'completed' ? updated : null, delivery, 'app_owned', JSON.stringify({ title: id, result }))
  thread('stall-child', 'Stall child', '{}', old); sub('stalled', 'parent', 'running', old)
  thread('dead-child', 'Dead child', '{}', old); sub('dead', 'dead-parent', 'failed', old)
  thread('unread-child', 'Unread child', '{}', old); sub('unread', 'parent', 'completed', old, 'x'.repeat(1600))
  thread('healthy-child', 'Healthy child', '{}', fresh); sub('healthy', 'parent-running', 'running', fresh); thread('healthy-child-child', 'child', '{}', fresh)
  thread('provider-child', 'Provider', '{}', old); db.prepare('insert into orchestration_v2_projection_subagents values (?,?,?,?,?,?,?,?,?)').run('provider', 'parent', 'provider-child', 'running', old, null, null, 'provider_native', '{}')
  thread('short-child', 'Short', '{}', old); sub('short', 'parent', 'completed', old, 'short')
  thread('disposed-child', 'Disposed', '{}', old); sub('disposed', 'parent', 'failed', old, '', 'disposed')
  thread('recovered-child', 'Recovered', '{}', old); sub('recovered', 'parent', 'failed', old); sub('recovery', 'parent', 'completed', fresh, 'ok')
  thread('parent-still', 'Still parent', '{}', old); sub('still', 'parent-still', 'completed', old, 'x'.repeat(1600)); db.prepare('insert into orchestration_v2_projection_runs values (?,?,?,?,?)').run('parent-still', 1, 'running', old, null)
  thread('nested', 'Nested', JSON.stringify({ lineage: { relationshipToParent: 'subagent' } }), old); sub('nested-sub', 'nested', 'running', old)
  thread('fresh-child', 'Fresh', '{}', fresh); sub('fresh', 'parent', 'completed', fresh, 'x'.repeat(1600))
  for (const [id, parent] of [['remote-1', 'ghost-parent'], ['remote-2', 'ghost-parent'], ['remote-3', 'ghost-parent']]) { thread(id, `Remote ${id}`, JSON.stringify({ delegatedFrom: { environmentId: 'remote-env', threadId: parent } }), old); db.prepare('insert into orchestration_v2_projection_runs values (?,?,?,?,?)').run(id, 1, 'failed', old, null) }
  db.close()
  const got = await orphans({ id: 'orphans', db: file, days: 14, stall_hours: 2, unread_minutes: 30, min_result_len: 1500, remote_leads: false }, { now })
  assert.deepEqual(got.map((x) => x.facts.orphan_why).sort(), ['dead', 'stalled', 'unread']); assert.equal(got.length, 3)
  const remote = await orphans({ id: 'orphans', db: file, days: 14 }, { now }); const leads = remote.filter((x) => x.facts.orphan_why === 'remote-lead'); assert.equal(leads.length, 1); assert.equal(leads[0].make, false); assert.equal(leads[0].facts.remote_dead_count, 3)
})
