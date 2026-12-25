// The house's own app: a Business OS that Task OS fills, gives its screens and keeps in step. People sign in to it, agents come in by the same
// door this does (MCP over one POST), and what either of them changes there comes back here.
// V2 hardens sync with fail-closed `privacyDecision`, opaque private dependency labels, transactional `sync_outbox` + rolling hourly `sync_budget`
// (<=25 rows per call, <=400 deeds/hour, configurable per-round change cap), `once` idempotency keys, Priority/Score/Waits for/Held until/Due fields,
// and atomic claim conflict handling when taking work from the app.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { board } from './gather.mjs'
import { road } from './guess.mjs'
import { privacyDecision, safeDependencyLabel } from './privacy.mjs'
import { readerOf } from './read.mjs'
import { findWork, verbs } from './say.mjs'
import { DISTANCES, DISTANCE_WORDS } from './state.mjs'
import { mark } from './store.mjs'
import { BACK, COLUMNS, FRONT, isPrivate, LABELS, OVER, partOf, partsNow, PRIORITY_CHOICES, REST, sentence, sortPrivate, sortWork } from './screens.mjs'

const ME = 'Task OS', LOT = 25, HOURLY_DEEDS = 400
/** Every agent that comes in may do these by itself; what costs, what goes to a customer and who works here waits for a person. */
const MAY = { rows: 'alone', pages: 'alone', talk: 'alone' }, KEEPER = { ...MAY, setup: 'alone', delete: 'alone' }

// ---------------------------------------------------------------- sync budget & outbox
const hourWindow = (now) => new Date(now).toISOString().slice(0, 13)

/** Transactionally reserve budget for one Business OS mutation. Retries of an already-applied idempotency hash cost zero deeds. */
export function reserveBudget(store, { now = Date.now(), changes = 1, deeds = 1, maxDeedsPerHour = HOURLY_DEEDS, roundUsed = { changes: 0 }, maxChangesPerRound = Infinity } = {}) {
  if (roundUsed.changes + changes > maxChangesPerRound) return { ok: false, why: 'round-change-limit' }
  const win = hourWindow(now)
  let ok = false
  store.inOne(() => {
    const cur = store.one('select changes, deeds from sync_budget where window_start = ?', win) ?? { changes: 0, deeds: 0 }
    if (cur.deeds + deeds <= maxDeedsPerHour) {
      store.run('insert or replace into sync_budget (window_start, changes, deeds) values (?,?,?)', win, cur.changes + changes, cur.deeds + deeds)
      ok = true
    }
  })
  if (ok) roundUsed.changes += changes
  return ok ? { ok: true } : { ok: false, why: 'hourly-deed-limit' }
}

export function enqueueOutbox(store, { entity, entityId, payload, now }) {
  const desiredHash = mark(payload), at = new Date(now).toISOString()
  // Only skip if the MOST RECENT transition for this entity already sent this exact desiredHash.
  // A state flip P1 -> P0 -> P1 supersedes the older P1 entry so the return to P1 is still sent.
  const latest = store.one('select id, desired_hash, status from sync_outbox where entity = ? and entity_id = ? order by next_at desc, rowid desc limit 1', entity, entityId)
  if (latest && latest.desired_hash === desiredHash && latest.status === 'sent') return { id: latest.id, desiredHash, alreadySent: true }
  const id = `${entity}:${entityId}:${desiredHash.slice(0, 8)}`
  store.inOne(() => {
    store.run("update sync_outbox set status = 'superseded' where entity = ? and entity_id = ? and desired_hash <> ? and status = 'sent'", entity, entityId, desiredHash)
    store.run(
      "insert or replace into sync_outbox (id, entity, entity_id, desired_hash, payload, status, attempts, next_at, app_version) values (?,?,?,?,?,'queued',coalesce((select attempts from sync_outbox where id = ?), 0),?,'v2')",
      id, entity, entityId, desiredHash, JSON.stringify(payload), id, at,
    )
  })
  return { id, desiredHash, alreadySent: false }
}

export function markOutboxSent(store, ids) {
  if (!ids.length) return
  store.inOne(() => {
    const stmt = store.db.prepare("update sync_outbox set status = 'sent', attempts = attempts + 1 where id = ?")
    for (const id of ids) stmt.run(id)
  })
}

