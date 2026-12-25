import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createApiServer, isSafeBindHost, remoteRpc } from '../src/api.mjs'
import { buildPacket, canHandOut } from '../src/contract.mjs'
import { brief } from '../src/dispatch.mjs'
import { fleetReport, formatFleet } from '../src/fleet.mjs'
import { board, renewRunningClaims } from '../src/gather.mjs'
import { hardJoin } from '../src/join.mjs'
import { answer, call } from '../src/mcp.mjs'
import { pathsOverlap } from '../src/paths.mjs'
import { verbs, verifyProof } from '../src/say.mjs'
import { readyQueue } from '../src/score.mjs'
import { leases } from '../src/sources.mjs'
import { openStore } from '../src/store.mjs'

const NOW = Date.parse('2026-12-25T11:00:00.000Z')
const ISO = new Date(NOW).toISOString()

test('V4 bug #1: crashed agent claim expires cleanly without hiding work in said_who for 7 days', () => {
  const store = openStore(':memory:')
  const house = { id: 'harbor', name: 'Harbor', sources: [] }
  const id = verbs.add(store, { title: 'Rebuild dock parser', now: NOW })
  verbs.claim(store, { id, who: 'crashed-bot', run: 'run-crash-1', ttlMs: 45 * 60_000, now: NOW })
  assert.equal(store.one('select said_who from work where id = ?', id).said_who, null, 'agent claim must not pollute human said_who')

  // While live, board shows moving and who = crashed-bot.
  const live = board(store, house, { now: NOW + 10 * 60_000 }).find((w) => w.id === id)
  assert.equal(live.state, 'moving')
  assert.equal(live.who, 'crashed-bot')

  // 46 minutes later, claim expired: work is immediately back to new & ready, NOT carried/hidden for 7 days!
  const after = board(store, house, { now: NOW + 46 * 60_000 }).find((w) => w.id === id)
  assert.equal(after.state, 'new')
  assert.equal(after.claim, null)
  assert.equal(after.canHandOut, true)
  assert.equal(readyQueue([after]).length, 1)

  // Human said_who is preserved when an agent releases a claim.
  store.run("update work set said_who = 'Mara' where id = ?", id)
  const c2 = verbs.claim(store, { id, who: 'helper-bot', run: 'run-2', now: NOW + 47 * 60_000 })
  verbs.release(store, { id, run: 'run-2', token: c2.token, now: NOW + 48 * 60_000 })
  assert.equal(store.one('select said_who from work where id = ?', id).said_who, 'Mara')
  store.close()
})

test('V4 bug #2: monotonic tokens across release, anonymous finish blocked, and read_work never leaks run or token', () => {
  const store = openStore(':memory:')
  const house = { id: 'harbor', name: 'Harbor', sources: [] }
  const id = verbs.add(store, { title: 'Fix berth queue', now: NOW })

  const c1 = verbs.claim(store, { id, who: 'bot-a', run: 'thread-secret-a', now: NOW })
  assert.equal(c1.token, 1)
  // read_work must NEVER leak another agent's run id or claim token!
  const readOut = call(store, house, 'read_work', { id }, 'agent', { now: NOW })
  assert.doesNotMatch(readOut, /thread-secret-a/)
  assert.doesNotMatch(readOut, /token 1/)

  // Anonymous finish_work (no run, no token) cannot close work held by a distinct session run!
  assert.throws(() => verbs.done(store, { id, proof: 'https://harbor.example/ok', by: 'agent', now: NOW + 1000 }), /pass run or token|held by/)

  // Release and reacquire: token MUST advance monotonically to 2 (never reset to 1!).
  verbs.release(store, { id, run: 'thread-secret-a', token: 1, now: NOW + 2000 })
  const c2 = verbs.claim(store, { id, who: 'bot-b', run: 'thread-secret-b', now: NOW + 3000 })
  assert.equal(c2.token, 2)
  assert.throws(() => verbs.heartbeat(store, { id, token: 1, run: 'thread-secret-a', now: NOW + 4000 }), /token mismatch/)
  assert.throws(() => verbs.done(store, { id, proof: 'https://harbor.example/ok', token: 1, run: 'thread-secret-a', now: NOW + 4000 }), /stale/)
  store.close()
})

