// One SQLite file a house. `work` is a piece of work, `place` is somewhere it shows up. People's answers live in their own columns
// (`said_*`), so a gather can never write over them. V2 adds atomic claims, single-direction dependencies, hard links, verified proofs,
// universal goal assignments, weekly velocity rollups, and transactional Business OS sync outbox + rate budget.
// V4 adds guarded concurrent schema migration, execution contracts (`contract`), cross-vendor attempt memory (`attempt`),
// truthful RPC/tool adoption telemetry (`mcp_call`), idempotent op receipts (`op_receipt`), and monotonic per-work claim tokens.
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const SCHEMA_VERSION = 4
const BUSY_MS = 15_000, MOST_LATE_CALLS = 1000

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
  token integer not null, at integer not null, until integer not null,
  attempt integer, secret text, contract_hash text);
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
  attempt integer, check_id text, sha text, tree text, exit_code integer, output_sha256 text, contract_hash text, ran_by text,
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
  window_start text primary key, changes integer not null default 0, deeds integer not null default 0);
create table if not exists contract (
  work text primary key references work(id), parent text, repo text, base text,
  paths text not null default '[]', accept text, checks text not null default '[]',
  guards text not null default '[]', wall text not null default 'unsure',
  grade text not null default 'bare', hash text not null,
  source text not null default 'inferred', at text not null);
create table if not exists attempt (
  id integer primary key autoincrement, work text not null references work(id),
  who text not null, run text not null, via text not null default 'mcp',
  status text not null default 'active', note text, failed text not null default '[]',
  next_step text, needs text not null default '[]', token integer,
  started_at text not null, ended_at text);
create index if not exists attempt_work on attempt(work, started_at);
create table if not exists mcp_call (
  id integer primary key autoincrement, at text not null, method text not null,
  tool text, kind text not null, caller text, run text, client text,
  via text not null default 'mcp', ok integer not null default 1,
  err_code text, ms integer not null default 0, work text);
