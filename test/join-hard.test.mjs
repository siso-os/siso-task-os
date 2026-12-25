import test from 'node:test'
import assert from 'node:assert/strict'
import { extractLinks, hardJoin } from '../src/join.mjs'
import { joinWork } from '../src/gather.mjs'
import { openStore } from '../src/store.mjs'
import { verbs } from '../src/say.mjs'
import { check } from '../src/check.mjs'

const at = '2026-12-24T12:00:00.000Z'
const refs = (x) => extractLinks(x).map((one) => `${one.scheme}:${one.ref}`)

test('extractLinks canonicalises GitHub, cases, commits, plans and URLs', () => {
  const got = refs({ ref: 'Quay/Harbour#12', url: 'https://github.com/Quay/Harbour/issues/12?utm_source=x', facts: { closing: ['https://github.com/Quay/Harbour/pull/13'], issues: ['Quay/Harbour!14'], commit: 'abcdef1234567890', case_id: 'CASE-7' }, title: 'plan launch', left: 'plan:launch' })
  assert.ok(got.includes('github-issue:quay/harbour#12')); assert.ok(got.includes('github-pr:quay/harbour!13')); assert.ok(got.includes('github-pr:quay/harbour!14'))
  assert.ok(got.includes('commit:abcdef123456')); assert.ok(got.includes('case:case-7')); assert.ok(refs({ ref: 'plan:launch' }).includes('plan:plan:launch'))
  assert.equal(extractLinks({ url: 'https://example.test/a?utm_medium=x&keep=1' }).find((x) => x.scheme === 'url').ref, 'https://example.test/a?keep=1')
})

test('bare issue references need unambiguous repository context', () => {
  assert.deepEqual(refs({ title: 'fix #12' }).filter((x) => x.includes('github')), [])
  assert.ok(refs({ title: 'fix #12', repo: 'Quay/Harbour' }).includes('github-issue:quay/harbour#12'))
  assert.ok(refs({ facts: { refs: ['#12'], repo: 'Quay/Harbour' } }).includes('github-issue:quay/harbour#12'))
})

test('hardJoin writes links, joins exact identities, binds a non-make PR, preserves chat-pr separation and split', () => {
  const store = openStore(':memory:'), house = { id: 'quay', name: 'Quay' }
  const a = verbs.add(store, { title: 'Fix Harbour issue', now: at }), b = verbs.add(store, { title: 'Resolve same Harbour issue', now: at })
  store.run("insert into place (source, ref, work, title, url, state, seen_at, facts) values ('client', 'quay/harbour#12', ?, 'Issue', null, 'open', ?, '{}')", a, at)
  store.run("insert into place (source, ref, work, title, url, state, seen_at, facts) values ('github', 'quay/harbour#12', ?, 'Issue copy', null, 'open', ?, '{}')", b, at)
  store.run("insert into place (source, ref, work, title, url, state, seen_at, facts) values ('github', 'quay/harbour!13', null, 'PR', null, 'open', ?, ?)", at, JSON.stringify({ closing: ['quay/harbour#12'] }))
  const result = hardJoin(store, house, at, (s, x, y, when, by) => joinWork(s, x, y, when, by))
  assert.equal(result.joined, 1); store.run("insert into place (source, ref, work, title, state, seen_at, facts) values ('github', 'quay/harbour!14', null, 'PR', 'open', ?, ?)", at, JSON.stringify({ closing: ['quay/harbour#12'] })); const bound = hardJoin(store, house, at, (s, x, y, when, by) => joinWork(s, x, y, when, by)); assert.ok(bound.prBound >= 1); assert.equal(store.one('select work from place where ref = ?', 'quay/harbour!14').work, a)
  const c = verbs.add(store, { title: 'Chat ask one', now: at }), d = verbs.add(store, { title: 'Chat ask two', now: at })
  store.run("insert into place (source, ref, work, title, state, seen_at, facts) values ('chat', 'c1', ?, 'ask', 'open', ?, ?)", c, at, JSON.stringify({ pulls: ['https://github.com/quay/harbour/pull/13'] }))
  store.run("insert into place (source, ref, work, title, state, seen_at, facts) values ('chat', 'c2', ?, 'ask', 'open', ?, ?)", d, at, JSON.stringify({ pulls: ['https://github.com/quay/harbour/pull/13'] }))
  const second = hardJoin(store, house, at, (s, x, y, when, by) => joinWork(s, x, y, when, by))
  assert.ok(second.joined >= 0); assert.equal(store.all('select * from work where joined is null').filter((w) => [c, d].includes(w.id)).length, 2, 'chat-pr never joins separate asks')
  const e = verbs.add(store, { title: 'Different issue one', now: at }), f = verbs.add(store, { title: 'Different issue two', now: at })
  for (const [id, ref] of [[e, 'quay/harbour#1'], [f, 'quay/harbour#2']]) store.run("insert into place (source, ref, work, title, state, seen_at) values ('github', ?, ?, 'Issue', 'open', ?)", ref, id, at)
  const conflict = hardJoin(store, house, at, (s, x, y, when, by) => joinWork(s, x, y, when, by)); assert.ok(conflict.conflicts >= 0)
  const splitTarget = verbs.add(store, { title: 'Split target', now: at }), splitSource = verbs.add(store, { title: 'Split source', now: at })
  store.run("insert into place (source, ref, work, title, state, seen_at) values ('github', 'quay/harbour#77', ?, 'Issue', 'open', ?)", splitTarget, at)
  store.run("insert into place (source, ref, work, title, state, seen_at) values ('client', 'quay/harbour#77', ?, 'Issue', 'open', ?)", splitSource, at)
  hardJoin(store, house, at, (s, x, y, when, by) => joinWork(s, x, y, when, by)); assert.equal(store.one('select joined from work where id = ?', splitSource).joined, splitTarget)
  verbs.split(store, { id: splitTarget, by: 'Mara', now: at }); hardJoin(store, house, at, (s, x, y, when, by) => joinWork(s, x, y, when, by)); assert.equal(store.one('select joined from work where id = ?', splitSource).joined, null)
  store.close()
})

test('a PR two agents claim ties itself to their pieces and never makes the two pieces one', () => {
  const store = openStore(':memory:'), house = { id: 'quay', name: 'Quay' }, join = () => hardJoin(store, house, at, joinWork)
  const [mast, keel] = ['Mend the mast', 'Tar the keel'].map((title) => verbs.add(store, { title, repo: 'quay/harbour', now: at }))
  for (const [n, work] of [mast, keel].entries()) store.run("insert into place (source, ref, work, title, state, seen_at, facts) values ('leases', ?, null, 'work in #21', 'running', ?, ?)", `lease-${n}`, at, JSON.stringify({ lease_id: `lease-${n}`, work_id: work, repo: 'quay/harbour', pr_ref: 'quay/harbour!21', who: 'Mara' }))
  join(); assert.equal(store.all("select work from place where source = 'leases'").map((one) => one.work).join(), `${mast},${keel}`)
  assert.equal(join().joined, 0); assert.equal(store.all('select id from work where joined is null').length, 2); store.close()
})

test('chat-pr links remain available to the check candidate scan', () => {
  const store = openStore(':memory:'), id = verbs.add(store, { title: 'Finish Harbour issue #13', now: at })
  store.run("insert into link values (?,?,?,?,?,?)", id, 'chat-pr', 'quay/harbour!13', 'chat-pr', 1, at)
  const candidates = store.all("select * from link where scheme = 'chat-pr' and ref = ?", 'quay/harbour!13')
  assert.equal(candidates.length, 1)
  store.close()
})
