// Where work already happens. A source only reads. Each gives places: { ref, title, state, url, moved_at, asked_at, facts, make }.
// `make: true` means a place is a piece of work by itself (an issue, a step); without it, it only counts towards work that exists.
import { execFile } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { home } from './house.mjs'

const DAY = 864e5
const iso = (at) => (at == null || at === '' ? null : new Date(typeof at === 'number' && at < 1e12 ? at * 1000 : at).toISOString())
/** `bare`: the program gets nothing of ours but where it lives, so it uses its own login and not the one of whoever started us. */
export const run = (argv, { timeout = 50_000, input, env, cwd, bare } = {}) => new Promise((good, bad) => {
  const { HOME, USER, PATH, LANG } = process.env, base = bare ? { HOME, USER, PATH, LANG } : process.env
  const child = execFile(argv[0], argv.slice(1), { timeout, maxBuffer: 64e6, env: { ...base, ...env }, cwd }, (error, out, err) => (error ? bad(new Error(`${argv[0]}: ${(err.trim() || out.trim() || (error.killed ? `no answer in ${timeout / 1000} s` : error.message)).split('\n')[0].slice(0, 200)}`)) : good(out)))
  if (input != null) child.stdin.on('error', () => {}).end(input)
})
export const keeps = (one) => { const only = one.only && new RegExp(one.only, 'iu'), skip = one.skip && new RegExp(one.skip, 'iu'); return (words) => (!only || only.test(words)) && !(skip && skip.test(words)) }

/** T3 Code's own database, read only: every top chat, whether it runs, waits for a person, or went quiet, and its pull requests. */
export async function chats(one, { now }) {
  const db = new DatabaseSync(home(one.db ?? '~/.t3/userdata/statev2.sqlite'), { readOnly: true }), keep = keeps(one), j = (key) => `json_extract(t.payload_json, '$.${key}')`
  try {
    const rows = db.prepare(`select t.thread_id id, t.title, t.updated_at at, t.payload_json body, p.title project, ${j('createdAt')} made, ${j('settledAt')} settled, ${j('settledOverride')} override,
        (select r.status from orchestration_v2_projection_runs r where r.thread_id = t.thread_id order by r.ordinal desc limit 1) run,
        (select count(*) from orchestration_v2_projection_runtime_requests q where q.thread_id = t.thread_id and q.status not in ('resolved', 'cancelled')) asks
      from orchestration_v2_projection_threads t join projection_projects p on p.project_id = t.project_id
      where t.deleted_at is null and t.archived_at is null and ${j('lineage.parentThreadId')} is null and t.updated_at > ?`).all(new Date(now - (one.days ?? 30) * DAY).toISOString())
    return rows.filter((row) => keep(`${row.project} · ${row.title}`)).map((row) => {
      const settled = row.settled || row.override === 'settled', state = row.asks && !settled ? 'needs-you' : row.run === 'running' ? 'running' : 'quiet', body = JSON.parse(row.body)
      return { ref: row.id, title: row.title, state, moved_at: iso(row.at), asked_at: iso(row.made), url: one.link ? one.link.replace('{id}', encodeURIComponent(row.id)) : null,
        facts: { project: row.project, settled: !!settled, pulls: (body.pullRequests ?? []).map((pull) => pull.url).filter(Boolean).slice(0, 40) } }
    })
  } finally { db.close() }
}

