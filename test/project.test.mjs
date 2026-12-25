import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { openStore } from '../src/store.mjs'
import { check as checkHouse } from '../src/house.mjs'
import { call as mcpCall } from '../src/mcp.mjs'
import { buildProjection, CLIENT_STATUS_SCHEMA, runProjections, sanitizeRef } from '../src/project.mjs'
import { verbs } from '../src/say.mjs'

function makeStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-project-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = openStore(path.join(dir, 'task-os.db'))
  t.after(() => store.close())
  return { dir, store }
}

const NOW = Date.parse('2026-12-25T12:00:00Z')
const ISO = new Date(NOW).toISOString()

function seedClientWork(store, { id, caseId, title, privateFlag = false, extraPlaces = [], claim = null, proofs = [], saidState = null, links = [] }) {
  store.run(
    'insert into work (id, title, kind, distance, asked_at, made_at, said_state, said_at) values (?,?,?,?,?,?,?,?)',
    id, title, 'work', 'now', '2026-12-20T10:00:00Z', '2026-12-20T10:00:00Z', saidState, saidState ? ISO : null,
  )
  store.run(
    'insert into place (source, ref, title, url, state, moved_at, asked_at, seen_at, facts, work) values (?,?,?,?,?,?,?,?,?,?)',
    'client', `client:${caseId}`, title, null, 'open', '2026-12-20T10:00:00Z', '2026-12-20T10:00:00Z', ISO,
    JSON.stringify({ make: true, private: privateFlag }), id,
  )
  for (const p of extraPlaces) {
    store.run(
      'insert into place (source, ref, title, url, state, moved_at, asked_at, seen_at, facts, work) values (?,?,?,?,?,?,?,?,?,?)',
      p.source, p.ref, p.title ?? title, p.url ?? null, p.state, p.moved_at ?? ISO, p.asked_at ?? ISO, ISO,
      JSON.stringify(p.facts ?? {}), id,
    )
  }
  if (claim) {
    store.run(
      'insert into claim (work, who, run, token, at, until) values (?,?,?,?,?,?)',
      id, claim.who, claim.run, 1, claim.at ?? NOW - 60_000, claim.until ?? NOW + 1_800_000,
    )
  }
  for (const pr of proofs) {
    store.run(
      'insert into proof (work, kind, ref, by, at, ok, checked_at, says) values (?,?,?,?,?,?,?,?)',
      id, pr.kind, pr.ref, 'agent', pr.at ?? ISO, pr.ok, pr.checked_at ?? ISO, pr.says ?? '',
    )
  }
  for (const l of links) {
    store.run('insert into link (work, scheme, ref, how, confidence, at) values (?,?,?,?,?,?)', id, l.scheme, l.ref, 'hard', 1.0, ISO)
  }
}

