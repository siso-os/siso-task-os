import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chatQuestion, json, readChat, readerOf, spoken, fold } from '../src/read.mjs'
import { linesOf, savedChats } from '../src/talk.mjs'
import { openStore } from '../src/store.mjs'
import { DatabaseSync } from 'node:sqlite'

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-'))
fs.mkdirSync(path.join(folder, 'index')); fs.mkdirSync(path.join(folder, 'c1')); fs.writeFileSync(path.join(folder, 'index', 'a.jsonl'), JSON.stringify({ thread: 'c1', title: 'Boats', project: 'quay', path: 'c1', prompts: 1, created: '2026-12-01T09:00:00Z', updated: '2026-12-01T09:31:00Z' }) + '\n')
fs.writeFileSync(path.join(folder, 'c1', '2026-12-01.md'), `---\nthread: x\n---\n\n## 09:00Z · Mara\n\n<!-- prompt -->\nthe boat list on the front page, can we get it sorted by price please\n<!-- /prompt -->\n\n### 09:01Z · Agent · some-model\n\nWorking on it.\n\n### 09:30Z · Agent · some-model\n\nThe list is not sorted yet; the prices are missing.\n\n### 09:31Z · Sub-agent · helper\n\nignore me\n`)
const noon = Date.parse('2026-12-02T12:00:00Z'), days = { id: 'said', kind: 'saved-chats', folder }, [chat] = savedChats(days, { now: noon }), house = { people: ['Mara'] }

test('a turn is what was typed and the last answer to it', () => { const [turn, ...rest] = chat.turns('Mara'); assert.equal(rest.length, 0); assert.equal(turn.at, '2026-12-01 09:00Z'); assert.match(turn.said, /^the boat list/); assert.match(turn.answer, /^The list is not sorted yet/) })
test('a quote nobody said is thrown away, and so is one of two words', async () => {
  const store = openStore(':memory:'), got = await readChat(store, house, async () => ({ about: 'boats', left: [{ title: 'Boats are sorted by price', quote: 'can we get it sorted by price' }, { title: 'Invented', quote: 'please also build me a rocket today' }, { title: 'Too thin', quote: 'the boat' }] }), chat, 'now')
  assert.deepEqual(got.left.map((one) => one.title), ['Boats are sorted by price']); assert.equal(got.refused, 2)
})
test('a chat is asked about once, until it changes', async () => { const store = openStore(':memory:'); let asked = 0; const ask = async () => { asked++; return { left: [] } }; await readChat(store, house, ask, chat, 'a'); await readChat(store, house, ask, chat, 'b'); assert.equal(asked, 1) })
test('quotes match through capitals, commas and left out words', () => { const typed = fold('Right, the Boat list — on the front page, sorted by price!'); assert.ok(spoken('the boat list on the front page', typed)); assert.ok(spoken('the boat list… sorted by price', typed)); assert.ok(!spoken('the boat list sorted by price', typed)) })
test('JSON is found inside whatever a model wraps round it', () => { assert.deepEqual(json('Here:\n```json\n{"left": []}\n```'), { left: [] }); assert.throws(() => json('no'), /no JSON/) })
test('a long chat still fits, and keeps its end', () => { const turns = Array.from({ length: 300 }, (_, n) => ({ at: `t${n}`, said: `${n} ${'word '.repeat(900)}`, answer: 'x'.repeat(9000) })), question = chatQuestion({ title: 'long' }, turns, { person: 'Mara' }); assert.ok(question.length < 120_000, String(question.length)); assert.match(question, /\[t299\]/) })

