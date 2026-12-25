import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { appRound, rowOf } from '../src/app.mjs'
import { brief, buildDigest, selectBriefItems } from '../src/dispatch.mjs'
import { board, gather } from '../src/gather.mjs'
import { check as checkHouse, KINDS } from '../src/house.mjs'
import { answer, call } from '../src/mcp.mjs'
import { extractDueDate } from '../src/read.mjs'
import { verbs, verifyProof } from '../src/say.mjs'
import { compareUrgency, scoreBoard, scoreItem } from '../src/score.mjs'
import { claudeTasks, leases, orphans, SOURCES } from '../src/sources.mjs'
import { openStore } from '../src/store.mjs'

const NOW = Date.parse('2026-12-25T07:00:00Z')
const ago = (days) => new Date(NOW - days * 864e5).toISOString()

test('V3 trust-decay scoring ranks fresh P0 and near deadline far above 39-day Nov zombies and applies focus_goal', () => {
  const zombie = { id: 'T-483', title: 'Old laptop reboot', state: 'you', distance: 'now', priority: null, asked: ago(39) }
  const urgent = { id: 'T-511', title: 'OAuth breaks past 31 Dec', state: 'you', distance: 'now', priority: 'P0', asked: ago(0.2), due: '2026-12-31T23:59:59Z', goal: '2' }
  const freshP0 = { id: 'T-736', title: 'Cloud billing reopened', state: 'you', distance: 'now', priority: 'P0', asked: ago(0.1), goal: '1' }
  const nonFocus = { id: 'T-200', title: 'Other goal job', state: 'new', distance: 'month', priority: 'P2', asked: ago(1), goal: '3' }
  const focus = { id: 'T-201', title: 'Focus goal job', state: 'new', distance: 'month', priority: 'P2', asked: ago(1), goal: '1' }

  const scored = scoreBoard([zombie, urgent, freshP0, nonFocus, focus], { now: NOW, focusGoal: 1 })
  assert.ok(scored.get('T-511').score > scored.get('T-736').score, 'near deadline P0 outranks undated P0')
  assert.ok(scored.get('T-736').score > scored.get('T-483').score + 30, 'fresh P0 crushes 39-day zombie')
  assert.equal(scored.get('T-511').bucket, 'NOW')
  assert.equal(scored.get('T-483').bucket, 'REAP')
  assert.ok(scored.get('T-483').score < 0, '39-day unprioritized zombie decays negative')
  assert.ok(scored.get('T-201').score > scored.get('T-200').score, 'focus_goal lifts active constraint')
})

test('extractDueDate parses explicit deadline cues and ignores historical dates', () => {
  assert.equal(extractDueDate('Uploads keep working past 31 December.', NOW), '2026-12-31T23:59:59.000Z')
  assert.equal(extractDueDate('Ship before Jan 5 so team is unblocked', NOW), '2027-01-05T23:59:59.000Z')
  assert.equal(extractDueDate('Renew cert by 2027-02-14', NOW), '2027-02-14T23:59:59.000Z')
  assert.equal(extractDueDate('Asked on Nov 14 and merged Dec 24', NOW), null)
})

test('verbs.open genuinely reopens work whose place was closed and clears stale proof', () => {
  const store = openStore(':memory:')
  const id = verbs.add(store, { title: 'Disk free space above 25 GB', distance: 'now', now: ago(5) })
  store.run("update place set state = 'done', moved_at = ? where work = ?", ago(2), id)
  store.run("insert into proof (work, kind, ref, by, at, ok, checked_at, says) values (?,?,?,?,?,1,?,?)", id, 'url', 'https://harbour.example/old', 'agent', ago(2), ago(2), 'old')
  assert.equal(board(store, { id: 'quay' }, { now: NOW }).find((w) => w.id === id).state, 'done')

  verbs.open(store, { id, by: 'owner', now: NOW })
  const reopened = board(store, { id: 'quay' }, { now: NOW }).find((w) => w.id === id)
  assert.notEqual(reopened.state, 'done', 'reopened work must stay open even when old place is done')
  assert.equal(store.all('select * from proof where work = ?', id).length, 0, 'stale proof cleared on reopen')
  store.close()
})

