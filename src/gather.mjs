// One round: read every source, keep what was found, join, and work out where everything stands. It writes only to the house's own
// database. A source that fails is said, and nothing is called lost because of what a broken source did not say.
import { SOURCES } from './sources.mjs'
import { each, fold, readChat, readerOf } from './read.mjs'
import { check } from './check.mjs'
import { askAll, near, sameQuestion } from './join.mjs'
import { mark } from './store.mjs'
import { QUIET, standing } from './state.mjs'
import { savedChats } from './talk.mjs'

export async function gather(store, house, { now = Date.now(), ask, most = 60, say = () => {} } = {}) {
  const at = new Date(now).toISOString(), began = Date.now(), report = { sources: {}, made: 0, joined: 0, finished: 0, faults: [] }
  const plain = house.sources.filter((one) => one.kind !== 'saved-chats'), found = await each(plain, 8, (one) => SOURCES[one.kind](one, { now, folder: house.folder }))
  found.forEach(({ value, error }, n) => { const { id } = plain[n]; if (error) { report.sources[id] = { fault: error }; report.faults.push(`${id}: ${error}`); return } report.sources[id] = { places: value.length }; putPlaces(store, id, plain[n].as ? value.map((place) => ({ ...place, facts: { ...plain[n].as, ...place.facts } })) : value, at) })
  say(`read ${plain.length} sources`)

  // Chats, newest first, a number each round: the first rounds work through the past, later ones only see what changed.
  const reader = ask ?? (house.reader === false ? null : readerOf(house))
  for (const one of reader ? house.sources.filter((source) => source.kind === 'saved-chats') : []) {
    try {
      const memo = { had: (ref, is) => store.kept('spoke', ref, mark(is)), keep: (ref, is, by) => { if (store.kept('spoke', ref, mark(is)) === undefined) store.keep('spoke', ref, mark(is), by, at) } }
      const all = await savedChats(one, { now, memo }), stale = all.filter((chat) => store.one("select mark from kept where what = 'seen' and ref = ?", chat.ref)?.mark !== mark(chat.updated)), lot = stale.slice(0, most)
      const read = await each(lot, one.at_once ?? 8, async (chat) => { const got = await readChat(store, house, reader, chat, at); if (!got.empty) putChat(store, one, chat, got, at); store.keep('seen', chat.ref, mark(chat.updated), { about: got.about }, at); return got })
      const bad = read.filter((got) => got.error)
      report.sources[one.id] = { chats: all.length, read: lot.length - bad.length, waiting: stale.length - lot.length + bad.length }
      if (bad.length) report.faults.push(`${one.id}: ${bad.length} chats could not be read (${bad[0].error})`)
      say(`read ${lot.length - bad.length} chats, ${stale.length - lot.length + bad.length} to go`)
    } catch (error) { report.sources[one.id] = { fault: error.message }; report.faults.push(`${one.id}: ${error.message}`) }
  }

  report.made = makeWork(store, at)
  if (reader) {
    const same = await joinUp(store, reader, at), loose = worksOpen(store).filter((work) => !work.said_who && !store.one("select 1 from place where work = ? and state in ('open', 'running', 'needs-you')", work.id))
    const seen = await check(store, house, loose, ask ?? readerOf(house, 'thinker'), each, { now, at, say })
    Object.assign(report, { joined: same.joined, finished: seen.done, dropped: seen.dropped }); report.faults.push(...same.faults, ...seen.faults)
  }
  report.took = Date.now() - began
  store.run('insert or replace into run values (?,?,?)', at, report.took, JSON.stringify(report))
  return report
}

function putPlaces(store, source, places, at) {
  store.inOne(() => {
    const put = store.db.prepare(`insert into place (source, ref, title, url, state, moved_at, asked_at, seen_at, facts) values (?,?,?,?,?,?,?,?,?)
      on conflict (source, ref) do update set title = excluded.title, url = excluded.url, state = excluded.state, moved_at = excluded.moved_at, asked_at = coalesce(place.asked_at, excluded.asked_at), seen_at = excluded.seen_at, facts = excluded.facts`)
    for (const one of places) put.run(source, one.ref, one.title, one.url ?? null, one.state, one.moved_at ?? null, one.asked_at ?? null, at, JSON.stringify({ ...one.facts, ...(one.make ? { make: true } : {}) }))
    // A list that no longer names a thing has let it go. Chats only age out of the window, so they are left as they were.
    store.run("update place set state = 'closed', moved_at = coalesce(moved_at, ?) where source = ? and seen_at < ? and state = 'open' and json_extract(facts, '$.make')", at, source, at)
  })
}
/** What one chat left undone. Read again later, an entry it no longer lists was finished in the chat. */
function putChat(store, source, chat, { left }, at) {
  store.inOne(() => {
    const had = store.all('select ref, title from place where source = ? and ref like ?', source.id, `${chat.ref}#%`), here = new Set()
    for (const one of left) {
      const ref = had.find((old) => fold(old.title) === fold(one.title))?.ref ?? `${chat.ref}#${mark(one.quote).slice(0, 6)}`, asked = /^\d{4}-\d\d-\d\d \d\d:\d\d/.test(one.asked ?? '') ? new Date(`${one.asked.slice(0, 10)}T${one.asked.slice(11, 16)}Z`).toISOString() : chat.made
      here.add(ref)
      store.run(`insert into place (source, ref, title, url, state, moved_at, asked_at, seen_at, facts) values (?,?,?,?,'left',?,?,?,?) on conflict (source, ref) do update set title = excluded.title, state = 'left', moved_at = excluded.moved_at, seen_at = excluded.seen_at, facts = excluded.facts`,
        source.id, ref, one.title, source.link ? source.link.replace('{id}', encodeURIComponent(chat.ref)) : null, chat.updated, asked, at,
        JSON.stringify({ make: true, chat: chat.title, chat_ref: chat.ref, project: chat.project, quote: one.quote, left: one.left, distance: one.distance, kind: one.kind, needs_person: one.needs_person === true, goal: Number(one.goal) || null }))
    }
    for (const old of had) if (!here.has(old.ref)) store.run("update place set state = 'done', moved_at = ?, seen_at = ? where source = ? and ref = ? and state = 'left'", chat.updated, at, source.id, old.ref)
  })
}
function makeWork(store, at) {
  const fresh = store.all("select * from place where work is null and json_extract(facts, '$.make') and state not in ('done', 'closed', 'merged')")
  store.inOne(() => { for (const one of fresh) {
    const facts = JSON.parse(one.facts), id = store.nextId(), kinds = ['job', 'goal', 'idea'], far = ['now', 'month', 'year', 'ten', 'hundred']
    store.run('insert into work (id, title, kind, distance, goal, quote, left_over, project, who, asked_at, made_at, about) values (?,?,?,?,?,?,?,?,?,?,?,?)', id, one.title, kinds.includes(facts.kind) ? facts.kind : 'job', far.includes(facts.distance) ? facts.distance : facts.step ? 'now' : 'month',
      facts.goal ? String(facts.goal) : null, facts.quote ?? null, facts.left ?? facts.today ?? null, facts.project ?? facts.repo ?? null, facts.who ?? null, one.asked_at ?? one.moved_at ?? at, at, facts.counts ?? null)
    store.run('update place set work = ? where source = ? and ref = ?', id, one.source, one.ref)
  } })
  return fresh.length
}

