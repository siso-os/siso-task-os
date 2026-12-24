// What a person or an agent changes. One function for each verb; the command line, the page and the agent door all call these.
import { DISTANCES } from './state.mjs'
import { joinWork } from './gather.mjs'

const words = (text, most, what) => { const clean = String(text ?? '').replace(/\s+/g, ' ').trim(); if (!clean) throw new Error(`${what} is empty`); if (clean.length > most) throw new Error(`${what} is longer than ${most} letters`); return clean }
export function findWork(store, asked) {
  const id = /^\d+$/.test(String(asked)) ? `T-${asked}` : String(asked ?? '').toUpperCase(), had = store.one('select * from work where id = ?', id)
  if (!had) throw new Error(`There is no ${asked}`)
  return had.joined ? findWork(store, had.joined) : had
}
/** `by` is who says it: a person's name, or an agent's. An agent can't say a thing is done without showing it. */
export const verbs = {
  add(store, { title, distance = 'month', goal = null, who = null, quote = null, by, now }) {
    if (!DISTANCES.includes(distance)) throw new Error(`distance is one of ${DISTANCES.join(', ')}`)
    const id = store.nextId(), at = new Date(now ?? Date.now()).toISOString(), name = words(title, 200, 'The title')
    store.inOne(() => { store.run('insert into work (id, title, distance, goal, quote, who, asked_at, made_at) values (?,?,?,?,?,?,?,?)', id, name, distance, goal && String(goal), quote, who, at, at); store.run("insert into place (source, ref, work, title, state, moved_at, asked_at, seen_at) values ('typed', ?, ?, ?, 'left', ?, ?, ?)", id, id, name, at, at, at); store.log(at, id, 'added', by) })
    return id
  },
  done(store, { id, proof, by, person, now }) {
    if (!person && !proof) throw new Error('Show it: --proof with the link, commit or file that shows it is done')
    return said(store, id, 'done', by, now, proof, proof ? { proof } : {})
  },
  drop: (store, { id, why, by, now }) => said(store, id, 'dropped', by, now, words(why ?? 'not wanted', 300, 'Why')),
  later: (store, { id, by, now }) => said(store, id, 'later', by, now),
  open(store, { id, by, now }) { const had = findWork(store, id), at = new Date(now ?? Date.now()).toISOString(); store.run('update work set said_state = null, ended_at = null, ended_as = null, proof = null, said_at = ?, said_from = ? where id = ?', at, by, had.id); store.log(at, had.id, 'opened again', by); return had.id },
  take: (store, { id, who, by, now }) => change(store, id, { said_who: words(who ?? by, 60, 'Who') }, 'taken', by, now),
  move(store, { id, distance, by, now }) { if (!DISTANCES.includes(distance)) throw new Error(`distance is one of ${DISTANCES.join(', ')}`); return change(store, id, { said_distance: distance }, 'moved', by, now) },
  name: (store, { id, title, by, now }) => change(store, id, { said_title: words(title, 200, 'The title') }, 'named', by, now),
  join(store, { id, into, by, now }) { const a = findWork(store, id), b = findWork(store, into); if (a.id === b.id) throw new Error('That is one thing already'); store.inOne(() => joinWork(store, a.id, b.id, new Date(now ?? Date.now()).toISOString(), by)); return b.id },
  /** Takes the last thing that was joined to this one out again, and never joins those two again. */
  split(store, { id, by, now }) {
    const had = findWork(store, id), last = store.one("select line from log where work = ? and what = 'joined' order by at desc, rowid desc", had.id)?.line, at = new Date(now ?? Date.now()).toISOString()
    if (!last || store.one('select joined from work where id = ?', last)?.joined !== had.id) throw new Error(`Nothing was joined to ${had.id}`)
    store.inOne(() => {
      const work = store.one('select * from work where id = ?', last)
      store.run('update work set joined = null where id = ?', last)
      store.run("update place set work = ? where rowid = (select rowid from place where work = ? and title = ? limit 1)", last, had.id, work.title)
      for (const pair of [`${last} ${had.id}`, `${had.id} ${last}`]) store.keep('apart', pair, '-', true, at)
      store.log(at, had.id, 'split', by, last)
    })
    return last
  },
}
function change(store, id, fields, what, by, now, line = null) {
  const had = findWork(store, id), at = new Date(now ?? Date.now()).toISOString(), all = { ...fields, said_at: at, said_from: by }, keys = Object.keys(all)
  store.inOne(() => { store.run(`update work set ${keys.map((key) => `${key} = ?`).join(', ')} where id = ?`, ...keys.map((key) => all[key]), had.id); store.log(at, had.id, what, by, line) })
  return had.id
}
const said = (store, id, state, by, now, line, more = {}) => change(store, id, { said_state: state, ...more }, state, by, now, line)
