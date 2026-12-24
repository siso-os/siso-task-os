// One SQLite file a house. `work` is a piece of work, `place` is somewhere it shows up. People's answers live in their own columns
// (`said_*`), so a gather can never write over them. V2 adds atomic claims, single-direction dependencies, hard links, verified proofs,
// universal goal assignments, weekly velocity rollups, and transactional Business OS sync outbox + rate budget.
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const SCHEMA = `
create table if not exists work (
  id text primary key, title text not null, kind text not null default 'job', distance text not null default 'month',
  goal text, about text, quote text, left_over text, project text, who text,
  asked_at text, made_at text not null, moved_at text, ended_at text, ended_as text, proof text, joined text, yours text, checked_at text,
  said_state text, said_who text, said_by text, said_distance text, said_title text, said_goal text, said_at text, said_from text,
  priority text, due_at text, said_until text, said_seen text, triage_confidence real, triage_reason text, source_complete_at text, desk text);
create table if not exists place (
  source text not null, ref text not null, work text, title text not null, url text, state text not null,
  moved_at text, asked_at text, seen_at text not null, facts text not null default '{}', primary key (source, ref));
create index if not exists place_work on place(work);
create table if not exists kept (what text not null, ref text not null, mark text not null, answer text not null, at text not null, primary key (what, ref));
create table if not exists guess (work text not null, at text not null, days real not null, by text not null, why text, primary key (work, at));
create table if not exists log (at text not null, work text, what text not null, by text not null, line text);
create table if not exists run (at text primary key, took_ms integer, report text not null);
create table if not exists claim (
  work text primary key references work(id), who text not null, run text not null,
  token integer not null, at integer not null, until integer not null);
create index if not exists claim_until on claim(until);
create table if not exists edge (
  work text not null references work(id), needs text not null references work(id),
  why text, source text not null default 'person', at text not null,
  primary key (work, needs), check (work <> needs)) without rowid;
create index if not exists edge_needs on edge(needs);
create table if not exists link (
  work text not null references work(id), scheme text not null, ref text not null,
  how text not null, confidence real not null default 1.0, at text not null,
  primary key (work, scheme, ref)) without rowid;
create index if not exists link_ref on link(scheme, ref);
create table if not exists proof (
  work text not null references work(id), kind text not null, ref text not null,
  by text not null, at text not null, ok integer, checked_at text, says text,
  primary key (work, ref));
create table if not exists goal_assignment (
  work text primary key references work(id), goal_id text, method text not null,
  confidence real not null, evidence text, model_version text,
  locked integer not null default 0, at text not null);
create table if not exists velocity (
  goal_id text not null, week text not null, closed_units real not null,
  source text not null default 'gather', primary key (goal_id, week));
create table if not exists sync_outbox (
  id text primary key, entity text not null, entity_id text not null,
  desired_hash text not null, payload text not null, status text not null default 'queued',
  attempts integer not null default 0, next_at text not null, app_version text,
  unique (entity, entity_id, desired_hash));
create table if not exists sync_budget (
  window_start text primary key, changes integer not null default 0, deeds integer not null default 0);`

const WORK_COLUMNS = [
  ['ended_as', 'text'], ['yours', 'text'], ['checked_at', 'text'],
  ['priority', 'text'], ['due_at', 'text'], ['said_until', 'text'], ['said_seen', 'text'],
  ['triage_confidence', 'real'], ['triage_reason', 'text'], ['source_complete_at', 'text'], ['desk', 'text'],
]

export const mark = (value) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, 16)

export function openStore(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file)
  // The waiting comes first: every line after it may meet another program that is writing.
  db.exec('pragma busy_timeout = 5000; pragma journal_mode = wal; pragma foreign_keys = on;' + SCHEMA)
  if (file !== ':memory:') fs.chmodSync(file, 0o600)
  // An older file gets the columns it lacks; nothing in it is ever rewritten.
  const there = new Set(db.prepare('pragma table_info(work)').all().map((column) => column.name))
  for (const [name, type] of WORK_COLUMNS) if (!there.has(name)) db.exec(`alter table work add column ${name} ${type}`)
  const all = (sql, ...args) => db.prepare(sql).all(...args), one = (sql, ...args) => db.prepare(sql).get(...args), run = (sql, ...args) => db.prepare(sql).run(...args)
  let inTx = false
  const inOne = (what) => {
    if (inTx) return what()
    db.exec('begin immediate'); inTx = true
    try { const out = what(); db.exec('commit'); inTx = false; return out } catch (error) { inTx = false; try { db.exec('rollback') } catch {} throw error }
  }
  return { db, all, one, run, inOne, close: () => db.close(),
    log: (at, work, what, by, line = null) => run('insert into log values (?,?,?,?,?)', at, work, what, by, line),
    /** An answer that cost something, kept until what it was asked about changes. */
    kept: (what, ref, now) => { const had = one('select mark, answer from kept where what = ? and ref = ?', what, ref); return had && had.mark === now ? JSON.parse(had.answer) : undefined },
    keep: (what, ref, now, answer, at) => run('insert or replace into kept values (?,?,?,?,?)', what, ref, now, JSON.stringify(answer), at),
    /** T-1, T-2 …: a name a person can say. Always call inside `inOne` when inserting. */
    nextId: () => `T-${(one("select max(cast(substr(id, 3) as integer)) n from work").n ?? 0) + 1}`,
    /** Fast change counter across connections (`data_version`) and local writes (`total_changes`). */
    stamp: () => `${one('pragma data_version').data_version}:${one('select total_changes() n').n}`,
  }
}