test('buildProjection enforces strict proof ladder and emits prose-free task-os.client-status.v1', (t) => {
  const { store } = makeStore(t)
  const house = { id: 'demo', name: 'Demo', privacy: { never: ['secret-project'] }, sources: [] }

  // 1. Unstarted work -> not projected
  seedClientWork(store, { id: 'T-1', caseId: 'case-unstarted', title: 'Waiting in queue' })

  // 2. Chat-only `said_state = done` WITHOUT verified proof -> NEVER projected as built or live!
  seedClientWork(store, { id: 'T-2', caseId: 'case-rumor-done', title: 'Unverified chat rumor', saidState: 'done' })

  // 3. Active claim -> working (and never leaks internal agent name or thread id!)
  seedClientWork(store, {
    id: 'T-3', caseId: 'case-claimed', title: 'Internal secret phrasing about auth bug',
    claim: { who: 'agent-alpha', run: 'thread-internal-999' },
  })

  // 4. Merged PR + issue link -> built (NEVER live_verified from a merge alone!)
  seedClientWork(store, {
    id: 'T-4', caseId: 'case-merged', title: 'Fix audio delay',
    extraPlaces: [{ source: 'github', ref: 'example-org/app!511', state: 'merged', moved_at: '2026-12-24T18:00:00Z' }],
    links: [{ scheme: 'github-issue', ref: 'example-org/app#507' }],
  })

  // 5. Verified deploy proof -> live_verified with query-stripped URL
  seedClientWork(store, {
    id: 'T-5', caseId: 'case-deployed', title: 'Deploy fix to prod',
    proofs: [{ kind: 'deploy', ref: 'https://status.example.com/health?token=SHOULD_STRIP#frag', ok: 1, checked_at: '2026-12-25T06:00:00Z' }],
  })

  // 6. Private client place -> EXCLUDED completely
  seedClientWork(store, {
    id: 'T-6', caseId: 'case-private', title: 'Sensitive safety incident', privateFlag: true,
    extraPlaces: [{ source: 'github', ref: 'example-org/app!900', state: 'merged' }],
  })

  // 7. Matches `house.privacy.never` -> EXCLUDED completely
  seedClientWork(store, {
    id: 'T-7', caseId: 'case-never', title: 'Work on secret-project billing',
    extraPlaces: [{ source: 'github', ref: 'example-org/app!901', state: 'merged' }],
  })

  // 8. Unverified proof (ok = 0) -> NEVER projected as built!
  seedClientWork(store, {
    id: 'T-8', caseId: 'case-unverified-proof', title: 'Bad proof attempt',
    proofs: [{ kind: 'commit', ref: 'deadbeef1234', ok: 0 }],
  })

  const out = buildProjection(store, house, { id: 'portal', source: 'client', prefix: 'client:' }, { now: NOW })
  assert.equal(out.schema, CLIENT_STATUS_SCHEMA)
  assert.equal(out.house, 'demo')
  assert.equal(out.skipped.private, 1)
  assert.equal(out.skipped.never_pattern, 1)
  assert.equal(out.skipped.not_progressed, 3) // T-1, T-2 (rumor done), T-8 (ok=0 proof)

  assert.deepEqual(out.items.map((i) => [i.external_id, i.stage]), [
    ['case-claimed', 'working'],
    ['case-deployed', 'live_verified'],
    ['case-merged', 'built'],
  ])

  // Verify prose-free & sanitized contract across every emitted row
  const serialized = JSON.stringify(out)
  assert.doesNotMatch(serialized, /agent-alpha|thread-internal-999|Internal secret phrasing|SHOULD_STRIP|case-private|case-never|secret-project/)
  const merged = out.items.find((i) => i.external_id === 'case-merged')
  assert.deepEqual(merged.evidence_refs, ['example-org/app!511'])
  assert.deepEqual(merged.issue_refs, ['example-org/app#507'])
  assert.equal(merged.evidence_at, '2026-12-24T18:00:00.000Z')

  const deployed = out.items.find((i) => i.external_id === 'case-deployed')
  assert.deepEqual(deployed.evidence_refs, ['https://status.example.com/health'])
})

test('buildProjection fails closed when house never regex is invalid', (t) => {
  const { store } = makeStore(t)
  seedClientWork(store, {
    id: 'T-1', caseId: 'case-merged', title: 'Normal work',
    extraPlaces: [{ source: 'github', ref: 'example-org/app!12', state: 'merged' }],
  })
  const badHouse = { id: 'demo', name: 'Demo', privacy: { never: ['[unclosed'] }, sources: [] }
  const out = buildProjection(store, badHouse, { id: 'portal', source: 'client', prefix: 'client:' }, { now: NOW })
  assert.equal(out.items.length, 0)
  assert.equal(out.skipped.invalid_fence, 1)
  assert.match(out.error, /invalid never regex/)
})

test('runProjections dry-runs by default, sends once, deduplicates unchanged digests, and retries after error', (t) => {
  const { store } = makeStore(t)
  seedClientWork(store, {
    id: 'T-10', caseId: 'case-a', title: 'Fix latency',
    extraPlaces: [{ source: 'github', ref: 'example-org/app!42', state: 'merged', moved_at: '2026-12-24T10:00:00Z' }],
  })
  const house = {
    id: 'demo', name: 'Demo', sources: [],
    projections: [{ id: 'portal', source: 'client', prefix: 'client:', run: ['fake-portal', '--from', '-'], enabled: true }],
  }
  assert.deepEqual(checkHouse(house), [])

  let calls = 0
  // Dry-run never invokes exec
  const dry = runProjections(store, house, { send: false, now: NOW, exec: () => { calls++; return '{}' } })
  assert.equal(calls, 0)
  assert.equal(dry.results[0].status, 'dry-run')
  assert.equal(dry.results[0].items, 1)

  // Failing send does not mark digest sent -> next run retries
  const fail = runProjections(store, house, { send: true, now: NOW, exec: () => { calls++; throw new Error('portal down') } })
  assert.equal(calls, 1)
  assert.equal(fail.results[0].status, 'failed')
  assert.equal(fail.faults.length, 1)

  // Successful send delivers JSON on stdin and saves digest
  let received = null
  const sent = runProjections(store, house, { send: true, now: NOW + 1000, exec: (_cmd, input) => { calls++; received = JSON.parse(input); return '{"applied":1}' } })
  assert.equal(calls, 2)
  assert.equal(sent.results[0].status, 'sent')
  assert.equal(received.schema, CLIENT_STATUS_SCHEMA)
  assert.equal(received.items[0].external_id, 'case-a')

  // Identical state on subsequent run is deduplicated (0 subprocess calls)
  const repeat = runProjections(store, house, { send: true, now: NOW + 60_000, exec: () => { calls++; return '{}' } })
  assert.equal(calls, 2)
  assert.equal(repeat.results[0].status, 'unchanged')

  // MCP read-only `client_status` returns the exact same schema
  const mcpText = mcpCall(store, house, 'client_status', {}, 'agent', { now: NOW })
  const mcpJson = JSON.parse(mcpText)
  assert.equal(mcpJson.schema, CLIENT_STATUS_SCHEMA)
  assert.equal(mcpJson.items[0].external_id, 'case-a')
})

