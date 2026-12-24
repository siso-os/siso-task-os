import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { agentFile, appRound, linkFor } from '../src/app.mjs'
import { board } from '../src/gather.mjs'
import { LABELS, partsFrom, sentence } from '../src/screens.mjs'
import { openStore } from '../src/store.mjs'
import { verbs } from '../src/say.mjs'

/** A Business OS as small as it can be: one door for people, one for agents, and rows that remember who touched them last. */
function smallApp() {
  const it = { tables: {}, screens: new Map(), said: [], keys: {}, held: { person: [{ id: 'me', name: 'Mara', access: 'owner' }], screen: [] }, calls: [], n: 0 }
  const id = (what) => `${what}${++it.n}`, work = () => it.tables.Work, json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers })
  const tools = {
    look: () => [...it.held.person.map((one) => `${one.name}, ${one.role ?? 'Owner'}${one.agent ? ', an agent' : ''} (person/${one.id})`), ...Object.entries({ ...(work() ? {} : { Tasks: { id: 'tasks', rows: new Map() } }), ...it.tables }).map(([name, table]) => `${name}: ${table.rows.size} rows. Task (text) (table/${table.id})`)].join('\n'),
    open: ({ what }, who) => {
      const [of, key] = what.split('/')
      if (of === 'table') return '- Task (text)\n- Due (date)'
      if (of === 'screen') { if (!it.screens.has(key)) throw new Error('gone'); return `screen/${key}\n${it.screens.get(key)}\nNow on it:\n- something` }
      const row = work().rows.get(key); return `# ${row.values.Job}\n${Object.entries(row.values).map(([name, value]) => `${name}: ${value || '-'}`).join('\n')}\n\n## What happened\n- 2026-12-24 10:00 ${row.by}: State from a to b`
    },
    set_up: ({ tables: [said] }) => { it.tables[said.name ?? said.table] ??= { id: id('t'), rows: new Map() }; if (said.fields) for (const field of said.fields) if (field.name === 'Part') it.parts = field.choices; return 'Made' },
    write_page: () => 'Made', say: ({ to, words }) => { it.said.push([to[0], words]); return 'Said' },
    put_rows: ({ table, rows }, who) => rows.map(({ row, values }) => { const all = it.tables[table].rows, key = row?.slice(4) ?? id('r'); all.set(key, { by: who, values: { ...all.get(key)?.values, ...values } }); return `${row ? 'Changed' : 'Made'} row/${key} ${all.get(key).values.Job ?? ''}` }).join('\n'),
    rows: () => ['x rows', ...[...work().rows].map(([key, { values }]) => `row/${key} | ${values.Job} | ${values.Number ?? ''} | ${values.State ?? ''} | ${values['How far'] ?? ''} | ${values.Who ?? ''}`)].join('\n'),
    screen: ({ says, screen }) => { const key = screen?.slice(7) ?? id('s'); it.screens.set(key, says); if (!screen) it.held.screen.push({ id: key, name: says.split(':')[0], draft: true }); return `Made screen/${key} at #/screens/${key}\n${says}` },
    remove: ({ what }) => { for (const one of what) { const [of, key] = one.split('/'); if (of === 'screen') it.screens.delete(key); else for (const table of Object.values(it.tables)) table.rows.delete(key) } return 'Gone' },
  }
  it.get = async (address, { method = 'GET', headers = {}, body } = {}) => {
    const at = new URL(address).pathname, given = body && JSON.parse(body)
    if (at === '/mcp') {
      const who = it.keys[headers.authorization.slice(7)]; if (!who) return json({}, 401)
      const { name, arguments: said } = given.params; it.calls.push([name, said])
      try { return json({ result: { content: [{ text: tools[name](said, who) }] } }) } catch (error) { return json({ result: { isError: true, content: [{ text: error.message }] } }) }
    }
    if (at === '/api/door') return given.link === 'once' ? json({ who: 'me' }, 200, { 'set-cookie': 'in=1; Path=/' }) : json({ why: 'This link has been used' }, 410)
    if (headers.cookie !== 'in=1') return json({}, 401)
    if (at === '/api/all') return json({ held: it.held })
    if (at === '/api/changes') { for (const { of, now } of given.changes) it.held[of] = [...it.held[of].filter((one) => one.id !== now.id), now]; return json({}) }
    if (at === '/api/keys') { const key = `key${++it.n}`; it.keys[key] = it.held.person.find((one) => one.id === given.agent).name; return json({ key }) }
    return json({})
  }
  return it
}
const PARTS = { parts: [{ name: 'Boats', line: 'Hulls and engines', icon: 'Ship', screen: [{ show: 'count', of: ['lost'] }, { show: 'work', of: ['lost', 'new'], as: 'queue' }, { show: 'opened' }] }, { name: 'Bookings', line: 'Who comes when', screen: [{ show: 'work', of: 'open', as: 'board', by: 'How far' }] }] }
/** The small model of the tests: what speaks of Mr Aldous is private, what speaks of a boat is about boats. */
const ask = async (question) => ({ pieces: [...question.matchAll(/^([TG]-\d+) (.*)$/gm)].map(([, id, title]) => ({ id, is: question.includes('stay at home') ? /Aldous/.test(title) : /boat/i.test(title) ? 1 : 2 })) })
async function open(run, app = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-app-')), store = openStore(':memory:'), it = smallApp()
  const house = { id: 'quay', name: 'Quay', folder, people: ['Mara'], goals: [{ title: 'Anyone can book a boat in a minute', distance: 'year' }], sources: [], app: { link: ['way-in'], ...app } }
  for (const title of ['Paint the blue boat', 'Boat engine serviced', 'Booking page takes cards', 'Refund Mr Aldous']) verbs.add(store, { title, quote: `please ${title}`, by: 'Mara' })
  const round = (more = {}) => appRound(store, house, { ask, think: async () => PARTS, run: async () => ({ stdout: 'way in:\nhttps://quay.example/#/door/once\n' }), get: it.get, ...more })
  const row = (number) => [...it.tables.Work.rows.values()].find((one) => one.values.Number === number), state = (id) => board(store, house).find((one) => one.id === id)
  try { await run({ it, house, store, round, row, state, folder }) } finally { store.close(); fs.rmSync(folder, { recursive: true, force: true }) }
}