// ---------------------------------------------------------------- the ways in
const keyFile = (house) => path.join(house.folder, 'app-key.json')
const keyOf = (house) => (fs.existsSync(keyFile(house)) ? JSON.parse(fs.readFileSync(keyFile(house), 'utf8')) : null)
/** A way in for a person: the house says which command prints one (`app.link`). It works once. */
export async function linkFor(house, who, run = promisify(execFile)) {
  const [command, ...args] = house.app?.link ?? []
  if (!command) throw new Error('This house has no app yet (docs/APP.md)')
  const { stdout } = await run(command, who ? [...args, who] : args, { timeout: 60_000 }), link = /https?:\/\/\S+#\/door\/[\w-]+/.exec(stdout)?.[0]
  if (!link) throw new Error('The command in app.link printed no way in')
  return link
}
/** In as the owner, for as long as `what` takes, and out again. */
async function asOwner(link, what, { person, get = fetch } = {}) {
  const [address, token] = link.split('/#/door/'), post = (at, body, cookie) => get(`${address}/api${at}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: address, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) })
  const good = async (answer) => { const body = await answer.json().catch(() => ({})); if (!answer.ok) throw new Error(`${address}: ${body.why ?? answer.status}`); return body }
  const door = await post('/door', { link: token, ...(person ? { name: person } : {}) }), { who } = await good(door), cookie = door.headers.get('set-cookie').split(';')[0]
  try {
    const { held } = await good(await get(`${address}/api/all`, { headers: { cookie } }))
    const change = async (of, some) => some.length && good(await post('/changes', { changes: some.map(({ was = null, now }) => ({ id: randomUUID(), of, item: now.id, was, now, by: who, at: Date.now() })) }, cookie))
    return await what({ address, who, held, change, key: async (agent) => (await good(await post('/keys', { agent, name: ME }, cookie))).key })
  } finally { await post('/door/leave', {}, cookie).catch(() => {}) }
}
/** One agent more in the house, or the one of that name again, with a key of its own. */
export const letIn = (link, { name, may = MAY, role = 'Agent', person, get }) => asOwner(link, async ({ address, who, held, change, key }) => {
  const had = held.person.find((one) => one.agent && one.name === name && !one.left), now = { id: randomUUID(), role, team: '', email: '', icon: 'Bot:action', boss: who, ...had, name, agent: true, access: 'member', may }
  await change('person', [{ was: had, now }])
  return { address, agent: now.id, name, key: await key(now.id) }
}, { person, get })
/** Another agent's way in, as a settings file its program takes (`claude --mcp-config <file>`). The key is in the file and nowhere else. */
export async function agentFile(house, name, { run, get } = {}) {
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,59}$/u.test(name ?? '') || name === ME) throw new Error('Say what the agent is called: letters, figures and spaces')
  const { address, key } = await letIn(await linkFor(house, undefined, run), { name, get }), file = path.join(house.folder, 'agents', `${name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-')}.json`)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { [`${house.id}-work`]: { type: 'http', url: `${address}/mcp`, headers: { Authorization: `Bearer ${key}` } } } }, null, 2) + '\n', { mode: 0o600 })
  return file
}
/** What the app can do for an agent. An answer that says no is an error here. */
export function door({ address, key }, get = fetch) {
  let n = 0
  return async (name, given = {}) => {
    const answer = await get(`${address}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: given } }), signal: AbortSignal.timeout(60_000) })
    if (answer.status === 401) throw Object.assign(new Error('the app does not know this key'), { key: true })
    const { result, error } = await answer.json().catch(() => ({ error: { message: `answered ${answer.status}` } })), text = result?.content?.[0]?.text ?? ''
    if (error || result?.isError) throw new Error(`${name}: ${(error?.message ?? text).slice(0, 300)}`)
    return text
  }
}

// ---------------------------------------------------------------- one round
export async function appRound(store, house, { now = Date.now(), ask = readerOf(house), think = readerOf(house, 'thinker'), run, get, force = false, maxChanges = house.app?.max_changes_per_round ?? 250, maxDeedsPerHour = house.app?.max_deeds_per_hour ?? HOURLY_DEEDS } = {}) {
  const at = new Date(now).toISOString(), report = { sent: 0, queued: 0, taken: 0, home: 0, screens: 0, faults: [] }
  const budget = { now, maxDeedsPerHour, roundUsed: { changes: 0 }, maxChangesPerRound: maxChanges }
  let key = keyOf(house)
  const enter = async () => { key = await letIn(await linkFor(house, undefined, run), { name: ME, may: KEEPER, role: 'Keeps the work true', person: house.people?.[0], get }); fs.writeFileSync(keyFile(house), JSON.stringify(key) + '\n', { mode: 0o600 }) }
  if (!key) await enter()
  let call = door(key, get), look
  try { look = await call('look') } catch (error) { if (!error.key) throw error; await enter(); call = door(key, get); look = await call('look') }
  // What was sent is remembered for this app alone: another one in its place starts empty.
  const memo = { get: (ref) => store.kept('app', ref, key.agent), put: (ref, value) => store.keep('app', ref, key.agent, value, at), drop: (ref) => store.run("delete from kept where what = 'app' and ref = ?", ref), all: () => store.all("select ref, answer from kept where what = 'app' and mark = ?", key.agent).map((one) => [one.ref, JSON.parse(one.answer)]) }
  const people = [...look.matchAll(/^(.+?), .*\(person\/([\w-]+)\)$/gm)].map(([line, name]) => ({ name, agent: /, an agent\b/.test(line) }))

  if (memo.get('laid')) report.taken = await takeBack(store, house, call, memo, people, { now, report })
  const all = board(store, house, { now }), open = all.filter((one) => !OVER.includes(one.state)), everything = house.app.all === true
  const goals = road(store, house, all).map((goal) => ({ ...goal, id: `G-${goal.n}`, left: goal.guesses.at(-1)?.faster }))
  if (!everything) report.faults.push(...await sortPrivate(store, house, [...goals, ...open], ask, now))

  // Fail-closed privacy fence applied uniformly to every goal and open piece of work.
  const decisions = new Map()
  for (const item of [...goals, ...open]) {
    decisions.set(item.id, privacyDecision(item, house, { store, address: key.address, isPrivateCheck: (one) => isPrivate(store, one) }))
  }
  const home = new Set([...decisions].filter(([, d]) => !d.allow).map(([id]) => id))
  const shown = open.filter((one) => !home.has(one.id))

  const parts = await partsNow(store, house, shown, think, { now, force })
  report.faults.push(...await sortWork(store, house, shown, parts, ask, now))
  report.home = open.length - shown.length
  await clear(store, call, parts, memo, budget)
  await lay(store, call, house, parts, memo, look, budget)
  await send(store, house, call, memo, parts, all, goals.filter((goal) => !home.has(goal.id)), home, decisions, people, report, budget, key.address)
  const made = await screens(store, call, parts, memo, report, budget)
  // The kit shows what an agent made to the owners alone until one of them opens it. The owner asked for these.
  if (made.size) await asOwner(await linkFor(house, undefined, run), ({ held, change }) => change('screen', held.screen.filter((one) => made.has(one.id)).map((was) => { const { draft, ...now } = was; return { was, now: { ...now, icon: made.get(was.id) ?? was.icon } } })), { get })
  return { address: key.address, ...report }
}

/** The tables. A Business OS opens with an empty list of tasks: that becomes the work, so its own pages (Home, "my work") speak of it too. */
async function lay(store, call, house, parts, memo, look, budget) {
  const far = DISTANCES.map((one) => DISTANCE_WORDS[one]), columns = COLUMNS.map((one) => one.join(':')), choice = parts.map((part, n) => `${part.name}:${['action', 'info', 'warn', 'neutral'][n % 4]}`).concat(`${REST}:neutral`), is = mark(['v2', columns, choice, PRIORITY_CHOICES]), had = memo.get('laid')
  if (had?.is === is) return
  const tables = Object.fromEntries([...look.matchAll(/^(.+?): (\d+) rows?\..*\(table\/([\w-]+)\)$/gm)].map(([, name, rows, id]) => [name, { rows: Number(rows), id }]))
  const states = { name: 'State', type: 'choice', choices: columns }, part = { name: 'Part', type: 'choice', choices: choice }
  const priority = { name: 'Priority', type: 'choice', choices: PRIORITY_CHOICES }
  const v2ExtraFields = [priority, { name: 'Score', type: 'number' }, { name: 'Waits for', type: 'text' }, { name: 'Held until', type: 'date' }, { name: 'Due', type: 'date', deadline: true }]
  if (!tables.Goals) {
    if (!reserveBudget(store, { ...budget, changes: 1, deeds: 1 }).ok) return
    await call('set_up', { tables: [{ name: 'Goals', one: 'Goal', icon: 'Target:action', fields: [{ name: 'Goal', type: 'text' }, { name: 'How far', type: 'choice', choices: far }, ...['Days off', 'Jobs', 'Done', 'Lost'].map((name) => ({ name, type: 'number' })), { name: 'Compression', type: 'text' }, { name: 'What would speed it up', type: 'long' }], views: [{ name: 'All goals', as: 'grid' }] }] })
  }
  if (tables.Work) {
    if (!reserveBudget(store, { ...budget, changes: 1, deeds: 1 }).ok) return
    await call('set_up', { tables: [{ table: 'Work', fields: [states, part, ...v2ExtraFields] }] })
  } else {
    if (!reserveBudget(store, { ...budget, changes: 2, deeds: 2 }).ok) return
    const old = tables.Tasks?.rows === 0 ? await call('open', { what: `table/${tables.Tasks.id}` }) : null, there = old ? [...old.matchAll(/^- (.+?) \(/gm)].map(([, name]) => name) : []
    const open = [{ field: 'State', is: 'not', value: [LABELS.done, LABELS.dropped] }], job = { name: 'Job', type: 'text' }
    await call('set_up', { tables: [{ ...(old ? { table: `table/${tables.Tasks.id}` } : {}), name: 'Work', one: 'Job', icon: 'ListChecks:action', use: 'tasks',
      fields: [there.includes('Task') ? { was: 'Task', ...job } : job, states, priority, { name: 'Score', type: 'number' }, { name: 'Who', type: 'person' }, part, { name: 'How far', type: 'choice', choices: far }, { name: 'Goal', type: 'link', to: 'Goals' }, { name: 'Waits for', type: 'text' }, { name: 'Still missing', type: 'long' }, ...(house.app.all ? [{ name: 'In their words', type: 'long' }] : []), { name: 'Asked', type: 'date' }, { name: 'Last moved', type: 'date' }, { name: 'Due', type: 'date', deadline: true }, { name: 'Held until', type: 'date' }, { name: 'Proof', type: 'url' }, { name: 'Where it stands', type: 'url' }, { name: 'Number', type: 'text' }],
      drop: ['Part of'].filter((name) => there.includes(name)), views: [{ name: 'Open', as: 'grid', where: open, sort: ['-Score', '-Last moved'] }, { name: 'By part', as: 'board', group: 'Part', where: open }, { name: 'When it was asked', as: 'calendar', date: 'Asked', where: open }] }] })
    await call('write_page', { title: 'How work goes here', words: HOW })
  }
  memo.put('laid', { is })
}
const HOW = `Nobody keeps this list. Task OS reads the chats, GitHub and the plans every quarter of an hour, links references deterministically, scores urgency across five horizons, and writes it here.
# What the words mean
- **${LABELS.you}**: it stops until a person does something only a person can.
- **${LABELS.review}**: an agent claimed done, awaiting proof confirmation.
- **${LABELS.blocked}**: waits on another open piece of work.
- **${LABELS.lost}**: somebody asked for it, and nothing is carrying it.
- **${LABELS.new}**: planned, or asked for recently.
- **${LABELS.triage}**: low-confidence ask or idea waiting for a quick look.
- **${LABELS.quiet}**: carried, and nobody has touched it for too long.
- **${LABELS.moving}**: held by a live agent claim or running chat.
# When you take something
1. Press ${LABELS.moving}, or put yourself in Who: it claims the work atomically. If another agent holds a live claim, the claim is refused and explained in a comment.
2. When it is finished, put a real link, merged PR, commit or file in Proof and set State to ${LABELS.done}. An agent without valid proof finds it open or in ${LABELS.review}.
3. Not wanted any more: set State to ${LABELS.dropped}. Not now: ${LABELS.later}.
4. Something new: add a row. It gets its number by itself.
! info Lock | What names a customer, a private person or a fenced word stays at home and is not shown here.`

/** What the app holds for one piece of work. Never serializes quotes to cloud destinations; masks private blockers. */
export function rowOf(store, house, one, parts, goals, people, { homeIds = new Set(), stripQuote = true } = {}) {
  const link = one.places.map((had) => had.url).find((url) => /^https:\/\/github\.com\//.test(url ?? '')) ?? (house.app?.page ? `${house.app.page}/#/${house.id}/${one.id}` : null), goal = goals.get(String(one.goal))
  const waits = (one.blockedBy ?? []).length ? one.blockedBy.map((dep) => safeDependencyLabel(dep, homeIds)).join('; ').slice(0, 200) : null
  return {
    Job: one.title,
    State: LABELS[one.state] ?? LABELS.new,
    Priority: one.priority ?? null,
    Score: one.score != null ? Math.round(one.score * 10) / 10 : null,
    Part: partOf(store, one, parts) ?? REST,
    'How far': DISTANCE_WORDS[one.distance],
    Goal: goal ? `row/${goal}` : null,
    Who: people.some((had) => had.name === one.who) ? one.who : null,
    'Waits for': waits,
    'Still missing': one.left ?? null,
    ...(!stripQuote && house.app?.all ? { 'In their words': one.quote ?? null } : {}),
    Asked: one.asked?.slice(0, 10) ?? null,
    'Last moved': one.moved?.slice(0, 10) ?? null,
    Due: one.due?.slice(0, 10) ?? null,
    'Held until': one.claim?.until?.slice(0, 10) ?? null,
    Proof: /^https?:\/\//.test(one.proof ?? '') ? one.proof : null,
    'Where it stands': link,
    Number: one.id,
  }
}

async function put(store, call, memo, table, some, budget, report) {
  let sentCount = 0
  for (let from = 0; from < some.length; from += LOT) {
    const rawLot = some.slice(from, from + LOT)
    // Enqueue into transactional outbox first; skip entries whose exact desired hash was already sent.
    const queued = []
    for (const item of rawLot) {
      const payload = item.row ? { row: `row/${item.row}`, values: changed(item.values, item.sent) } : { values: Object.fromEntries(Object.entries(item.values).filter(([, value]) => value !== null && value !== undefined)), again: true }
      const entry = enqueueOutbox(store, { entity: table, entityId: item.ref, payload, now: budget.now })
      if (!entry.alreadySent) queued.push({ ...item, payload, outboxId: entry.id })
    }
    if (!queued.length) continue
    // Trim lot to remaining per-round change cap if needed so overflow stays queued for the next round.
    const room = Math.max(0, budget.maxChangesPerRound - budget.roundUsed.changes)
    const lot = queued.slice(0, Math.min(LOT, room))
    if (queued.length > lot.length) report.queued += queued.length - lot.length
    if (!lot.length) { report.queued += Math.max(0, some.length - from - queued.length); break }

    const res = reserveBudget(store, { ...budget, changes: lot.length, deeds: 1 })
    if (!res.ok) { report.queued += some.length - from; break }

    const once = `taskos-${table.toLowerCase()}-${mark(lot.map((x) => [x.ref, x.outboxId]))}`
    const text = await call('put_rows', { table, rows: lot.map((x) => x.payload), once })
    const ids = [...text.matchAll(/^(?:Made|Changed) row\/([\w-]+)/gm)].map(([, id]) => id)
    if (ids.length !== lot.length) throw new Error(`${table}: ${lot.length} rows were sent and ${ids.length} answered`)
    lot.forEach(({ ref, values }, n) => memo.put(ref, { row: ids[n], sent: values }))
    markOutboxSent(store, lot.map((x) => x.outboxId))
    sentCount += lot.length
  }
  return sentCount
}
const VOLATILE_SYNC_FIELDS = new Set(['Score'])
const changed = (values, sent = {}) => Object.fromEntries(Object.entries(values).filter(([key, value]) => (value ?? null) !== (sent[key] ?? null)).map(([key, value]) => [key, value ?? '']))
const hasMaterialChange = (values, sent = {}) => Object.keys(changed(values, sent)).some((key) => !VOLATILE_SYNC_FIELDS.has(key))

async function send(store, house, call, memo, parts, all, aims, home, decisions, people, report, budget, address) {
  const goals = aims.map((goal) => ({ ref: goal.id, values: { Goal: goal.title, 'How far': DISTANCE_WORDS[goal.distance], 'Days off': goal.guesses.at(-1) ? Math.round(goal.guesses.at(-1).days) : null, Jobs: goal.of, Done: goal.done, Lost: goal.lost, Compression: goal.compression?.text ?? null, 'What would speed it up': goal.left ?? null } }))
  const due = (some) => some.flatMap((one) => { const had = memo.get(one.ref); return had && !hasMaterialChange(one.values, had.sent) ? [] : [{ ...one, ...had }].map((each) => ({ ...each, values: one.values })) })
  await put(store, call, memo, 'Goals', due(goals), budget, report)
  const rows = new Map(goals.map((goal) => [goal.ref.slice(2), memo.get(goal.ref)?.row]).filter(([, r]) => r)), here = new Set(), some = []
  for (const one of all) {
    const had = memo.get(one.id)
    // Re-check fail-closed privacy decision on every row (including done rows).
    const dec = decisions.get(one.id) ?? privacyDecision(one, house, { store, address, isPrivateCheck: (item) => isPrivate(store, item) })
    if (!dec.allow || home.has(one.id) || one.state === 'dropped' || (one.state === 'done' && !had)) continue
    const values = one.state === 'done' ? { ...had.sent, State: LABELS.done, Proof: /^https?:\/\//.test(one.proof ?? '') ? one.proof : had.sent.Proof } : rowOf(store, house, one, parts, rows, people, { homeIds: home, stripQuote: dec.stripQuote })
    here.add(one.id); some.push({ ref: one.id, values })
  }
  report.sent = await put(store, call, memo, 'Work', due(some), budget, report)
  const gone = memo.all().filter(([ref]) => /^[TG]-\d+$/.test(ref) && !here.has(ref) && !goals.some((goal) => goal.ref === ref))
  for (let from = 0; from < gone.length; from += LOT) {
    const lot = gone.slice(from, from + LOT)
    if (!reserveBudget(store, { ...budget, changes: lot.length, deeds: 1 }).ok) { report.queued += gone.length - from; break }
    await call('remove', { what: lot.map(([, one]) => `row/${one.row}`) }).catch((error) => { if (!/no .*row|gone|There is/i.test(error.message)) throw error })
    for (const [ref] of lot) memo.drop(ref)
  }
}

/** What people and agents changed there since the last round. Claims and proofs are enforced identically here as on MCP/CLI. */
async function takeBack(store, house, call, memo, people, { now, report }) {
  const stateOf = Object.fromEntries(Object.entries(LABELS).map(([state, label]) => [label, state])), farOf = Object.fromEntries(DISTANCES.map((one) => [DISTANCE_WORDS[one], one])), known = new Map(memo.all().filter(([ref]) => /^T-\d+$/.test(ref)).map(([ref, one]) => [one.row, { ref, ...one }]))
  let taken = 0
  for (let from = 0; ; from += 200) {
    const text = await call('rows', { table: 'Work', show: ['Number', 'State', 'How far', 'Who'], most: 200, from }), lines = text.split('\n').filter((line) => line.startsWith('row/'))
    for (const line of lines) {
      const cells = line.split(' | '), [number, state, far, who] = cells.slice(-4).map((cell) => cell.trim()), row = cells[0].slice(4), had = known.get(row), sent = had?.sent ?? {}
      const same = had && state === (sent.State ?? '') && far === (sent['How far'] ?? '') && who === (sent.Who ?? '')
      if (same || (!had && /^T-\d+$/.test(number))) continue
      const whole = await call('open', { what: `row/${row}` }), field = (name) => { const found = new RegExp(`^${name}: (.*)$`, 'm').exec(whole.split('\n## ')[0])?.[1]; return found && found !== '-' ? found : '' }
      const name = /^# (.*)$/m.exec(whole)?.[1] ?? '', last = /^- \d{4}-\d\d-\d\d \d\d:\d\d (.+?): /m.exec(whole.split('## What happened')[1] ?? '')?.[1], one = people.find((each) => each.name === last), isPerson = Boolean(one && !one.agent), by = `${last ?? 'somebody'}, in the app`, saidBy = { by, now, person: isPerson, house }
      try {
        if (!had) { const id = verbs.add(store, { ...saidBy, title: name.slice(0, 200), distance: farOf[far] ?? 'month', who: who || null, priority: field('Priority') || null }); memo.put(id, { row, sent: { Job: name, State: state, 'How far': far, Who: who } }); taken++; continue }
        const id = had.ref, told = stateOf[state], next = { ...sent, State: state, 'How far': far, Who: who || null }
        if (state !== sent.State) {
          if (told === 'done') verbs.done(store, { ...saidBy, id, proof: field('Proof') })
          else if (told === 'dropped') verbs.drop(store, { ...saidBy, id, why: `Let go by ${by}` })
          else if (told === 'later') verbs.later(store, { ...saidBy, id })
          else if (told === 'moving') { if (last && !who) verbs.take(store, { ...saidBy, id, who: last, run: last }) }
          else if (findWork(store, id).said_state || sent.State === LABELS.done) verbs.open(store, { ...saidBy, id })
        }
        if (far !== sent['How far'] && farOf[far]) verbs.move(store, { ...saidBy, id, distance: farOf[far] })
        if (who && who !== sent.Who) verbs.take(store, { ...saidBy, id, who, run: who })
        // What it holds now is what we know of it, so what we do not agree with is written over in this same round.
        memo.put(id, { row, sent: next }); taken++
      } catch (error) {
        memo.put(had.ref, { row, sent: { ...sent, State: state, 'How far': far, Who: who || null } })
        if (/^Show it/.test(error.message)) await call('say', { to: [`row/${row}`], words: `${last ? `@${last} ` : ''}This is open again: put the link that shows it in Proof, then set it to ${LABELS.done}.` })
        else if (/already held by|blocked by/.test(error.message)) await call('say', { to: [`row/${row}`], words: `${last ? `@${last} ` : ''}${error.message}` })
        else report.faults.push(`${had.ref} in the app: ${error.message}`)
      }
    }
    if (lines.length < 200) return taken
  }
}

/** How a screen reads now. One a person has changed is theirs: it is written again, or taken away, only while it still reads as we left it. */
const reads = async (call, id) => { const text = await call('open', { what: `screen/${id}` }).catch(() => ''); return text && mark(text.split('\nNow on it:')[0].split('\n').slice(1).join('\n')) }
/** The screens of parts that are gone go first, while the words on them still mean something. */
async function clear(store, call, parts, memo, budget) {
  const names = new Set([FRONT, ...parts, BACK].map((one) => `screen:${one.name}`))
  for (const [ref, had] of memo.all()) if (ref.startsWith('screen:') && !names.has(ref)) {
    if ((await reads(call, had.id)) === had.reads) {
      if (!reserveBudget(store, { ...budget, changes: 1, deeds: 1 }).ok) break
      await call('remove', { what: [`screen/${had.id}`] })
    }
    memo.drop(ref)
  }
}
async function screens(store, call, parts, memo, report, budget) {
  const made = new Map()
  for (const one of [FRONT, ...parts, BACK]) {
    const says = sentence(one), ref = `screen:${one.name}`, had = memo.get(ref)
    if (had?.says === says) continue
    if (had && (await reads(call, had.id)) !== had.reads) { memo.put(ref, { ...had, says }); continue }
    if (!reserveBudget(store, { ...budget, changes: 1, deeds: 1 }).ok) { report.queued++; break }
    const told = await call('screen', { says, top: true, ...(had ? { screen: `screen/${had.id}` } : {}) }), id = /screen\/([\w-]+)/.exec(told)?.[1], lost = /^Not understood, so not on it: (.*?)\. Say/m.exec(told)?.[1]
    if (lost) report.faults.push(`${one.name}: the app did not understand ${lost}`)
    memo.put(ref, { id, says, reads: await reads(call, id) }); report.screens++; made.set(id, one.icon && `${one.icon}:action`)
  }
  return made
}
