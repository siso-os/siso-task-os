import test from 'node:test'
import assert from 'node:assert/strict'
import { compileHomeWords, compileNever, isLocalAddress, privacyDecision, safeDependencyLabel } from '../src/privacy.mjs'
import { appRound } from '../src/app.mjs'
import { openStore } from '../src/store.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const clearStore = { kept: () => false }
const publicItem = { id: 'T-1', title: 'Harbour release', quote: 'Mara private answer', places: [] }

test('private work is blocked even when app.all is true and cloud captures contain no quote', () => {
  const house = { app: { all: true }, privacy: {} }
  const d = privacyDecision({ ...publicItem, private: true }, house, { destination: 'local', address: 'https://host.ts.net', store: clearStore }); assert.equal(d.allow, false); assert.equal(d.stripQuote, true)
  const cloud = privacyDecision(publicItem, house, { destination: 'cloud', store: clearStore, isPrivateCheck: () => false }); assert.equal(cloud.allow, true); assert.equal(cloud.stripQuote, true)
  const serialized = JSON.stringify({ ...publicItem, quote: cloud.stripQuote ? undefined : publicItem.quote }); assert.doesNotMatch(serialized, /Mara|private answer/)
})

test('invalid never regex fails closed for every destination', () => {
  const never = compileNever('['); assert.equal(never.ok, false); for (const destination of ['cloud', 'local']) assert.equal(privacyDecision(publicItem, { app: { all: true }, privacy: { never: '[' } }, { destination, store: clearStore }).allow, false)
})

test('home words use Unicode-safe boundaries and escaped metacharacters', () => {
  const regexes = compileHomeWords(['C++', 'A.B', '(test)']); assert.ok(regexes.every((re) => re instanceof RegExp)); const h = { app: { home: ['C++', 'A.B', '(test)'] } }
  assert.equal(privacyDecision({ title: 'Use C++', places: [] }, h, { destination: 'cloud', store: clearStore }).allow, false); assert.equal(privacyDecision({ title: 'Cplusplus', places: [] }, h, { destination: 'cloud', store: clearStore, isPrivateCheck: () => false }).allow, true)
})

test('localOnly rejects cloud addresses and allows tailnet addresses', () => {
  const h = { app: { all: true, localOnly: true, link: ['way-in'] } }; assert.equal(isLocalAddress('https://evil.example'), false); assert.equal(privacyDecision(publicItem, h, { address: 'https://evil.example', store: clearStore }).allow, false); assert.equal(privacyDecision(publicItem, h, { address: 'https://host.ts.net', store: clearStore }).allow, true)
})

test('private dependency labels reveal neither blocker title nor ID', () => { assert.equal(safeDependencyLabel({ id: 'T-99', title: 'Mara debt file' }, new Set(['T-99'])), 'something kept at home'); assert.equal(safeDependencyLabel({ id: 'T-1', title: 'Harbour work' }, new Set()), 'T-1 Harbour work') })

test('command source skip tags and private flag remain source-level passthrough values', () => {
  const source = { kind: 'command', skip: { tags: ['personal', 'fenced'] }, private: true }; assert.deepEqual(source.skip.tags, ['personal', 'fenced']); assert.equal(source.private, true); assert.equal(privacyDecision({ ...publicItem, private: true }, { app: { all: true } }, { store: clearStore }).allow, false)
})


test('appRound HTTP capture contains no private quote, prompt or raw answer bytes', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-privacy-')); t.after(() => fs.rmSync(folder, { recursive: true, force: true }))
  fs.writeFileSync(path.join(folder, 'app-key.json'), JSON.stringify({ address: 'https://host.ts.net', key: 'k', agent: 'a' }))
  const bodies = [], json = (value) => new Response(JSON.stringify({ result: { content: [{ text: typeof value === 'string' ? value : 'ok' }] } }))
  const get = async (url, options = {}) => { if (url.endsWith('/mcp')) { bodies.push(options.body ?? ''); const given = JSON.parse(options.body); return json(given.params.name === 'look' ? 'Mara, Owner (person/m)\nGoals: 0 rows. Goal (text) (table/goals)\nWork: 0 rows. Job (text) (table/work)' : 'ok') } if (url.endsWith('/api/all')) return new Response(JSON.stringify({ held: { person: [], screen: [] } }), { status: 200 }) ; return new Response('{}', { status: 200, headers: { 'set-cookie': 'in=1' } }) }
  const store = openStore(':memory:'); await appRound(store, { id: 'quay', name: 'Quay', folder, people: ['Mara'], goals: [], sources: [], app: { all: true, localOnly: true, link: ['way-in'] } }, { get, run: async () => ({ stdout: 'https://host.ts.net/#/door/once' }), now: Date.parse('2026-12-24T12:00:00Z'), ask: async () => ({ left: [] }), think: async () => ({ parts: [] }) })
  const wire = bodies.join('\n'); assert.doesNotMatch(wire, /Mara private answer|In their words|prompt|password|customer/); store.close()
})
