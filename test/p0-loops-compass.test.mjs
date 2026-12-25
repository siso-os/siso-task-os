import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { formatCompass, fullCompass, staticCompass } from '../src/compass.mjs'
import { brief, briefAll, dispatch } from '../src/dispatch.mjs'
import { board, gather } from '../src/gather.mjs'
import { assignGoals } from '../src/goals.mjs'
import { hardJoin } from '../src/join.mjs'
import { answer, call } from '../src/mcp.mjs'
import { runProjections } from '../src/project.mjs'
import { verbs, verifyProof } from '../src/say.mjs'
import { leases } from '../src/sources.mjs'
import { openStore } from '../src/store.mjs'

const NOW = Date.parse('2026-12-25T10:00:00.000Z')
const ISO = new Date(NOW).toISOString()

test('leases normalizes bare PR numbers, owner/repo filters, goal PRs, binds in hardJoin and ignores frozen leases', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tos-leases-'))
  try {
    const leaseFile = path.join(dir, 'leases.json')
    fs.writeFileSync(leaseFile, JSON.stringify({
      leases: [
        { id: 'ls-1', owner: 'builder-a', repo: 'dock-core', pr: '359', goal: 'Fix harbor gate retry', branch: 'fix/gate', created_at_iso: ISO, expires_at_iso: new Date(NOW + 3600_000).toISOString() },
        { id: 'ls-2', owner: 'builder-b', repo: 'harbor-org/dock-core', pr: null, goal: 'Wire berth sensors (PR 412)', branch: 'feat/berth', created_at_iso: ISO, expires_at_iso: new Date(NOW + 3600_000).toISOString() },
        { id: 'ls-freeze', owner: 'ingestion-freeze', repo: 'harbor-org/dock-core', pr: null, goal: 'FROZEN: do not run bulk sync', branch: null, created_at_iso: ISO, expires_at_iso: new Date(NOW + 86400_000).toISOString() },
      ],
    }))
    const house = {
      id: 'harbor',
      name: 'Harbor',
      folder: dir,
      sources: [
        { id: 'github', kind: 'github', repos: ['harbor-org/dock-core'] },
        { id: 'leases', kind: 'leases', file: leaseFile, repos: ['dock-core'] },
      ],
    }
    const items = await leases(house.sources[1], { now: NOW, folder: dir, house })
    assert.equal(items.length, 3)
    assert.equal(items[0].url, 'https://github.com/harbor-org/dock-core/pull/359')
    assert.equal(items[0].facts.pr_ref, 'harbor-org/dock-core!359')
    assert.equal(items[0].facts.repo, 'harbor-org/dock-core')
    assert.equal(items[0].facts.frozen, false)
    assert.equal(items[1].url, 'https://github.com/harbor-org/dock-core/pull/412')
    assert.equal(items[1].facts.pr_ref, 'harbor-org/dock-core!412')
    assert.equal(items[2].facts.frozen, true)

    const store = openStore(':memory:')
    const id1 = verbs.add(store, { title: 'Fix harbor gate retry', now: NOW })
    store.run("insert into place (source, ref, work, title, url, state, moved_at, asked_at, seen_at, facts) values ('github', 'harbor-org/dock-core!359', ?, 'Fix harbor gate retry', 'https://github.com/harbor-org/dock-core/pull/359', 'open', ?, ?, ?, '{}')", id1, ISO, ISO, ISO)
    const id2 = verbs.add(store, { title: 'Bulk sync check', now: NOW })
    for (const item of items) {
      store.run('insert into place (source, ref, work, title, url, state, moved_at, asked_at, seen_at, facts) values (?, ?, null, ?, ?, ?, ?, ?, ?, ?)',
        'leases', item.ref, item.title, item.url, item.state, item.moved_at, item.asked_at, ISO, JSON.stringify(item.facts))
    }
    const joined = hardJoin(store, house, ISO, () => false)
    assert.equal(joined.prBound, 1)
    assert.equal(store.one("select work from place where ref = 'leases:ls-1'")?.work, id1)
    assert.equal(store.one("select work from place where ref = 'leases:ls-freeze'")?.work, null)

    const rows = board(store, house, { now: NOW })
    const row1 = rows.find((w) => w.id === id1)
    const row2 = rows.find((w) => w.id === id2)
    assert.equal(row1.claim?.who, 'builder-a')
    assert.equal(row1.claim?.derived, true)
    assert.equal(row2.claim, null, 'frozen policy lease must not masquerade as an active builder claim')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('runProjections skips only projections whose own source faulted, never freezing on unrelated faults', () => {
  const store = openStore(':memory:')
  const id = verbs.add(store, { title: 'Berth light fix', now: NOW })
  store.run("insert into place (source, ref, work, title, state, moved_at, asked_at, seen_at, facts) values ('client', 'client:case-42', ?, 'Berth light fix', 'open', ?, ?, ?, '{}')", id, ISO, ISO, ISO)
  verbs.claim(store, { id, who: 'worker-1', run: 'run-1', now: NOW })
  const house = {
    id: 'harbor',
    name: 'Harbor',
    projections: [{ id: 'partner-page', source: 'client', prefix: 'client:', run: ['echo', 'ok'], enabled: true }],
  }
  const sent = []
  const okRun = runProjections(store, house, {
    send: true,
    failedSources: new Set(['unrelated-source']),
    now: NOW,
    exec: (_cmd, input) => { sent.push(JSON.parse(input)); return '{"ok":true}' },
  })
  assert.equal(okRun.results[0].status, 'sent')
  assert.equal(sent.length, 1)

  const skipRun = runProjections(store, house, {
    send: true,
    force: true,
    failedSources: new Set(['client']),
    now: NOW,
    exec: () => { throw new Error('must not run when own source faulted') },
  })
  assert.equal(skipRun.results[0].status, 'skipped-source-fault')
})

test('goal keyword rules ignore GitHub owner/repo prefixes so org names never poison unrelated goals', async () => {
  const store = openStore(':memory:')
  const id1 = verbs.add(store, { title: 'Fix CI test cache', now: NOW })
  store.run("insert into place (source, ref, work, title, state, moved_at, asked_at, seen_at, facts) values ('github', 'northstar/engine#95', ?, 'Fix CI test cache', 'open', ?, ?, ?, ?)",
    id1, ISO, ISO, ISO, JSON.stringify({ repo: 'northstar/engine' }))
  const id2 = verbs.add(store, { title: 'Buy northstar estate land', now: NOW })
  const house = {
    id: 'harbor',
    name: 'Harbor',
    goals: [
      { n: 1, distance: 'year', title: 'Engine quality' },
      { n: 2, distance: 'hundred', title: 'Northstar estate' },
    ],
    goal_map: [
      { name: 'estate-kw', goal: 2, keywords: ['northstar', '\\bestate\\b'] },
      { name: 'engine-repo', goal: 1, repo: ['northstar/engine'] },
    ],
  }
  await assignGoals(store, house, { at: ISO })
  assert.equal(store.one('select goal_id from goal_assignment where work = ?', id1)?.goal_id, '1')
  assert.equal(store.one('select goal_id from goal_assignment where work = ?', id2)?.goal_id, '2')
})

test('verifyProof blocks secret and credential file paths while allowing normal receipt files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tos-proof-'))
  try {
    const store = openStore(':memory:')
    const secretDir = path.join(dir, '.config', 'my-secrets')
    fs.mkdirSync(secretDir, { recursive: true })
    const secretFile = path.join(secretDir, 'oauth.json')
    fs.writeFileSync(secretFile, '{}')
    const envFile = path.join(dir, '.env.local')
    fs.writeFileSync(envFile, 'X=1')
    const receiptFile = path.join(dir, 'deploy-receipt.json')
    fs.writeFileSync(receiptFile, '{"ok":true}')

    assert.throws(() => verifyProof(store, secretFile, { now: NOW }), /secret or credential/i)
    assert.throws(() => verifyProof(store, envFile, { now: NOW }), /secret or credential/i)
    const ok = verifyProof(store, receiptFile, { now: NOW })
    assert.equal(ok.ok, 1)
    assert.equal(ok.kind, 'file')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('briefAll unifies non-fenced houses with <=5 cap, filters brief_exclude bleed, and dispatch uses structured owners with max_actions', async () => {
  const s1 = openStore(':memory:'), s2 = openStore(':memory:'), s3 = openStore(':memory:')
  const h1 = { id: 'main', name: 'Main', dispatch: { brief_exclude: ['\\bpartner\\b'], owners: [{ area: 'core', repos: ['harbor-org/core'], keywords: ['gateway'], threadId: 'thread-core' }], max_actions: 2 } }
  const h2 = { id: 'partner', name: 'Partner', app: { localOnly: true }, dispatch: {} }
  const h3 = { id: 'fenced', name: 'Fenced', privacy: { fenced: true }, dispatch: {} }

  const m1 = verbs.add(s1, { title: 'Publish OAuth consent', priority: 'P0', due: '2026-12-31', now: NOW - 86400_000 })
  s1.run("update work set yours = 'Press Publish app' where id = ?", m1)
  const mBleed = verbs.add(s1, { title: 'Set up Partner alarm on phone', priority: 'P0', now: NOW - 86400_000 })
  s1.run("update work set yours = 'Set up Partner alarm' where id = ?", mBleed)

  const p1 = verbs.add(s2, { title: 'Approve studio setup', priority: 'P0', now: NOW - 86400_000 })
  s2.run("update work set yours = 'Approve studio setup' where id = ?", p1)

  const f1 = verbs.add(s3, { title: 'Private fenced payroll', priority: 'P0', now: NOW - 86400_000 })
  s3.run("update work set yours = 'Private fenced payroll' where id = ?", f1)

  const single = await brief(s1, h1, { dryRun: true, maxItems: 5, now: NOW })
  assert.equal(single.items.some((i) => i.id === mBleed), false, 'brief_exclude removes cross-house bleed')

  const delivered = []
  const unified = await briefAll([{ store: s1, house: h1 }, { store: s2, house: h2 }, { store: s3, house: h3 }], {
    dryRun: false,
    maxItems: 5,
    now: NOW,
    sendSelfNote: async (body) => { delivered.push(body) },
  })
  assert.equal(unified.sent, true)
  assert.deepEqual(unified.houses, ['main', 'partner'])
  assert.equal(unified.items.length, 2)
  assert.match(delivered[0], /1\. \[MAIN T-1\]/)
  assert.match(delivered[0], /2\. \[PARTNER T-1\]/)
  assert.doesNotMatch(delivered[0], /Private fenced payroll/)

  // Structured owners + max_actions cap
  const old = NOW - 10 * 3600_000
  verbs.add(s1, { title: 'Gateway timeout bug A', priority: 'P0', now: old })
  verbs.add(s1, { title: 'Gateway timeout bug B', priority: 'P1', now: old })
  verbs.add(s1, { title: 'Gateway timeout bug C', priority: 'P1', now: old })
  const d = await dispatch(s1, h1, { dryRun: true, now: NOW })
  assert.equal(d.actions.length, 2, 'max_actions caps concurrent dispatches')
  assert.equal(d.actions[0].threadId, 'thread-core')
  assert.equal(d.skipped.some((s) => /max_actions=2/.test(s.why)), true)
})

test('compass is byte-stable in static mode, <=200 tokens in full mode, and wired into MCP initialize + compass tool', () => {
  const store = openStore(':memory:')
  const house = {
    id: 'harbor',
    name: 'Harbor',
    focus_goal: 1,
    goals: [
      { n: 1, distance: 'year', title: 'Ship paying harbor apps' },
      { n: 4, distance: 'year', title: 'Internal tooling stack' },
    ],
    compass: {
      dream: 'Every berth runs on open software.',
      walls: 'No secrets; live frozen',
      meta_goal: 4,
      meta_budget_pct: 20,
    },
  }
  const sA = formatCompass(staticCompass(house))
  const sB = formatCompass(staticCompass(house))
  assert.equal(sA, sB, 'Tier A static compass must be byte-stable')
  assert.ok(sA.length < 360, 'Tier A stays compact (~<=90 tokens)')

  const t1 = verbs.add(store, { title: 'Build dock API', goal: 4, priority: 'P1', now: NOW })
  verbs.add(store, { title: 'Fix tool lint', goal: 4, priority: 'P2', now: NOW })
  verbs.add(store, { title: 'Launch paying berth', goal: 1, priority: 'P0', now: NOW })
  store.run("insert into place (source, ref, work, title, state, moved_at, asked_at, seen_at, facts) values ('leases', 'leases:ls-9', ?, 'Build dock API', 'running', ?, ?, ?, ?)",
    t1, ISO, ISO, ISO, JSON.stringify({ lease_id: 'ls-9', who: 'worker-a', repo: 'harbor-org/dock', frozen: false, until: new Date(NOW + 3600_000).toISOString() }))

  const full = fullCompass(store, house, { repo: 'dock', limit: 3, now: NOW })
  assert.equal(full.fleet.leases, 1)
  assert.equal(full.fleet.claimed_works, 1)
  assert.equal(full.drift.meta_warn, true)
  assert.ok(full.drift.meta_open_pct > 60)
  const text = formatCompass(full)
  assert.ok(text.length < 800, `Full compass stays <=200 tokens (got ${text.length} chars)`)
  assert.match(text, /WARN: meta-share/)

  const init = answer(store, house, { id: 1, method: 'initialize', params: {} })
  assert.match(init.result.instructions, /focus=g1/)
  const mcpText = call(store, house, 'compass', { repo: 'dock' }, 'agent', { now: NOW })
  assert.match(mcpText, /COMPASS harbor \(dock\)/)
})