test('the first round makes the tables, a screen for each part and its rows; the next one sends nothing', () => open(async ({ it, round, row }) => {
  const first = await round()
  assert.deepEqual([first.sent, first.home, first.screens, first.faults], [3, 1, 4, []])
  assert.deepEqual([...it.screens.values()].map((says) => says.split(':')[0]), ['Now', 'Boats', 'Bookings', 'Goals'])
  assert.equal(row('T-1').values.Part, 'Boats'); assert.equal(row('T-3').values.Part, 'Bookings'); assert.equal(row('T-1').values.State, LABELS.new)
  assert.ok(it.held.screen.every((one) => !one.draft), 'the owner asked for them, so they are open'); assert.equal(it.held.screen.find((one) => one.name === 'Boats').icon, 'Ship:action')
  it.calls.length = 0; const next = await round()
  assert.deepEqual([next.sent, next.taken, next.screens], [0, 0, 0]); assert.deepEqual([...new Set(it.calls.map(([name]) => name))], ['look', 'rows'])
}))
test('what names a private person never leaves, no spoken word does, and a word of the house keeps more at home', () => open(async ({ it, round }) => {
  await round()
  const sent = JSON.stringify([it.calls, [...it.screens]])
  assert.ok(!/Aldous/.test(sent)); assert.ok(!/please /.test(sent)); assert.ok(!/engine/i.test(sent), 'the house said this word stays')
  assert.ok(/blue boat/.test(sent))
}, { home: ['ENGINE'] }))
test('until somebody has looked whether it is private, it stays at home', () => open(async ({ it, round }) => {
  const got = await round({ ask: async () => { throw new Error('no model today') } })
  assert.equal(got.sent, 0); assert.equal(got.home, 4); assert.ok(!/blue boat|engine|Aldous/i.test(JSON.stringify(it.calls))); assert.equal(it.screens.size, 2)
}))
test('an app that stands at home gets all of it, with the words', () => open(async ({ round, row }) => {
  assert.equal((await round()).sent, 4); assert.equal(row('T-4').values['In their words'], 'please Refund Mr Aldous')
}, { all: true }))
test('what people change there comes back: taken, let go, moved, done, and something new', () => open(async ({ it, round, row, state, store }) => {
  await round()
  const by = (number, values) => Object.assign(row(number), { by: 'Mara', values: { ...row(number).values, ...values } })
  by('T-1', { State: 'Moving' }); by('T-2', { State: 'Done' }); by('T-3', { State: 'Let go' }); it.tables.Work.rows.set('new1', { by: 'Mara', values: { Job: 'Buy rope', 'How far': 'Now' } })
  assert.equal((await round()).taken, 4)
  assert.deepEqual([state('T-1').state, state('T-1').who, state('T-2').state, state('T-3').state], ['moving', 'Mara', 'done', 'dropped'])
  assert.equal(row('T-3'), undefined, 'what was let go leaves the app')
  const made = store.one("select * from work where title = 'Buy rope'"); assert.equal(made.distance, 'now'); assert.equal(it.tables.Work.rows.get('new1').values.Number, made.id)
  assert.equal((await round()).taken, 0)
}))
test('an agent that says done has to show it: without a proof it is open again and hears why', () => open(async ({ it, house, round, row, state }) => {
  await round()
  const file = await agentFile(house, 'Builder', { get: it.get, run: async () => ({ stdout: 'https://quay.example/#/door/once' }) }), { url, headers } = JSON.parse(fs.readFileSync(file)).mcpServers['quay-work']
  assert.equal(fs.statSync(file).mode & 0o777, 0o600); assert.equal(it.keys[headers.Authorization.slice(7)], 'Builder'); assert.equal(url, 'https://quay.example/mcp')
  Object.assign(row('T-1'), { by: 'Builder' }).values.State = 'Done'; Object.assign(row('T-2'), { by: 'Builder' }).values = { ...row('T-2').values, State: 'Done', Proof: 'https://example.com/engine' }
  await round()
  assert.equal(state('T-1').state, 'new'); assert.equal(row('T-1').values.State, LABELS.new); assert.match(it.said[0][1], /^@Builder .*Proof/)
  assert.equal(state('T-2').state, 'done'); assert.equal(state('T-2').proof, 'https://example.com/engine')
}))
test('a screen a person changed is theirs; one of a part that is gone goes', () => open(async ({ it, round, store }) => {
  await round()
  const [, boats] = [...it.screens.keys()]; it.screens.set(boats, 'Boats: my own idea of it')
  await round({ force: true, think: async () => ({ parts: [{ ...PARTS.parts[0], screen: [{ show: 'work', of: 'open', as: 'grid' }] }, { name: 'Money', line: 'What comes in', screen: [] }] }) })
  assert.equal(it.screens.get(boats), 'Boats: my own idea of it')
  assert.deepEqual([...it.screens.values()].map((says) => says.split(':')[0]).sort(), ['Boats', 'Goals', 'Money', 'Now'])
}))
test('what the model answers is kept to what the app understands', () => {
  const parts = partsFrom({ parts: [{ name: 'Lost things', screen: [] }, { name: 'Boats, and engines', icon: 'Nope', line: 'x', screen: [{ show: 'work', of: ['lost', 'you', 'moving'], as: 'cards' }, { show: 'work', of: ['lost', 'you', 'moving'], as: 'queue' }, { show: 'script', of: 'x' }] }, { name: 'Boats and engines', screen: [] }] })
  assert.equal(parts.length, 1); assert.equal(parts[0].icon, undefined)
  assert.equal(sentence(parts[0]), 'Boats & engines: open work in Boats & engines as a list')
})
test('a command that prints no way in says so', async () => { await assert.rejects(linkFor({ app: { link: ['x'] } }, undefined, async () => ({ stdout: 'nothing' })), /no way in/); await assert.rejects(linkFor({}), /no app yet/) })