test('V4 bug #3: proof verification rejects /etc/hosts, enforces proof_roots, checks commit reuse, and runs house checks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tos-v4-proof-'))
  try {
    const allowedDir = path.join(dir, 'receipts')
    const outsideFile = path.join(dir, 'outside.txt')
    fs.mkdirSync(allowedDir, { recursive: true })
    const insideFile = path.join(allowedDir, 'ok.json')
    fs.writeFileSync(insideFile, '{"ok":true}')
    fs.writeFileSync(outsideFile, 'stray')

    const store = openStore(':memory:')
    const house = {
      id: 'harbor',
      name: 'Harbor',
      folder: allowedDir,
      strict_proofs: true,
      proof_roots: [allowedDir],
      checks: {
        smoke: { cmd: [process.execPath, '-e', 'console.log("smoke-ok")'] },
        failcheck: { cmd: [process.execPath, '-e', 'process.exit(2)'] },
      },
    }

    assert.throws(() => verifyProof(store, '/etc/hosts', { house, now: NOW }), /system path/)
    assert.throws(() => verifyProof(store, '/bin/sh', { house, now: NOW }), /system path/)
    assert.equal(verifyProof(store, outsideFile, { house, now: NOW }).ok, 0)
    assert.equal(verifyProof(store, insideFile, { house, now: NOW }).ok, 1)
    assert.equal(verifyProof(store, 'https://harbor.example/unfetched', { house, now: NOW }).ok, 0)

    const okCheck = verifyProof(store, null, { house, checkId: 'smoke', now: NOW })
    assert.equal(okCheck.ok, 1)
    assert.equal(okCheck.exit_code, 0)
    assert.equal(okCheck.ran_by, 'task-os-check')
    assert.ok(okCheck.output_sha256)

    const badCheck = verifyProof(store, null, { house, checkId: 'failcheck', now: NOW })
    assert.equal(badCheck.ok, 0)
    assert.equal(badCheck.exit_code, 2)
    assert.throws(() => verifyProof(store, null, { house, checkId: 'rm -rf /', now: NOW }), /Unknown house check/)
    store.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('V4 zero-trust observe closes agent-held work on verified main commit and rejects unmerged branch commits', () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tos-v4-git-'))
  try {
    const git = (...args) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' }).trim()
    git('init', '-b', 'main')
    git('config', 'user.email', 'test@harbor.example')
    git('config', 'user.name', 'Harbor Test')
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'init\n')
    git('add', 'a.txt')
    git('commit', '-m', 'init')

    const store = openStore(':memory:')
    const house = { id: 'harbor', name: 'Harbor', folder: repoDir, repo_dirs: [repoDir], strict_proofs: true, sources: [] }
    const id1 = verbs.add(store, { title: 'Land dock parser', now: NOW })
    const id2 = verbs.add(store, { title: 'Unrelated second work', now: NOW })
    verbs.claim(store, { id: id1, who: 'builder-a', run: 'thread-a', now: NOW })

    // Unmerged side branch commit must be rejected by observe!
    git('checkout', '-b', 'feature/unmerged')
    fs.writeFileSync(path.join(repoDir, 'side.txt'), 'wip\n')
    git('add', 'side.txt')
    git('commit', '-m', `feat: wip Closes ${id1}`)
    const sideSha = git('rev-parse', 'HEAD')
    git('checkout', 'main')
    assert.throws(() => verbs.observe(store, house, { sha: sideSha, now: NOW }), /not verified on main/)

    // Real commit on main closes id1 even while held by builder-a!
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'landed\n')
    git('add', 'a.txt')
    git('commit', '-m', `fix: dock parser\n\nCloses ${id1}`)
    const mainSha = git('rev-parse', 'HEAD')

    const obs = verbs.observe(store, house, { sha: mainSha, repo: 'harbor/core', now: NOW })
    assert.deepEqual(obs.closed, [id1])
    assert.equal(store.one('select said_state from work where id = ?', id1).said_state, 'done')
    assert.equal(store.one('select count(*) n from claim where work = ?', id1).n, 0)
    const proof = store.one('select ok, sha, tree, ran_by from proof where work = ?', id1)
    assert.equal(proof.ok, 1)
    assert.equal(proof.sha, mainSha)
    assert.ok(proof.tree)
    assert.equal(proof.ran_by, 'git-observe')

    // Reusing mainSha on id2 (which mainSha does NOT cite) fails strict_proofs reuse guard!
    const reuse = verifyProof(store, mainSha, { house, workId: id2, now: NOW })
    assert.equal(reuse.ok, 0)
    assert.match(reuse.says, /already closed T-1/)
    store.close()
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true })
  }
})