/** Issues are work. Pull requests are proof: they carry work, and close it when they merge. */
export async function github(one, { now }) {
  const since = new Date(now - (one.days ?? 30) * DAY).toISOString().slice(0, 10), out = []
  await Promise.all(one.repos.flatMap((repo) => [
    run(['gh', 'issue', 'list', '-R', repo, '--state', 'open', '--limit', '400', '--json', 'number,title,url,updatedAt,createdAt,labels']).then((text) => { for (const issue of JSON.parse(text)) out.push({ ref: `${repo.toLowerCase()}#${issue.number}`, title: issue.title, state: 'open', url: issue.url, moved_at: iso(issue.updatedAt), asked_at: iso(issue.createdAt), make: true, facts: { repo, labels: issue.labels.map((label) => label.name) } }) }),
    run(['gh', 'issue', 'list', '-R', repo, '--state', 'closed', '--search', `closed:>${since}`, '--limit', '400', '--json', 'number,title,url,closedAt,createdAt,stateReason']).then((text) => { for (const issue of JSON.parse(text)) out.push({ ref: `${repo.toLowerCase()}#${issue.number}`, title: issue.title, state: 'closed', url: issue.url, moved_at: iso(issue.closedAt), asked_at: iso(issue.createdAt), facts: { repo, reason: issue.stateReason } }) }),
    run(['gh', 'pr', 'list', '-R', repo, '--state', 'open', '--limit', '200', '--json', 'number,title,url,updatedAt,createdAt,isDraft']).then((text) => { for (const pull of JSON.parse(text)) out.push({ ref: `${repo.toLowerCase()}!${pull.number}`, title: pull.title, state: 'open', url: pull.url, moved_at: iso(pull.updatedAt), asked_at: iso(pull.createdAt), facts: { repo, draft: pull.isDraft } }) }),
    run(['gh', 'pr', 'list', '-R', repo, '--state', 'merged', '--search', `merged:>${since}`, '--limit', '1000', '--json', 'number,title,url,mergedAt,createdAt']).then((text) => { for (const pull of JSON.parse(text)) out.push({ ref: `${repo.toLowerCase()}!${pull.number}`, title: pull.title, state: 'merged', url: pull.url, moved_at: iso(pull.mergedAt), asked_at: iso(pull.createdAt), facts: { repo } }) }),
    // Some teams land a change another way and close its page with a note ("Landed in #1127"). GitHub calls that closed, so the note is what counts.
    run(['gh', 'pr', 'list', '-R', repo, '--state', 'closed', '--search', `is:unmerged closed:>${since}`, '--limit', '1000', '--json', 'number,title,url,closedAt,createdAt,comments']).then((text) => { for (const pull of JSON.parse(text)) out.push({ ref: `${repo.toLowerCase()}!${pull.number}`, title: pull.title, state: 'shut', url: pull.url, moved_at: iso(pull.closedAt), asked_at: iso(pull.createdAt), facts: { repo, last: (pull.comments?.at(-1)?.body ?? '').replace(/\s+/g, ' ').slice(0, 300) } }) }),
  ]))
  return out
}

/** A page of steps with ticks, as people write them: "| 🟡 | **3. A real show** | when it counts | who | today |", or "- [ ] words". */
export async function steps(one, { folder }) {
  const text = one.run ? await run(one.run) : fs.readFileSync(home(one.file, folder), 'utf8'), out = [], when = one.moved_at ?? null
  for (const line of text.split('\n')) {
    const row = line.match(/^\|\s*(✅|🟡|⬜)\s*\|\s*\*{0,2}(.+?)\*{0,2}\s*\|(.*)\|\s*$/u), box = line.match(/^\s*[-*] \[( |x|X)\] (.+)$/)
    if (row) {
      const [counts, who, today] = row[3].split('|').map((cell) => cell.trim()), title = row[2].replace(/^\d+[a-z]?\.\s*/i, ''), day = today?.match(/^(\d{1,2} [A-Z][a-z]{2})(?: (\d\d:\d\d))?/)
      const at = day && Date.parse(`${day[1]} ${one.year ?? new Date().getUTCFullYear()} ${day[2] ?? '00:00'} UTC`)
      out.push({ ref: `${one.id}:${row[2].match(/^(\d+[a-z]?)\./i)?.[1] ?? title.slice(0, 40)}`, title, state: row[1] === '✅' ? 'done' : 'open', moved_at: at ? iso(at) : when, url: one.link ?? null, make: true, facts: { counts, who, today: today?.slice(0, 400), step: true, started: row[1] !== '⬜' } })
    } else if (box) out.push({ ref: `${one.id}:${box[2].slice(0, 60)}`, title: box[2].slice(0, 200), state: box[1] === ' ' ? 'open' : 'done', moved_at: when, url: one.link ?? null, make: true, facts: {} })
  }
  if (!out.length) throw new Error('no steps with a tick in it')
  return out
}

/** Anything that prints JSON. `map` says which of its fields is what; `states` turns its words into ours. */
export async function command(one, { folder }) {
  const text = one.run ? await run(one.run, { timeout: one.timeout ?? 50_000, cwd: folder }) : fs.readFileSync(home(one.file, folder), 'utf8')
  const said = one.lines ? text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line)) : JSON.parse(text), rows = one.at ? one.at.split('.').reduce((had, key) => had?.[key], said) : said
  if (!Array.isArray(rows)) throw new Error(`${one.at ?? 'the answer'} is not a list`)
  const map = one.map, from = (row, key) => (map[key] ? map[key].split('.').reduce((had, part) => had?.[part], row) : undefined)
  return rows.map((row) => ({ ref: `${one.id}:${from(row, 'ref')}`, title: String(from(row, 'title') ?? '').trim(), state: one.states?.[from(row, 'state')] ?? one.states?.['*'] ?? 'open', url: from(row, 'url') ?? one.link ?? null, moved_at: iso(from(row, 'moved_at')), asked_at: iso(from(row, 'asked_at')), make: one.make !== false,
    facts: Object.fromEntries(Object.entries(one.facts ?? {}).map(([name, key]) => [name, key.split('.').reduce((had, part) => had?.[part], row)]).filter(([, value]) => value != null && value !== '')) })).filter((place) => place.title)
}

export const SOURCES = { chats, github, steps, command }