test('sanitizeRef strips credentials, query params, and rejects arbitrary prose', () => {
  assert.equal(sanitizeRef('Example-Org/Repo!123'), 'example-org/repo!123')
  assert.equal(sanitizeRef('Example-Org/Repo#45'), 'example-org/repo#45')
  assert.equal(sanitizeRef('abcdef1234567890'), 'commit:abcdef123456')
  assert.equal(sanitizeRef('https://user:pass@example.com/a/b?secret=1#top'), 'https://example.com/a/b')
  assert.equal(sanitizeRef('/Users/someone/private/file.txt'), null)
  assert.equal(sanitizeRef('trust me it works'), null)
})

test('house.check validates projections entries', () => {
  assert.deepEqual(checkHouse({ id: 'ok', name: 'Ok', sources: [], projections: [{ id: 'p1', source: 'client', run: ['bin', '--from', '-'] }] }), [])
  const bad = checkHouse({ id: 'ok', name: 'Ok', sources: [], projections: [{ id: 'p1', source: '', run: [], never_regex: ['['] }] })
  assert.ok(bad.some((e) => e.includes('source is missing')))
  assert.ok(bad.some((e) => e.includes('run must be')))
  assert.ok(bad.some((e) => e.includes('invalid never regex')))
})

test('derived active lease on client-linked work projects working stage', (t) => {
  const { store } = makeStore(t)
  const house = { id: 'demo', name: 'Demo', sources: [] }
  seedClientWork(store, { id: 'T-20', caseId: 'case-leased', title: 'Speed up shared drive loading screen' })
  // Seed an active lease matching the work title via `near()`
  store.run(
    'insert into place (source, ref, title, url, state, moved_at, asked_at, seen_at, facts, work) values (?,?,?,?,?,?,?,?,?,null)',
    'leases', 'leases:ls-abc', 'Speed up shared drive loading screen', null, 'running', ISO, ISO, ISO,
    JSON.stringify({ who: 'worker-1', lease_id: 'ls-abc', until: new Date(NOW + 3_600_000).toISOString() }),
  )
  const out = buildProjection(store, house, { id: 'portal', source: 'client', prefix: 'client:' }, { now: NOW })
  assert.equal(out.items.length, 1)
  assert.equal(out.items[0].external_id, 'case-leased')
  assert.equal(out.items[0].stage, 'working')
  assert.equal(out.items[0].evidence_kind, 'active_lease')
})

test('CLI `task-os project --house <file> --id <id> --json` dispatches project verb cleanly', (t) => {
  const { dir, store } = makeStore(t)
  seedClientWork(store, {
    id: 'T-30', caseId: 'case-cli', title: 'CLI test work',
    extraPlaces: [{ source: 'github', ref: 'example-org/app!77', state: 'merged', moved_at: '2026-12-24T12:00:00Z' }],
  })
  const houseFile = path.join(dir, 'house.json')
  fs.writeFileSync(houseFile, JSON.stringify({
    id: 'demo', name: 'Demo', sources: [],
    projections: [{ id: 'portal', source: 'client', prefix: 'client:', run: ['true'], enabled: true }],
  }))
  const bin = path.resolve(new URL('../bin/task-os.mjs', import.meta.url).pathname)
  const res = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bin, 'project', '--house', houseFile, '--id', 'portal', '--json'], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const parsed = JSON.parse(res.stdout)
  assert.equal(parsed.results.length, 1)
  assert.equal(parsed.results[0].status, 'dry-run')
  assert.equal(parsed.results[0].payload.items[0].external_id, 'case-cli')
})