test('stale model-opinion you items demote to triage past you_stale_days while P0 and due items stay in you', () => {
  const store = openStore(':memory:')
  const stale = verbs.add(store, { title: 'Old unconfirmed ask', distance: 'now', now: ago(25) })
  const urgent = verbs.add(store, { title: 'Real P0 deadline', distance: 'now', priority: 'P0', due: '2026-12-31', now: ago(25) })
  store.run("update work set checked_at = ?, yours = 'Click button', said_state = null, said_at = null, said_from = null where id in (?, ?)", ago(20), stale, urgent)
  store.run("update place set moved_at = ?, asked_at = ? where work in (?, ?)", ago(25), ago(25), stale, urgent)
  const items = board(store, { id: 'quay', you_stale_days: 14 }, { now: NOW })
  assert.equal(items.find((w) => w.id === stale).state, 'triage')
  assert.equal(items.find((w) => w.id === urgent).state, 'you')
  store.close()
})

test('brief sorts by urgency, caps at <=5, suppresses probe-verified items, and retries after delivery failure', async () => {
  const store = openStore(':memory:')
  for (let i = 1; i <= 7; i++) {
    const id = verbs.add(store, { title: `Old zombie ${i}`, distance: 'now', now: ago(20 + i) })
    store.run("update work set checked_at = ?, yours = ?, said_at = null, said_from = null where id = ?", ago(15), `Do zombie ${i}`, id)
    store.run("update place set moved_at = ?, asked_at = ? where work = ?", ago(20 + i), ago(20 + i), id)
  }
  const doneByProbe = verbs.add(store, { title: 'Public repo harbour-disk is open', distance: 'now', priority: 'P0', now: ago(1) })
  store.run("update work set checked_at = ?, yours = 'Make harbour-disk public' where id = ?", ago(0.5), doneByProbe)
  const realTop = verbs.add(store, { title: 'Fix billing past 31 December', distance: 'now', priority: 'P0', due: '2026-12-31', now: ago(0.2) })
  store.run("update work set checked_at = ?, yours = 'Reopen billing' where id = ?", ago(0.1), realTop)

  const house = {
    id: 'quay', name: 'Quay', folder: os.tmpdir(),
    probes: [{ id: 'disk-public', match: 'harbour-disk', cmd: ['echo', 'public'], ok_pattern: 'public' }],
  }
  const dry = await brief(store, house, { dryRun: true, maxItems: 5, now: NOW, runProbe: async () => ({ exit: 0, output: 'public' }) })
  assert.equal(dry.items.length, 5, 'brief strictly caps at 5 items')
  assert.equal(dry.items[0].id, realTop, 'newest P0 deadline ranks #1 ahead of older zombies')
  assert.ok(!dry.items.some((i) => i.id === doneByProbe), 'probe-verified item suppressed from brief')
  assert.equal(dry.suppressed.length, 1)

  // Delivery failure logs brief_failed and allows retry on the same day; success logs brief_sent and dedupes.
  await assert.rejects(() => brief(store, house, { dryRun: false, maxItems: 5, now: NOW, runProbe: async () => ({ exit: 0, output: 'public' }), sendSelfNote: async () => { throw new Error('network down') } }), /network down/)
  assert.ok(store.one("select 1 from log where what = 'brief_failed'"))
  const sent = await brief(store, house, { dryRun: false, maxItems: 5, now: NOW, runProbe: async () => ({ exit: 0, output: 'public' }), sendSelfNote: async () => {} })
  assert.equal(sent.sent, true)
  const again = await brief(store, house, { dryRun: false, maxItems: 5, now: NOW, runProbe: async () => ({ exit: 0, output: 'public' }), sendSelfNote: async () => { throw new Error('should not resend') } })
  assert.equal(again.sent, false)
  assert.match(again.why, /max 1\/day/)
  store.close()
})

test('verifyProof checks commit ancestry on main and strict_proofs rejects unverified links/PRs', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-git-'))
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim()
  git('init', '-b', 'main')
  fs.writeFileSync(path.join(repo, 'a.txt'), 'main')
  git('add', '.'); git('commit', '-m', 'main commit')
  const mainSha = git('rev-parse', 'HEAD')
  git('checkout', '-b', 'wip')
  fs.writeFileSync(path.join(repo, 'b.txt'), 'wip')
  git('add', '.'); git('commit', '-m', 'wip commit')
  const wipSha = git('rev-parse', 'HEAD')
  git('checkout', 'main')

  const store = openStore(':memory:'), house = { id: 'quay', repo_dirs: [repo], strict_proofs: true }
  const okMain = verifyProof(store, mainSha, { house, now: NOW })
  assert.equal(okMain.ok, 1)
  assert.match(okMain.says, /verified on main/)

  const badWip = verifyProof(store, wipSha, { house, now: NOW })
  assert.equal(badWip.ok, 0)
  assert.match(badWip.says, /not merged to main/)

  assert.equal(verifyProof(store, 'https://unlisted.example/claim', { house, now: NOW }).ok, 0)
  assert.equal(verifyProof(store, 'https://github.com/quay/harbour/pull/999', { house, now: NOW }).ok, 0)
  store.close()
})