test('V4 positive-only canHandOut blocks human walls, private, frozen walls, peer leases, open PRs, and >=2 failed tries while keeping founder brief intact', async () => {
  const store = openStore(':memory:')
  const house = {
    id: 'harbor',
    name: 'Harbor',
    sources: [{ id: 'github', kind: 'github', repos: ['harbor-org/core'] }],
    walls: [{ id: 'live-freeze', repo: 'harbor-org/core', paths: ['deploy/live/**'], reason: 'LIVE deploy frozen' }],
  }

  const wMoney = verbs.add(store, { title: 'Pay billing invoice for cloud tier', repo: 'harbor-org/core', priority: 'P0', now: NOW })
  const wPhys = verbs.add(store, { title: 'Plug in USB 3 cable on desk box', priority: 'P0', now: NOW })
  const wPub = verbs.add(store, { title: 'Publish app on OAuth consent screen', repo: 'harbor-org/core', priority: 'P0', now: NOW })
  const wNeeds = verbs.add(store, { title: 'Check harbor roster', priority: 'P1', now: NOW })
  store.run("update place set facts = '{\"needs_person\":true}' where work = ?", wNeeds)
  const wFrozen = verbs.add(store, { title: 'Update live deploy config', repo: 'harbor-org/core', paths: ['deploy/live/caddy.conf'], now: NOW })
  const wOpenPr = verbs.add(store, { title: 'Refactor berth lock', repo: 'harbor-org/core', now: NOW })
  store.run("insert into place (source, ref, work, title, state, seen_at, facts) values ('github', 'harbor-org/core!88', ?, 'Refactor berth lock', 'open', ?, '{\"repo\":\"harbor-org/core\"}')", wOpenPr, ISO)
  const wFailed = verbs.add(store, { title: 'Flaky native link', repo: 'harbor-org/core', now: NOW })
  const cA = verbs.claim(store, { id: wFailed, who: 'bot-1', run: 'r-1', now: NOW })
  verbs.checkpoint(store, { id: wFailed, status: 'stuck', failed: ['tried A'], token: cA.token, run: 'r-1', now: NOW + 1000 })
  const cB = verbs.claim(store, { id: wFailed, who: 'bot-2', run: 'r-2', now: NOW + 2000 })
  verbs.checkpoint(store, { id: wFailed, status: 'stuck', failed: ['tried B'], token: cB.token, run: 'r-2', now: NOW + 3000 })

  const wGood = verbs.add(store, { title: 'Add unit test for berth retry', repo: 'harbor-org/core', paths: ['src/retry.mjs'], priority: 'P1', quote: 'Please make sure retry handles 429 cleanly.', now: NOW })

  const items = board(store, house, { now: NOW + 4000 })
  const queue = readyQueue(items)
  assert.deepEqual(queue.map((x) => x.id), [wGood], 'only the agent-safe unblocked item may enter readyQueue')

  // Frozen wall and human walls also block direct agent claim!
  assert.throws(() => verbs.claim(store, { id: wFrozen, who: 'bot-x', run: 'r-x', house, now: NOW + 4000 }), /frozen wall live-freeze/)
  assert.throws(() => verbs.claim(store, { id: wMoney, who: 'bot-x', run: 'r-x', house, now: NOW + 4000 }), /requires a person \(human_money\)/)
  assert.throws(() => verbs.claim(store, { id: wPub, who: 'bot-x', run: 'r-x', house, now: NOW + 4000 }), /requires a person \(human_publish\)/)

  // Founder brief STILL surfaces human-wall P0 items so the founder sees them!
  const founderBrief = await brief(store, house, { dryRun: true, maxItems: 5, now: NOW + 4000 })
  assert.ok(founderBrief.items.some((i) => i.id === wMoney), 'human-wall P0 must stay visible in founder brief')
  assert.ok(founderBrief.items.some((i) => i.id === wPub), 'publish-wall P0 must stay visible in founder brief')

  // Checkout packet stays <=2,800 bytes and puts verbatim owner quote first!
  const goodItem = items.find((i) => i.id === wGood)
  const packet = buildPacket(store, house, goodItem, { now: NOW + 4000 })
  assert.ok(Buffer.byteLength(packet, 'utf8') <= 2800)
  assert.match(packet, /Owner asked.*429 cleanly/)
  store.close()
})