create index if not exists mcp_call_at on mcp_call(at);
create index if not exists mcp_call_kind on mcp_call(kind, at);
create table if not exists op_receipt (
  id text primary key, verb text not null, at text not null, result text not null);`

const MIGRATE_COLUMNS = {
  work: [
    ['ended_as', 'text'], ['yours', 'text'], ['checked_at', 'text'],
    ['priority', 'text'], ['due_at', 'text'], ['said_until', 'text'], ['said_seen', 'text'],
    ['triage_confidence', 'real'], ['triage_reason', 'text'], ['source_complete_at', 'text'], ['desk', 'text'],
  ],
  contract: [
    ['parent', 'text'],
  ],
  claim: [
    ['attempt', 'integer'], ['secret', 'text'], ['contract_hash', 'text'],
  ],
  proof: [
    ['attempt', 'integer'], ['check_id', 'text'], ['sha', 'text'], ['tree', 'text'],
    ['exit_code', 'integer'], ['output_sha256', 'text'], ['contract_hash', 'text'], ['ran_by', 'text'],
  ],
}

const sleepSync = (ms) => {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* fallback no-op */ }
}
const isBusyError = (error) => /database is locked|SQLITE_BUSY|database table is locked/i.test(String(error?.message ?? error ?? ''))

function withBusyRetry(fn, maxTries = 8) {
  for (let i = 0; i < maxTries; i++) {
    try { return fn() } catch (error) {
      if (!isBusyError(error) || i === maxTries - 1) throw error
      sleepSync(15 + Math.floor(Math.random() * 35) * (i + 1))
    }
  }
}

function ensureMigrated(db, file) {
  withBusyRetry(() => db.exec(`pragma busy_timeout = ${BUSY_MS}`))
  if (file !== ':memory:') {
    const mode = withBusyRetry(() => db.prepare('pragma journal_mode').get()?.journal_mode)
    if (String(mode ?? '').toLowerCase() !== 'wal') {
      withBusyRetry(() => db.exec('pragma journal_mode = wal;'))
    }
  }
  withBusyRetry(() => db.exec('pragma foreign_keys = on;'))
  const current = withBusyRetry(() => db.prepare('pragma user_version').get()?.user_version ?? 0)
  if (current < SCHEMA_VERSION) {
    withBusyRetry(() => {
      db.exec('begin immediate')
      try {
        const recheck = db.prepare('pragma user_version').get()?.user_version ?? 0
        if (recheck < SCHEMA_VERSION) {
          db.exec(SCHEMA)
          for (const [table, columns] of Object.entries(MIGRATE_COLUMNS)) {
            const existing = new Set(db.prepare(`pragma table_info(${table})`).all().map((c) => c.name))
            for (const [name, type] of columns) {
              if (!existing.has(name)) db.exec(`alter table ${table} add column ${name} ${type}`)
            }
          }
          db.exec(`pragma user_version = ${SCHEMA_VERSION}`)
        }
        db.exec('commit')
      } catch (error) {
        try { db.exec('rollback') } catch {}
        throw error
      }
    })
  }
  if (file !== ':memory:') {
    try {
      const stat = fs.statSync(file)
      if ((stat.mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600)
    } catch { /* another opener may have just created or rotated permissions */ }
  }
}

export const mark = (value) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, 16)

export function openStore(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file)
  ensureMigrated(db, file)
  const all = (sql, ...args) => db.prepare(sql).all(...args), one = (sql, ...args) => db.prepare(sql).get(...args), run = (sql, ...args) => db.prepare(sql).run(...args)
  let inTx = false
  const inOne = (what) => {
    if (inTx) return what()
    return withBusyRetry(() => {
      db.exec('begin immediate'); inTx = true
      try {
        const out = what()
        db.exec('commit'); inTx = false
        return out
      } catch (error) {
        inTx = false
        try { db.exec('rollback') } catch {}
        throw error
      }
    })
  }
  // What each call was, for the adoption report. Looking something up must not wait for whoever is writing, so a line that finds the file
  // locked is kept here and written with the next one, or half a second later.
  let late = [], lateTimer = null
  const writeCalls = (wait) => {
    clearTimeout(lateTimer); lateTimer = null
    const lot = late
    late = []
    try {
      if (!wait) db.exec('pragma busy_timeout = 0')
      db.exec('begin immediate')
      try {
        for (const values of lot) run('insert into mcp_call (at, method, tool, kind, caller, run, client, via, ok, err_code, ms, work) values (?,?,?,?,?,?,?,?,?,?,?,?)', ...values)
        db.exec('commit')
      } catch (error) { try { db.exec('rollback') } catch {} throw error }
    } catch (error) {
      if (wait || !isBusyError(error)) return // telemetry must never break the caller
      late = [...lot, ...late].slice(-MOST_LATE_CALLS)
      lateTimer = setTimeout(writeCalls, 500)
    } finally {
      if (!wait) try { db.exec(`pragma busy_timeout = ${BUSY_MS}`) } catch {}
    }
  }
  return { db, all, one, run, inOne, close: () => { if (late.length) writeCalls(true); db.close() },
    log: (at, work, what, by, line = null) => run('insert into log values (?,?,?,?,?)', at, work, what, by, line),
    recordCall: ({ at = new Date().toISOString(), method, tool = null, kind, caller = null, run: runId = null, client = null, via = 'mcp', ok = 1, errCode = null, ms = 0, work = null }) => {
      late.push([at, method, tool, kind, caller, runId, client, via, ok ? 1 : 0, errCode, Math.max(0, Math.round(ms)), work])
      writeCalls(false)
    },
    /** An answer that cost something, kept until what it was asked about changes. */
    kept: (what, ref, now) => { const had = one('select mark, answer from kept where what = ? and ref = ?', what, ref); return had && had.mark === now ? JSON.parse(had.answer) : undefined },
    keep: (what, ref, now, answer, at) => run('insert or replace into kept values (?,?,?,?,?)', what, ref, now, JSON.stringify(answer), at),
    /** T-1, T-2 …: a name a person can say. Always call inside `inOne` when inserting. */
    nextId: () => `T-${(one("select max(cast(substr(id, 3) as integer)) n from work").n ?? 0) + 1}`,
    /** Fast change counter across connections (`data_version`) and local writes (`total_changes`). */
    stamp: () => `${one('pragma data_version').data_version}:${one('select total_changes() n').n}`,
  }
}