test('orphans Query B filters out settled remote delegate threads', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-settled-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'chats.sqlite'), db = new DatabaseSync(file)
  db.exec(`create table projection_projects(project_id text, title text); create table orchestration_v2_projection_threads(thread_id text primary key, project_id text, title text, updated_at text, created_at text, deleted_at text, payload_json text); create table orchestration_v2_projection_subagents(subagent_id text, thread_id text, child_thread_id text, status text, updated_at text, completed_at text, completion_delivery_state text, origin text, payload_json text); create table orchestration_v2_projection_runs(thread_id text, ordinal integer, status text, requested_at text, completed_at text)`)
  db.prepare('insert into projection_projects values (?,?)').run('p', 'Quay')
  const old = ago(1)
  // Settled remote failure should be excluded; unsettled remote failure should remain.
  db.prepare('insert into orchestration_v2_projection_threads values (?,?,?,?,?,null,?)').run('r-settled', 'p', 'Settled job', old, old, JSON.stringify({ settledAt: old, delegatedFrom: { environmentId: 'env-1', threadId: 'ghost-1' } }))
  db.prepare('insert into orchestration_v2_projection_runs values (?,?,?,?,?)').run('r-settled', 1, 'failed', old, null)
  db.prepare('insert into orchestration_v2_projection_threads values (?,?,?,?,?,null,?)').run('r-open', 'p', 'Open job', old, old, JSON.stringify({ delegatedFrom: { environmentId: 'env-1', threadId: 'ghost-2' } }))
  db.prepare('insert into orchestration_v2_projection_runs values (?,?,?,?,?)').run('r-open', 1, 'failed', old, null)
  db.close()

  const got = await orphans({ id: 'orphans', db: file, days: 14 }, { now: NOW })
  assert.equal(got.length, 1)
  assert.equal(got[0].facts.chat_ref, 'ghost-2')
})

test('leases and claude-tasks derive zero-click moving claims without manual take_work', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-leases-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const leaseFile = path.join(dir, 'leases.json')
  fs.writeFileSync(leaseFile, JSON.stringify({ leases: [{ id: 'ls-1', owner: 'builder-a', repo: 'harbour', goal: 'Rebuild pier lighting controller', paths: ['src/lights.mjs'], created_at_iso: ago(0.1), expires_at_iso: new Date(NOW + 3600_000).toISOString() }] }))
  const tasksDir = path.join(dir, 'claude-tasks')
  fs.mkdirSync(tasksDir)
  fs.writeFileSync(path.join(tasksDir, '1.json'), JSON.stringify({ id: '1', subject: 'Inspect pier cables', status: 'in_progress', owner: 'claude-worker' }))

  const leaseRows = await leases({ id: 'leases', file: leaseFile, repos: ['harbour'] }, { now: NOW, folder: dir })
  assert.equal(leaseRows.length, 1)
  assert.equal(leaseRows[0].facts.lease_id, 'ls-1')

  const ctRows = await claudeTasks({ id: 'ct', folder: tasksDir, days: 7 }, { now: NOW })
  assert.equal(ctRows.length, 1)
  assert.equal(ctRows[0].state, 'running')

  const store = openStore(':memory:')
  const house = { id: 'quay', name: 'Quay', folder: dir, reader: false, sources: [{ id: 'leases', kind: 'leases', file: leaseFile, repos: ['harbour'] }] }
  const id = verbs.add(store, { title: 'Rebuild pier lighting controller', distance: 'now', now: ago(2) })
  await gather(store, house, { now: NOW })
  const item = board(store, house, { now: NOW }).find((w) => w.id === id)
  assert.equal(item.state, 'moving')
  assert.equal(item.claim?.derived, true)
  assert.equal(item.claim?.who, 'builder-a')
  store.close()
})