test('V4 pull loop: preflight, checkpoint hand-off with cross-vendor failed-try memory, split_work, and request_id idempotency', () => {
  const store = openStore(':memory:')
  const house = { id: 'harbor', name: 'Harbor', sources: [{ id: 'github', kind: 'github', repos: ['harbor-org/core'] }] }

  const parentId = verbs.add(store, { title: 'Ship harbor V4 sync', repo: 'harbor-org/core', paths: ['src/sync.mjs'], quote: 'Make sync never lose writes.', request_id: 'req-add-1', now: NOW })
  // Idempotent retry returns the same ID without creating a duplicate.
  assert.equal(verbs.add(store, { title: 'Ship harbor V4 sync', request_id: 'req-add-1', now: NOW }), parentId)
  assert.equal(store.one('select count(*) n from work').n, 1)

  // Agent A (vendor-a) claims, tries an approach that fails, checkpoints hand_off with failed[] + next!
  const cA = verbs.claim(store, { id: parentId, who: 'vendor-a-builder', run: 'run-a-1', house, now: NOW })
  verbs.checkpoint(store, {
    id: parentId,
    status: 'hand_off',
    note: 'Wal lock still hit busy under 20 writers',
    failed: ['default 5s busy_timeout without jittered retry'],
    next: 'wrap migration in BEGIN IMMEDIATE with jittered backoff',
    token: cA.token,
    run: 'run-a-1',
    now: NOW + 5000,
  })

  // Agent B (vendor-b) calls preflight -> sees prior failed try and next step BEFORE editing!
  const pf = call(store, house, 'preflight', { ask: 'Ship harbor V4 sync', repo: 'harbor-org/core', run: 'run-b-2' }, 'agent', { now: NOW + 6000 })
  assert.match(pf, /PREFLIGHT action=claim_existing/)
  assert.match(pf, /default 5s busy_timeout without jittered retry/)
  assert.match(pf, /wrap migration in BEGIN IMMEDIATE/)

  // Agent B calls take_work -> packet ALSO contains Agent A's failed try + owner quote!
  const taken = call(store, house, 'take_work', { id: parentId, who: 'vendor-b-builder', run: 'run-b-2' }, 'agent', { now: NOW + 7000 })
  assert.match(taken, /is yours/)
  assert.match(taken, /Make sync never lose writes/)
  assert.match(taken, /default 5s busy_timeout without jittered retry/)

  // split_work decomposes parent into 2 children and blocks parent until both finish!
  const splitRes = verbs.splitWork(store, { id: parentId, parts: [{ title: 'Add jitter backoff', paths: ['src/store.mjs'] }, { title: 'Add 30-writer test', paths: ['test/race.test.mjs'] }], house, by: 'vendor-b-builder', now: NOW + 8000 })
  assert.equal(splitRes.children.length, 2)
  assert.throws(() => verbs.claim(store, { id: parentId, who: 'other', run: 'r-other', house, now: NOW + 9000 }), /blocked by/)
  store.close()
})