const worksOpen = (store) => store.all("select * from work where joined is null and ended_at is null and coalesce(said_state, '') not in ('done', 'dropped')")
async function joinUp(store, ask, at) {
  let joined = 0
  // Older first, so a new find joins what is there and names stay as people know them.
  const open = worksOpen(store).sort((a, z) => Number(a.id.slice(2)) - Number(z.id.slice(2))), split = new Set(store.all("select ref from kept where what = 'apart'").map((one) => one.ref)), pairs = []
  open.forEach((work, n) => { const some = near(work.title, open.slice(0, n).filter((one) => !split.has(`${work.id} ${one.id}`)), 5, 0.3); if (some.length) pairs.push({ work, near: some }) })
  const same = await askAll(store, 'same', pairs, sameQuestion, 'same', ask, each, at)
  store.inOne(() => { for (const [id, into] of same.said) if (into && joinWork(store, id, into, at, 'reader')) joined++ })
  return { joined, faults: same.faults.map((one) => `joining: ${one}`) }
}
export function joinWork(store, id, into, at, by) {
  let end = into; for (let n = 0; n < 9; n++) { const next = store.one('select joined from work where id = ?', end)?.joined; if (!next) break; end = next }
  if (end === id || !store.one('select 1 from work where id = ? and joined is null', id)) return false
  store.run('update work set joined = ? where id = ?', end, id); store.run('update place set work = ? where work = ?', end, id)
  store.log(at, end, 'joined', by, id)
  return true
}

/** Everything that is open or lately done, with where it stands, worked out now. */
export function board(store, house, { now = Date.now() } = {}) {
  const quiet = { ...QUIET, ...house.quiet }, by = new Map(), chats = new Map(store.all("select ref, state, moved_at, url, title, facts from place where work is null and state in ('running', 'needs-you', 'quiet')").map((one) => [one.ref, one]))
  const shows = new Map(store.all("select work, line from log where what in ('done', 'dropped') and by = 'reader' order by at").map((one) => [one.work, one.line]))
  for (const one of store.all('select * from place where work is not null')) { const facts = JSON.parse(one.facts); by.set(one.work, [...(by.get(one.work) ?? []), { ...one, facts }]) }
  return store.all('select * from work where joined is null').map((work) => {
    const places = by.get(work.id) ?? [], live = places.flatMap((one) => { const chat = chats.get(one.facts.chat_ref); return chat && chat.state !== 'quiet' ? [{ source: 'chat', ref: chat.ref, title: chat.title, url: chat.url, state: chat.state, moved_at: chat.moved_at, facts: {} }] : [] })
    const stands = standing({ ...work, needs_person: places.some((one) => one.facts.needs_person) }, [...places, ...live], { now, quiet })
    return { id: work.id, title: work.said_title ?? work.title, kind: work.kind, goal: work.said_goal ?? work.goal, project: work.project, who: work.said_who ?? work.who, by: work.said_by, quote: work.quote, left: work.left_over, about: work.about, asked: work.asked_at, proof: work.proof, ended: work.ended_at ?? (work.said_state === 'done' ? work.said_at : null), step: places.some((one) => one.facts.step), yours: work.yours, shows: work.ended_as ? shows.get(work.id)?.replace(/^\S+: /, '') : null, checked: work.checked_at, times: new Set(places.map((one) => one.facts.chat_ref).filter(Boolean)).size,
      ...stands, days: Math.round(stands.days * 10) / 10, places: [...places, ...live].map(({ source, ref, title, url, state, moved_at, facts }) => ({ source, ref, title: facts.chat ?? title, url, state, moved: moved_at })) }
  })
}
