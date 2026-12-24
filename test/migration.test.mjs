import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore } from '../src/store.mjs'

const oldSchema = `create table work (id text primary key, title text not null, kind text not null default 'job', distance text not null default 'month', goal text, about text, quote text, left_over text, project text, who text, asked_at text, made_at text not null, moved_at text, ended_at text, proof text, joined text, said_state text, said_who text, said_by text, said_distance text, said_title text, said_goal text, said_at text, said_from text);
create table place (source text not null, ref text not null, work text, title text not null, url text, state text not null, moved_at text, asked_at text, seen_at text not null, facts text not null default '{}', primary key(source,ref));
create table kept (what text not null, ref text not null, mark text not null, answer text not null, at text not null, primary key(what,ref));
create table guess (work text not null, at text not null, days real not null, by text not null, why text, primary key(work,at));
create table log (at text not null, work text, what text not null, by text not null, line text);
create table run (at text primary key, took_ms integer, report text not null);`

test('opens an exact V1 database twice without changing original rows and installs all V2 tables', (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-migration-')), file = path.join(folder, 'v1.sqlite'); t.after(() => fs.rmSync(folder, { recursive: true, force: true }))
  const db = new DatabaseSync(file); db.exec(oldSchema)
  db.prepare('insert into work values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('T-1', 'Old Harbour Work', 'job', 'month', '1', 'about', 'quote', 'left', 'harbour', 'Mara', '2026-12-20', '2026-12-20', '2026-12-21', null, 'proof', null, 'new', 'Mara', 'Mara', 'month', 'title', '1', '2026-12-21', 'chat')
  db.prepare('insert into place values (?,?,?,?,?,?,?,?,?,?)').run('legacy', 'x', 'T-1', 'Old place', 'https://harbour.example', 'open', '2026-12-20', '2026-12-20', '2026-12-21', '{"old":true}')
  db.prepare('insert into kept values (?,?,?,?,?)').run('x', 'r', 'm', '{"yes":1}', '2026-12-21'); db.prepare('insert into guess values (?,?,?,?,?)').run('goal:1', '2026-12-21', 12.5, 'reader', 'why'); db.prepare('insert into log values (?,?,?,?,?)').run('2026-12-21', 'T-1', 'added', 'Mara', 'line'); db.prepare('insert into run values (?,?,?)').run('2026-12-21', 10, '{}'); db.close()
  const before = new DatabaseSync(file); const oldRows = { work: before.prepare('select * from work').all(), place: before.prepare('select * from place').all(), kept: before.prepare('select * from kept').all(), guess: before.prepare('select * from guess').all(), log: before.prepare('select * from log').all(), run: before.prepare('select * from run').all() }; before.close()
  const store = openStore(file); store.close(); const again = openStore(file)
  for (const [table, rows] of Object.entries(oldRows)) { const got = again.all(`select * from ${table}`).map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !['ended_as','yours','checked_at','priority','due_at','said_until','said_seen','triage_confidence','triage_reason','source_complete_at','desk'].includes(k)))); assert.deepEqual(JSON.parse(JSON.stringify(got)), JSON.parse(JSON.stringify(rows)), table) }
  const cols = new Set(again.all('pragma table_info(work)').map((r) => r.name)); for (const name of ['ended_as','yours','checked_at','priority','due_at','said_until','said_seen','triage_confidence','triage_reason','source_complete_at','desk']) assert.ok(cols.has(name))
  for (const table of ['claim','edge','link','proof','goal_assignment','velocity','sync_outbox','sync_budget']) assert.equal(again.one(`select count(*) n from sqlite_master where type = 'table' and name = ?`, table).n, 1)
  const stamp = again.stamp(); again.run("insert into work (id,title,made_at) values ('T-2','new','2026-12-24')"); assert.notEqual(again.stamp(), stamp)
  const external = new DatabaseSync(file); const secondStamp = again.stamp(); external.prepare("insert into work (id,title,made_at) values ('T-3','external','2026-12-24')").run(); assert.notEqual(again.stamp(), secondStamp); external.close(); again.close()
})