test('V4 leases: strict org/repo filter, repo_aliases, 4-tier hardJoin (work_id, headRefName, pathsOverlap) and safe renewRunningClaims', async () => {
  assert.equal(pathsOverlap(['packages/task-os/**'], ['packages/task-os/src/say.mjs']), true)
  assert.equal(pathsOverlap(['packages/task-os/**'], ['packages/data-os/src/index.mjs']), false)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tos-v4-lease-'))
  try {
    const leaseFile = path.join(dir, 'leases.json')
    fs.writeFileSync(leaseFile, JSON.stringify({
      leases: [
        { id: 'ls-bad-org', owner: 'intruder', repo: 'other-org/core', paths: ['src/**'], goal: 'Wrong org must be rejected', created_at_iso: ISO, expires_at_iso: new Date(NOW + 3600_000).toISOString() },
        { id: 'ls-no-repo', owner: 'stray', repo: null, paths: ['*'], goal: 'Missing repo must be rejected', created_at_iso: ISO, expires_at_iso: new Date(NOW + 3600_000).toISOString() },
        { id: 'ls-alias-branch', owner: 'builder-branch', repo: 'legacy-core', branch: 'feat/v4-branch', paths: ['src/other.mjs'], goal: 'Alias repo + branch bind', created_at_iso: ISO, expires_at_iso: new Date(NOW + 3600_000).toISOString() },
        { id: 'ls-path', owner: 'builder-path', repo: 'harbor-org/core', branch: 'wip/unrelated', paths: ['src/path-target.mjs'], goal: 'Path overlap bind', created_at_iso: ISO, expires_at_iso: new Date(NOW + 3600_000).toISOString() },
        { id: 'ls-wid', owner: 'builder-wid', repo: 'harbor-org/core', branch: 'feat/t3', paths: ['docs/**'], goal: 'Direct T-3 link', work_id: 'T-3', created_at_iso: ISO, expires_at_iso: new Date(NOW + 3600_000).toISOString() },
      ],
    }))
    const house = {
      id: 'harbor',
      name: 'Harbor',
      folder: dir,
      repo_aliases: { 'legacy-core': 'harbor-org/core' },
      sources: [
        { id: 'github', kind: 'github', repos: ['harbor-org/core'] },
        { id: 'leases', kind: 'leases', file: leaseFile, repos: ['harbor-org/core'] },
      ],
    }
    const items = await leases(house.sources[1], { now: NOW, folder: dir, house })
    assert.equal(items.length, 3, 'wrong-org and missing-repo leases must be rejected')

    const store = openStore(':memory:')
    const id1 = verbs.add(store, { title: 'Branch work', repo: 'harbor-org/core', now: NOW })
    store.run("insert into place (source, ref, work, title, state, seen_at, facts) values ('github', 'harbor-org/core!77', ?, 'Branch PR', 'open', ?, ?)", id1, ISO, JSON.stringify({ repo: 'harbor-org/core', headRefName: 'feat/v4-branch' }))
    const id2 = verbs.add(store, { title: 'Path work', repo: 'harbor-org/core', paths: ['src/path-target.mjs'], now: NOW })
    const id3 = verbs.add(store, { title: 'Direct work id target', repo: 'harbor-org/core', now: NOW })
    for (const item of items) {
      store.run('insert into place (source, ref, work, title, url, state, moved_at, asked_at, seen_at, facts) values (?, ?, null, ?, ?, ?, ?, ?, ?, ?)',
        'leases', item.ref, item.title, item.url, item.state, item.moved_at, item.asked_at, ISO, JSON.stringify(item.facts))
    }
    const joined = hardJoin(store, house, ISO, () => false)
    assert.equal(joined.prBound, 3)
    assert.equal(store.one("select work from place where ref = 'leases:ls-alias-branch'").work, id1)
    assert.equal(store.one("select work from place where ref = 'leases:ls-path'").work, id2)
    assert.equal(store.one("select work from place where ref = 'leases:ls-wid'").work, id3)

    // renewRunningClaims must NEVER shorten a longer claim lease!
    const longClaim = verbs.claim(store, { id: id3, who: 'human-long', run: 'chat-long', ttlMs: 10 * 3600_000, now: NOW })
    store.run("insert into place (source, ref, state, title, seen_at) values ('chat', 'chat-long', 'running', 'chat', ?)", ISO)
    assert.equal(renewRunningClaims(store, NOW + 60_000), 0)
    assert.equal(store.one('select until from claim where work = ?', id3).until, longClaim.until)
    store.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('V4 fleet telemetry strictly separates handshakes and hooks from organic agent tool calls and counts T3 runs + open-PR leases', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tos-v4-fleet-'))
  try {
    const t3Path = path.join(dir, 't3.sqlite')
    const t3 = openStore(t3Path)
    t3.db.exec(`
      create table orchestration_v2_projection_runs (run_id text primary key, thread_id text not null, requested_at text not null);
      create table orchestration_v2_projection_context_handoffs (context_handoff_id text primary key, thread_id text not null, updated_at text not null);
    `)
    const recentIso = new Date().toISOString()
    t3.run("insert into orchestration_v2_projection_runs values ('r1', 'th-1', ?), ('r2', 'th-2', ?)", recentIso, recentIso)
    t3.run("insert into orchestration_v2_projection_context_handoffs values ('h1', 'th-1', ?)", recentIso)
    t3.close()

    const store = openStore(':memory:')
    const house = { id: 'harbor', name: 'Harbor', folder: dir, sources: [{ kind: 'orphans', db: t3Path }] }
    const id = verbs.add(store, { title: 'Telemetry check', now: NOW })
    store.run("insert into place (source, ref, work, title, state, seen_at, facts) values ('github', 'harbor-org/core!12', null, 'Open PR', 'open', ?, ?)", recentIso, JSON.stringify({ repo: 'harbor-org/core', headRefName: 'feat/open-pr' }))
    store.run("insert into place (source, ref, work, title, state, seen_at, facts) values ('leases', 'leases:ls-1', null, 'Open PR lease', 'running', ?, ?)", recentIso, JSON.stringify({ lease_id: 'ls-1', repo: 'harbor-org/core', branch: 'feat/open-pr', until: new Date(Date.now() + 3600_000).toISOString() }))

    // 3 handshakes/discovery + 1 ambient hook call + 2 real organic agent calls.
    answer(store, house, { id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-cli' } } })
    answer(store, house, { id: 2, method: 'tools/list', params: {} }, { client: 'agent-cli' })
    answer(store, house, { id: 3, method: 'ping', params: {} }, { client: 'agent-cli' })
    answer(store, house, { id: 4, method: 'tools/call', params: { name: 'compass', arguments: {} } }, { via: 'hook', client: 'lead-memory' })
    answer(store, house, { id: 5, method: 'tools/call', params: { name: 'preflight', arguments: { ask: 'Telemetry check', run: 'run-org-1' } } }, { client: 'agent-cli', run: 'run-org-1', caller: 'builder-1' })
    answer(store, house, { id: 6, method: 'tools/call', params: { name: 'take_work', arguments: { id, who: 'builder-1', run: 'run-org-1' } } }, { client: 'agent-cli', run: 'run-org-1', caller: 'builder-1' })

    const rep = fleetReport(store, house, { windowHours: 24, now: Date.now() + 1000 })
    assert.equal(rep.handshakes_excluded, 3)
    assert.equal(rep.ambient_hook_calls, 1)
    assert.equal(rep.organic.calls, 2)
    assert.equal(rep.organic.reads, 1)
    assert.equal(rep.organic.writes, 1)
    assert.equal(rep.organic.unique_runs, 1)
    assert.equal(rep.leases.matched_to_open_pr, 1)
    assert.equal(rep.leases.lease_only_unlinked, 0)
    assert.equal(rep.coverage.t3_threads_in_window, 2)
    assert.equal(rep.coverage.t3_runs_in_window, 2)
    assert.equal(rep.coverage.t3_handoffs_in_window, 1)
    assert.match(formatFleet(rep), /Organic agent calls: 2 \(1 reads, 1 writes/)
    assert.match(formatFleet(rep), /Excluded noise: 3 handshakes\/discovery · 1 ambient hook/)
    assert.match(formatFleet(rep), /1 on open PRs/)
    assert.match(formatFleet(rep), /T3 coverage: 1\/2 active thread\(s\)/)
    store.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('V4 zero-trust API enforces safe bind hosts, unmounts fenced houses, isolates per-house Bearer tokens, and proxies RPC', async (t) => {
  assert.equal(isSafeBindHost('127.0.0.1'), true)
  assert.equal(isSafeBindHost('100.64.0.0'), true)
  assert.equal(isSafeBindHost('0.0.0.0'), false)
  assert.equal(isSafeBindHost('8.8.8.8'), false)

  const sMain = openStore(':memory:')
  const sOther = openStore(':memory:')
  const sFenced = openStore(':memory:')
  const id = verbs.add(sMain, { title: 'Remote worker agent job', now: NOW })

  const hMain = { id: 'main', name: 'Main', sources: [] }
  const hOther = { id: 'other', name: 'Other', sources: [] }
  const hFenced = { id: 'fenced', name: 'Fenced', privacy: { fenced: true }, sources: [] }

  assert.throws(() => createApiServer([hMain], { host: '0.0.0.0', tokens: { main: 'tok-main' }, stores: [sMain] }), /Refusing to bind/)

  const { server, mounted, coordinator } = createApiServer([hMain, hOther, hFenced], {
    host: '127.0.0.1',
    tokens: { main: 'tok-main-secret', other: 'tok-other-secret', fenced: 'tok-fenced-secret' },
    coordinator: 'coord-test',
    stores: [sMain, sOther, sFenced],
  })
  assert.deepEqual(mounted, ['main', 'other'], 'fenced house must never be mounted')

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections(); sMain.close(); sOther.close(); sFenced.close() })
  const { port } = server.address()

  // Fenced house returns 404 even with a valid token!
  await assert.rejects(() => remoteRpc({ url: `http://127.0.0.1:${port}/house/fenced/rpc`, token: 'tok-fenced-secret', payload: { id: 1, method: 'ping' } }), /HTTP 404/)
  // Wrong house token returns 403!
  await assert.rejects(() => remoteRpc({ url: `http://127.0.0.1:${port}/house/main/rpc`, token: 'tok-other-secret', payload: { id: 1, method: 'ping' } }), /HTTP 403/)
  // Wrong coordinator returns 409!
  await assert.rejects(() => remoteRpc({ url: `http://127.0.0.1:${port}/house/main/rpc`, token: 'tok-main-secret', coordinator: 'wrong-coord', payload: { id: 1, method: 'ping' } }), /HTTP 409/)

  // Valid remote call executes take_work and logs `via = 'api'` into mcp_call!
  const res = await remoteRpc({
    url: `http://127.0.0.1:${port}/house/main/rpc`,
    token: 'tok-main-secret',
    coordinator,
    caller: 'remote-builder',
    run: 'remote-run-1',
    client: 'remote-client',
    payload: { id: 7, method: 'tools/call', params: { name: 'take_work', arguments: { id, who: 'remote-builder', run: 'remote-run-1' } } },
  })
  assert.match(res.result.content[0].text, /T-1 is yours/)
  const logged = sMain.one("select tool, via, client, run from mcp_call where tool = 'take_work'")
  assert.equal(logged.via, 'api')
  assert.equal(logged.client, 'remote-client')
  assert.equal(logged.run, 'remote-run-1')
})

test('V4 12-process concurrent cold-open & contested-claim stress test finishes with 0 lock errors and exactly 1 winner', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'tos-v4-stress-'))
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }))
  const file = path.join(folder, 'stress.sqlite')
  const seed = openStore(file)
  const target = verbs.add(seed, { title: 'Contested prize', now: ISO })
  seed.close()

  const storeUrl = JSON.stringify(new URL('../src/store.mjs', import.meta.url).pathname)
  const sayUrl = JSON.stringify(new URL('../src/say.mjs', import.meta.url).pathname)
  const script = `
    import { openStore } from ${storeUrl};
    import { verbs } from ${sayUrl};
    const s = openStore(process.argv[1]);
    const idx = process.argv[2];
    let won = 0;
    try { verbs.claim(s, { id: process.argv[3], who: 'w-' + idx, run: 'r-' + idx, now: ${NOW} }); won = 1 } catch (e) { if (!/already held/i.test(e.message)) throw e }
    for (let i = 0; i < 3; i++) verbs.add(s, { title: 'stress-' + idx + '-' + i, now: ${JSON.stringify(ISO)} });
    s.close();
    process.stdout.write(String(won));
  `
  const results = await Promise.all(Array.from({ length: 12 }, (_, idx) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', script, file, String(idx), target])
    let out = '', err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('exit', (code) => (code ? reject(new Error(`worker ${idx} exited ${code}: ${err}`)) : resolve(Number(out.trim()))))
  })))
  assert.equal(results.reduce((a, b) => a + b, 0), 1, 'exactly 1 worker may win the contested claim')
  const verify = openStore(file)
  assert.equal(verify.one('select count(*) n from work').n, 1 + 12 * 3, 'all 36 concurrent adds must succeed without collision or lock error')
  verify.close()
})

