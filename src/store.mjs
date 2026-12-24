// One SQLite file a house. `work` is a piece of work, `place` is somewhere it shows up. People's answers live in their own columns
// (`said_*`), so a gather can never write over them.
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const SCHEMA = `
create table if not exists work (
  id text primary key, title text not null, kind text not null default 'job', distance text not null default 'month',
  goal text, about text, quote text, left_over text, project text, who text,
  asked_at text, made_at text not null, moved_at text, ended_at text, ended_as text, proof text, joined text, yours text, checked_at text,
  said_state text, said_who text, said_by text, said_distance text, said_title text, said_goal text, said_at text, said_from text);
create table if not exists place (
  source text not null, ref text not null, work text, title text not null, url text, state text not null,
  moved_at text, asked_at text, seen_at text not null, facts text not null default '{}', primary key (source, ref));
create index if not exists place_work on place(work);
create table if not exists kept (what text not null, ref text not null, mark text not null, answer text not null, at text not null, primary key (what, ref));
create table if not exists guess (work text not null, at text not null, days real not null, by text not null, why text, primary key (work, at));
create table if not exists log (at text not null, work text, what text not null, by text not null, line text);
create table if not exists run (at text primary key, took_ms integer, report text not null);`

export const mark = (value) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, 16)

export function openStore(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file)
  // The waiting comes first: every line after it may meet another program that is writing.
  db.exec('pragma busy_timeout = 5000; pragma journal_mode = wal; pragma foreign_keys = on;' + SCHEMA)
  if (file !== ':memory:') fs.chmodSync(file, 0o600)
  // An older file gets the columns it lacks; nothing in it is ever rewritten.
  const there = new Set(db.prepare('pragma table_info(work)').all().map((column) => column.name))
  for (const name of ['ended_as', 'yours', 'checked_at']) if (!there.has(name)) db.exec(`alter table work add column ${name} text`)
  const all = (sql, ...args) => db.prepare(sql).all(...args), one = (sql, ...args) => db.prepare(sql).get(...args), run = (sql, ...args) => db.prepare(sql).run(...args)
  const inOne = (what) => { db.exec('begin immediate'); try { const out = what(); db.exec('commit'); return out } catch (error) { db.exec('rollback'); throw error } }
  return { db, all, one, run, inOne, close: () => db.close(),
    log: (at, work, what, by, line = null) => run('insert into log values (?,?,?,?,?)', at, work, what, by, line),
    /** An answer that cost something, kept until what it was asked about changes. */
    kept: (what, ref, now) => { const had = one('select mark, answer from kept where what = ? and ref = ?', what, ref); return had && had.mark === now ? JSON.parse(had.answer) : undefined },
    keep: (what, ref, now, answer, at) => run('insert or replace into kept values (?,?,?,?,?)', what, ref, now, JSON.stringify(answer), at),
    /** T-1, T-2 …: a name a person can say. */
    nextId: () => `T-${(one("select max(cast(substr(id, 3) as integer)) n from work").n ?? 0) + 1}` }
}