test('MCP initialize includes house id and brief tool returns capped sorted output', () => {
  const store = openStore(':memory:'), house = { id: 'harbour-a', name: 'Harbour A' }
  const init = answer(store, house, { id: 1, method: 'initialize', params: {} })
  assert.equal(init.result.serverInfo.name, 'task-os-harbour-a')
  assert.match(init.result.instructions, /\[House: Harbour A \(harbour-a\)\]/)
  verbs.add(store, { title: 'Check anchor past 31 December', priority: 'P0', due: '2026-12-31', now: ago(0.1) })
  const out = call(store, house, 'brief', { max: 3 }, 'agent', { now: NOW })
  assert.match(out, /Task OS · Harbour A/)
  assert.match(out, /T-1/)
  store.close()
})

test('Business OS sync skips rows when only volatile Score drifted (0 Score-churn DO writes)', async () => {
  const store = openStore(':memory:')
  const house = { id: 'quay', name: 'Quay', folder: os.tmpdir(), reader: false, thinker: false, app: { link: ['echo'], all: true } }
  const id = verbs.add(store, { title: 'Stable job', distance: 'now', now: ago(1) })
  const key = { address: 'http://quay.local', agent: 'ag-1', name: 'Task OS', key: 'k' }
  fs.writeFileSync(path.join(house.folder, 'app-key.json'), JSON.stringify(key))
  // Seed parts and memo as if row was already sent with an older Score (only Score differs now).
  const seededParts = [{ name: 'Harbour', icon: 'Anchor', line: 'All harbour jobs', screen: [{ show: 'work', of: 'open', as: 'grid' }] }, { name: 'Docks', icon: 'Ship', line: 'All dock jobs', screen: [{ show: 'work', of: 'open', as: 'grid' }] }]
  store.keep('parts', 'house', 'k', seededParts, ago(1))
  const one = board(store, house, { now: NOW }).find((w) => w.id === id)
  const sentRow = { ...rowOf(store, house, one, seededParts, new Map(), [], { stripQuote: false }), Part: 'Harbour', Score: 999.9 }
  store.keep('app', 'laid', 'ag-1', { is: 'x' }, ago(1))
  store.keep('app', id, 'ag-1', { row: 'row-1', sent: sentRow }, ago(1))
  let putCalls = 0
  const get = async (url, opts) => {
    if (!url.endsWith('/mcp')) return { status: 200, ok: true, headers: new Headers({ 'set-cookie': 'c=1' }), json: async () => ({ who: 'owner', held: { screen: [] } }) }
    const body = JSON.parse(opts.body)
    const name = body.params?.name
    if (name === 'look') return { status: 200, ok: true, json: async () => ({ result: { content: [{ text: 'Work: 1 row. (table/w1)\nGoals: 0 rows. (table/g1)' }] } }) }
    if (name === 'rows') return { status: 200, ok: true, json: async () => ({ result: { content: [{ text: `row/row-1 | ${id} | ${sentRow.State} | ${sentRow['How far']} | ` }] } }) }
    if (name === 'put_rows') { putCalls++; return { status: 200, ok: true, json: async () => ({ result: { content: [{ text: 'Changed row/row-1' }] } }) } }
    if (name === 'screen') return { status: 200, ok: true, json: async () => ({ result: { content: [{ text: 'screen/s1' }] } }) }
    if (name === 'open') return { status: 200, ok: true, json: async () => ({ result: { content: [{ text: '# s\nNow on it:' }] } }) }
    return { status: 200, ok: true, json: async () => ({ result: { content: [{ text: 'ok' }] } }) }
  }
  const rep = await appRound(store, house, { now: NOW, get, ask: async () => ({ pieces: [{ id, is: 1 }] }), think: async () => ({ parts: [] }), run: async () => ({ stdout: 'http://quay.local/#/door/tok' }) })
  assert.equal(rep.sent, 0, 'pure Score drift must send zero rows to Business OS')
  assert.equal(putCalls, 0)
  fs.rmSync(path.join(house.folder, 'app-key.json'), { force: true })
  store.close()
})

test('every source kind in SOURCES is allowed by house.mjs KINDS and passes check()', () => {
  for (const kind of Object.keys(SOURCES)) assert.ok(KINDS.includes(kind), `missing ${kind} in house.mjs KINDS`)
  const wrong = checkHouse({ id: 'quay', name: 'Quay', sources: [{ id: 'l', kind: 'leases' }, { id: 'c', kind: 'claude-tasks' }] })
  assert.deepEqual(wrong, [])
})