test('V4.1 checkable loop quarantine: path-globbed house.checks, only_checkable ready/next filter, and charging/cancelling human_money guard', () => {
  const store = openStore(':memory:')
  const house = {
    id: 'harbor',
    name: 'Harbor',
    sources: [{ id: 'github', kind: 'github', repos: ['harbor-org/core'] }],
    checks: {
      'alpha-test': { repo: 'harbor-org/core', for: ['packages/alpha/**'], cmd: ['node', '-e', 'process.exit(0)'] },
    },
  }
  const wCharging = verbs.add(store, { title: 'Old cloud box still charging us monthly, needs cancelling', repo: 'harbor-org/core', priority: 'P0', now: NOW })
  const wUnscoped = verbs.add(store, { title: 'Random chat scrap in core', repo: 'harbor-org/core', now: NOW })
  const wOtherPkg = verbs.add(store, { title: 'Beta package tidy', repo: 'harbor-org/core', paths: ['packages/beta/index.mjs'], now: NOW })
  const wCheckable = verbs.add(store, { title: 'Fix alpha retry loop', repo: 'harbor-org/core', paths: ['packages/alpha/retry.mjs'], checks: ['alpha-test'], about: 'alpha-test passes', now: NOW })
  const olderMs = NOW - 10 * 864e5
  const olderIso = new Date(olderMs).toISOString()
  const wInferredAlpha = verbs.add(store, { title: 'Inferred alpha work', now: olderMs })
  store.run("insert into place (source, ref, work, title, state, moved_at, asked_at, seen_at, facts) values ('github', 'harbor-org/core#99', ?, 'Inferred alpha work', 'open', ?, ?, ?, ?)", wInferredAlpha, olderIso, olderIso, ISO, JSON.stringify({ repo: 'harbor-org/core', paths: ['packages/alpha/foo.mjs'] }))

  // Charging/cancelling item must classify as human_money and block autonomous claims.
  assert.throws(() => verbs.claim(store, { id: wCharging, who: 'loop-1', run: 'r-1', house, now: NOW }), /requires a person \(human_money\)/)

  const items = board(store, house, { now: NOW })
  assert.equal(items.find((i) => i.id === wUnscoped).contract.grade, 'scoped', 'pathless work must NOT inherit for-globbed check')
  assert.equal(items.find((i) => i.id === wOtherPkg).contract.grade, 'scoped', 'non-matching package must NOT inherit alpha-test')
  assert.equal(items.find((i) => i.id === wCheckable).contract.grade, 'checkable')
  assert.equal(items.find((i) => i.id === wInferredAlpha).contract.grade, 'checkable')

  const checkableQueue = readyQueue(items, { onlyCheckable: true })
  assert.deepEqual(checkableQueue.map((i) => i.id).sort(), [wCheckable, wInferredAlpha].sort())

  // next_work with only_checkable=true only claims grade=checkable work!
  const claimed = call(store, house, 'next_work', { who: 'loop-bot', run: 'loop-1', only_checkable: true }, 'agent', { now: NOW })
  assert.match(claimed, new RegExp(`Claimed (${wCheckable}|${wInferredAlpha})`))
  store.close()
})
