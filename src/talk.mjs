// What was said. A chat is { ref, title, project, made, updated, turns(person) }; a turn is what the person typed and the last answer to it.
// Three shapes of chat are read, each only ever read: Claude Code's own files (`form: "claude"`), folders with one file a day (`form: "days"`),
// and T3 Code's database (`live`), which has this morning's chats before any archive does.
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { home } from './house.mjs'
import { keeps } from './sources.mjs'

const DAY = 864e5, REST = 30 * 60_000, SHORT = 60
const T3 = '~/.t3/userdata/statev2.sqlite'
/** An answer worth keeping as a line that can show something was finished. The start and the end of a long one say most. */
const lineOf = (chat, at, text, link) => ({ ref: `${chat.ref}@${at.slice(0, 16)}`, chat: chat.ref, title: chat.title, at, text: text.length > 2400 ? `${text.slice(0, 1200)} … ${text.slice(-1200)}` : text, url: link ? link.replace('{id}', encodeURIComponent(chat.ref)) : null })
/** `never`: a chat with one of these words anywhere in it is not read at all, so what must stay on another machine never reaches a model. */
const fenced = (one) => { const never = one.never && new RegExp(one.never, 'iu'); return (text) => Boolean(never && never.test(text)) }

// ---- folders with one file a day, and an index of the chats
const dayParts = (folder, from = '') => (fs.existsSync(folder) ? fs.readdirSync(folder).filter((name) => /^\d{4}-\d\d-\d\d\.md$/.test(name) && name >= from).sort() : []).flatMap((file) => fs.readFileSync(path.join(folder, file), 'utf8').split(/^(?=#{2,3} \d\d:\d\dZ · )/m).slice(1).map((part) => { const end = part.indexOf('\n'), head = part.slice(0, end); return { head, at: `${file.slice(0, 10)}T${head.match(/\d\d:\d\d/)[0]}:00.000Z`, body: part.slice(end).replace(/<!--.*?-->/gs, '').trim() } }))
function dayChats(one, from) {
  const root = home(one.folder), index = path.join(root, 'index'), out = [], shut = fenced(one), read = (folder, since) => { const parts = dayParts(folder, since); return parts.some((part) => shut(part.body)) ? [] : parts }
  for (const file of fs.readdirSync(index).filter((name) => name.endsWith('.jsonl'))) for (const row of fs.readFileSync(path.join(index, file), 'utf8').split('\n')) {
    if (!row.trim()) continue
    const chat = JSON.parse(row), folder = path.join(root, chat.path)
    if (chat.updated < from) continue
    out.push({ ref: chat.thread, title: chat.title, project: chat.project, made: chat.created, updated: chat.updated, typed: chat.prompts > 0,
      turns(person) { const turns = [], mine = new RegExp(`· ${person}\\b`); for (const { head, at, body } of read(folder)) { if (head.startsWith('## ') && mine.test(head)) turns.push({ at: stamp(at), said: body }); else if (/· Agent\b/.test(head) && turns.length) turns.at(-1).answer = body } return turns },
      answers: () => read(folder, from.slice(0, 10)).filter(({ head }) => /· Agent\b/.test(head)).map(({ at, body }) => ({ at, text: body })) })
  }
  return out
}

// ---- Claude Code: one file a chat, one JSON object a line
const words = (content) => (typeof content === 'string' ? content : (content ?? []).filter((part) => part.type === 'text').map((part) => part.text).join('\n')).trim()
const stamp = (at) => `${at.slice(0, 10)} ${at.slice(11, 16)}Z`
function claudeChats(one, from) {
  const root = home(one.folder ?? '~/.claude/projects'), out = [], shut = fenced(one)
  for (const folder of fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())) for (const name of fs.readdirSync(path.join(root, folder.name)).filter((entry) => entry.endsWith('.jsonl'))) {
    const file = path.join(root, folder.name, name), when = fs.statSync(file).mtime.toISOString()
    if (when < from) continue
    const rows = fs.readFileSync(file, 'utf8').split('\n').filter((row) => /"type":"(user|assistant)"/.test(row)).flatMap((row) => { try { const at = JSON.parse(row); return at.isSidechain || at.isMeta || !at.timestamp ? [] : [at] } catch { return [] } })
    // A line that starts with "<" was put there by the program, not typed.
    const said = rows.flatMap((row) => { const text = words(row.message?.content); return text && !(row.type === 'user' && text.startsWith('<')) ? [{ who: row.type, at: row.timestamp, text }] : [] }), first = said.find((row) => row.who === 'user')
    if (!first || said.some((row) => shut(row.text))) continue
    out.push({ ref: name.slice(0, -6), title: first.text.split('\n')[0].slice(0, 80), project: path.basename(rows.find((row) => row.cwd)?.cwd ?? folder.name), made: said[0].at, updated: said.at(-1).at, typed: true, ...ofRows(said) })
  }
  return out
}
const ofRows = (said) => ({
  turns: () => { const turns = []; for (const row of said) { if (row.who === 'user') turns.push({ at: stamp(row.at), said: row.text }); else if (turns.length) turns.at(-1).answer = row.text } return turns },
  answers: () => said.filter((row) => row.who === 'assistant').map(({ at, text }) => ({ at, text })),
})

// ---- T3 Code, for what the archive does not have yet
/** `memo` remembers who spoke in a chat (a person, only agents, nobody we may read), for as long as it stays unchanged: most are agents' own, and reading them all is slow on a busy disk. */
function liveChats(one, from, memo) {
  const open = (what) => { const db = new DatabaseSync(home(one.live.db ?? T3), { readOnly: true }); try { return what(db) } finally { db.close() } }, never = [one.never, one.live.never].filter(Boolean).join('|'), shut = fenced({ never })
  const rows = open((db) => db.prepare(`select t.thread_id ref, t.title, t.updated_at updated, json_extract(t.payload_json, '$.createdAt') made, p.title project from orchestration_v2_projection_threads t join projection_projects p on p.project_id = t.project_id where t.deleted_at is null and t.updated_at > ?`).all(from))
  return rows.flatMap((row) => {
    if (shut(`${row.project} ${row.title}`)) return []
    let had
    const said = () => {
      if (had) return had
      const all = open((db) => db.prepare(`select role, created_at at, json_extract(payload_json, '$.text') text, json_extract(payload_json, '$.createdBy') by from orchestration_v2_projection_messages where thread_id = ? and streaming = 0 order by created_at, message_id`).all(row.ref)).filter((one) => one.text?.trim())
      // Looked at on every read, so a word that must stay here keeps the chat shut whatever was remembered.
      return (had = all.some((one) => shut(one.text)) ? [] : all.flatMap((one) => (one.role === 'assistant' ? [{ who: 'assistant', at: one.at, text: one.text }] : one.by === 'user' ? [{ who: 'user', at: one.at, text: one.text }] : [])))
    }
    const is = `${row.updated} ${never}`, by = memo?.had(row.ref, is) ?? (!said().length ? 'nobody' : said().some((one) => one.who === 'user') ? 'person' : 'agent')
    memo?.keep(row.ref, is, by)
    // One that stays shut is left out here, so the archive's cleaned copy of it still counts.
    return by === 'nobody' ? [] : [{ ...row, typed: by === 'person', turns: () => ofRows(said()).turns(), answers: () => ofRows(said()).answers() }]
  })
}

/** Every chat of a source since `days` ago, newest first, each once: where two places have it, the newer copy counts. */
function allChats(one, now, memo) {
  const from = new Date(now - (one.days ?? 30) * DAY).toISOString(), keep = keeps(one), by = new Map(), add = (chat) => { const had = by.get(chat.ref); if (keep(`${chat.project} · ${chat.title}`) && (!had || had.updated < chat.updated)) by.set(chat.ref, chat) }
  for (const chat of one.form === 'claude' ? claudeChats(one, from) : dayChats(one, from)) add(chat)
  if (one.live) for (const chat of liveChats(one, new Date(now - (one.live.days ?? 3) * DAY).toISOString(), memo)) add(chat)
  return [...by.values()].sort((a, z) => (a.updated < z.updated ? 1 : -1))
}
/** The chats to read for what was asked. One still going is left alone until it has rested for half an hour, so it is read once and not all day. */
export const savedChats = (one, { now, memo }) => allChats(one, now, memo).filter((chat) => chat.typed && Date.parse(chat.updated) < now - REST)
/** Every answer in every chat, an agent's own chats too. */
export const linesOf = (one, { now }) => allChats(one, now).flatMap((chat) => chat.answers().filter((row) => row.text.length > SHORT).map((row) => lineOf(chat, row.at, row.text, one.link)))