test('Claude Code’s own files are read: what was typed, not what the program put there', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-')), row = (type, content, more = {}) => JSON.stringify({ type, timestamp: '2026-12-02T09:0' + (type === 'user' ? 0 : 5) + ':00.000Z', cwd: '/work/quay', message: { role: type, content }, ...more }); fs.mkdirSync(path.join(root, '-work-quay'))
  fs.writeFileSync(path.join(root, '-work-quay', 'abc.jsonl'), [row('user', '<command-name>/clear</command-name>'), row('user', 'a note to itself', { isMeta: true }), row('user', 'please paint the shed green this week'), row('assistant', [{ type: 'tool_use', name: 'Bash' }]), row('user', [{ type: 'tool_result', content: 'x' }]), row('assistant', [{ type: 'text', text: 'The paint is bought. The shed itself is still brown, and rain is due.' }]), 'half a li'].join('\n'))
  fs.utimesSync(path.join(root, '-work-quay', 'abc.jsonl'), noon / 1000, noon / 1000)
  const one = { id: 'said', kind: 'saved-chats', form: 'claude', folder: root, link: 'https://x.example/{id}' }, [got, ...rest] = savedChats(one, { now: noon }); assert.equal(rest.length, 0); assert.equal(got.project, 'quay'); assert.equal(got.title, 'please paint the shed green this week')
  assert.deepEqual(got.turns(), [{ at: '2026-12-02 09:00Z', said: 'please paint the shed green this week', answer: 'The paint is bought. The shed itself is still brown, and rain is due.' }]); assert.equal(linesOf(one, { now: noon })[0].url, 'https://x.example/abc'); assert.equal(savedChats({ ...one, never: 'rain is due' }, { now: noon }).length, 0); assert.equal(savedChats({ ...days, never: 'prices are missing' }, { now: noon })[0].turns('Mara').length, 0)
})
test('T3 Code has the newer copy, a chat still going is left to rest, and a fenced one is never read', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-')), 't3.sqlite'), db = new DatabaseSync(file)
  db.exec('create table projection_projects (project_id, title); create table orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, deleted_at, payload_json); create table orchestration_v2_projection_messages (message_id, thread_id, role, streaming, created_at, payload_json)'); db.exec("insert into projection_projects values ('p', 'quay')")
  const put = (id, updated, ...said) => { db.prepare('insert into orchestration_v2_projection_threads values (?,?,?,?,null,?)').run(id, 'p', `Chat ${id}`, updated, JSON.stringify({ createdAt: updated })); said.forEach(([role, by, text], n) => db.prepare('insert into orchestration_v2_projection_messages values (?,?,?,0,?,?)').run(`${id}${n}`, id, role, `${updated.slice(0, 17)}0${n}.000Z`, JSON.stringify({ text, createdBy: by }))) }
  put('c1', '2026-12-02T10:00:00.000Z', ['user', 'user', 'and now the boats by colour too'], ['user', 'agent', 'a helper reports back'], ['assistant', 'agent', 'By colour is not built yet, only by price.']); put('hot', '2026-12-02T11:50:00.000Z', ['user', 'user', 'still talking here']); put('shut', '2026-12-02T10:00:00.000Z', ['user', 'user', 'the harbour master’s customer list']); put('robot', '2026-12-02T10:00:00.000Z', ['user', 'agent', 'go'], ['assistant', 'agent', 'The boats are sorted by colour now, merged and seen on the page.'])
  const one = { ...days, live: { db: file, never: 'harbour master' } }, got = savedChats(one, { now: noon }); assert.deepEqual(got.map((had) => had.ref), ['c1']); assert.deepEqual(got[0].turns(), [{ at: '2026-12-02 10:00Z', said: 'and now the boats by colour too', answer: 'By colour is not built yet, only by price.' }])
  assert.deepEqual(linesOf(one, { now: noon }).map((line) => line.chat).sort(), ['robot'])
  // A second round asks the database only about chats that changed: with every message gone, the unchanged ones are still known.
  const kept = new Map(), memo = { had: (ref, is) => (kept.get(ref)?.is === is ? kept.get(ref).by : undefined), keep: (ref, is, by) => kept.set(ref, { is, by }) }, refs = () => savedChats(one, { now: noon, memo }).map((had) => had.ref)
  assert.deepEqual(refs(), ['c1']); db.exec('create table spare as select * from orchestration_v2_projection_messages; delete from orchestration_v2_projection_messages'); assert.deepEqual(refs(), ['c1'])
  // When the live copy may not be read, the archive's cleaned copy counts.
  db.exec("insert into orchestration_v2_projection_messages select * from spare; update orchestration_v2_projection_messages set payload_json = replace(payload_json, 'by colour too', 'for the harbour master') where thread_id = 'c1'; update orchestration_v2_projection_threads set updated_at = '2026-12-02T10:05:00.000Z' where thread_id = 'c1'")
  const [old] = savedChats(one, { now: noon, memo }); assert.equal(old.ref, 'c1'); assert.doesNotMatch(JSON.stringify(old.turns('Mara')), /harbour master/); assert.ok(old.turns('Mara').length)
})

test('reader: false and thinker: false never fall back to calling Claude', async () => {
  await assert.rejects(() => readerOf({ reader: false })('hello'), /reader is disabled in house\.json/)
  await assert.rejects(() => readerOf({ reader: false }, 'thinker')('hello'), /thinker is disabled in house\.json/)
  await assert.rejects(() => readerOf({ thinker: false }, 'thinker')('hello'), /thinker is disabled in house\.json/)
})
