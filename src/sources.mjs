// Where work already happens. A source only reads. Each gives places: { ref, title, state, url, moved_at, asked_at, facts, make }.
// `make: true` means a place is a piece of work by itself (an issue, a step); without it, it only counts towards work that exists.
import { execFile } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import { home } from './house.mjs'
import { normalizePriority } from './score.mjs'

const DAY = 864e5
const iso = (at) => (at == null || at === '' ? null : new Date(typeof at === 'number' && at < 1e12 ? at * 1000 : at).toISOString())
/** `bare`: the program gets nothing of ours but where it lives, so it uses its own login and not the one of whoever started us. */
export const run = (argv, { timeout = 50_000, input, env, cwd, bare } = {}) => new Promise((good, bad) => {
  const { HOME, USER, PATH, LANG } = process.env, base = bare ? { HOME, USER, PATH, LANG } : process.env
  const child = execFile(argv[0], argv.slice(1), { timeout, maxBuffer: 64e6, env: { ...base, ...env }, cwd }, (error, out, err) => (error ? bad(new Error(`${argv[0]}: ${(err.trim() || out.trim() || (error.killed ? `no answer in ${timeout / 1000} s` : error.message)).split('\n')[0].slice(0, 200)}`)) : good(out)))
  if (input != null) child.stdin.on('error', () => {}).end(input)
})
export const keeps = (one) => {
  const only = typeof one.only === 'string' ? new RegExp(one.only, 'iu') : null
  const skip = typeof one.skip === 'string' ? new RegExp(one.skip, 'iu') : null
  return (words) => (!only || only.test(words)) && !(skip && skip.test(words))
}

const dot = (row, key) => (key ? key.split('.').reduce((had, part) => had?.[part], row) : undefined)
/** Structured field matcher for command `only` / `skip` objects, e.g. `{"tags": ["personal", "client-a"], "private": true}`. */
function matchesRule(row, rule) {
  if (!rule || typeof rule !== 'object') return false
  for (const [key, expected] of Object.entries(rule)) {
    const val = dot(row, key)
    if (Array.isArray(expected)) {
      const list = Array.isArray(val) ? val : val == null ? [] : [val]
      if (list.some((item) => expected.includes(item))) return true
    } else if (Array.isArray(val)) {
      if (val.includes(expected)) return true
    } else if (val === expected) {
      return true
    }
  }
  return false
}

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

/**
 * Orphaned subagents and dead remote delegates in T3 Code's SQLite database (read-only).
 * Query A: local `app_owned` children that stalled (>2h with no child activity), died without sibling recovery, or finished with >=1500 chars unread.
 * Query B: remote `delegatedFrom` failures grouped by parent thread (emitted with `make: false` as leads only).
 * Never selects `prompt` or `result` text.
 */
export async function orphans(one, { now }) {
  const dbPath = home(one.db ?? process.env.TASK_OS_CHAT_DB ?? '')
  if (!dbPath || !fs.existsSync(dbPath)) return []
  const db = new DatabaseSync(dbPath, { readOnly: true }), keep = keeps(one)
  const days = Number(one.days ?? 14), stallHours = Number(one.stall_hours ?? 2), unreadMins = Number(one.unread_minutes ?? 30), minResult = Number(one.min_result_len ?? 1500)
  const since = new Date(now - days * DAY).toISOString(), stallBefore = new Date(now - stallHours * 36e5).toISOString(), unreadBefore = new Date(now - unreadMins * 60_000).toISOString()
  const out = []
  try {
    const tables = new Set(db.prepare("select name from sqlite_master where type = 'table'").all().map((row) => row.name))
    if (!tables.has('orchestration_v2_projection_subagents') || !tables.has('orchestration_v2_projection_threads')) return []

    // Query A: local app_owned children (never provider_native).
    const localRows = db.prepare(`
      with s as materialized (
        select subagent_id, thread_id as parent_id, child_thread_id, status, updated_at,
               coalesce(completed_at, updated_at) as ended_at, completion_delivery_state as delivery,
               json_extract(payload_json, '$.title') as title,
               length(coalesce(json_extract(payload_json, '$.result'), '')) as result_len
        from orchestration_v2_projection_subagents
        where origin = 'app_owned' and updated_at > ?
      ), x as (
        select s.*, p.title as project, t.title as parent_title,
          coalesce((select c.updated_at from orchestration_v2_projection_threads c where c.thread_id = s.child_thread_id), s.updated_at) as child_seen,
          (select r.status from orchestration_v2_projection_runs r where r.thread_id = s.parent_id order by r.ordinal desc limit 1) as parent_last,
          (select max(r.completed_at) from orchestration_v2_projection_runs r where r.thread_id = s.parent_id and r.status = 'completed') as parent_ok_at,
          (select count(*) from s z where z.parent_id = s.parent_id and z.status = 'completed' and z.ended_at > s.ended_at) as sibling_ok
        from s
        join orchestration_v2_projection_threads t on t.thread_id = s.parent_id
        left join projection_projects p on p.project_id = t.project_id
        where t.deleted_at is null
          and coalesce(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
      )
      select subagent_id, parent_id, child_thread_id, project, parent_title, title, ended_at, child_seen,
        case
          when status = 'running' and child_seen < ? and coalesce(parent_last, '') <> 'running' then 'stalled'
          when status in ('failed', 'interrupted') and coalesce(delivery, '') <> 'disposed' and sibling_ok = 0 and coalesce(parent_last, '') not in ('completed', 'running') then 'dead'
          when status = 'completed' and result_len >= ? and coalesce(parent_last, '') not in ('completed', 'running') and coalesce(parent_ok_at, '') < ended_at and ended_at < ? then 'unread'
        end as why
      from x
      where why is not null
    `).all(since, stallBefore, minResult, unreadBefore)

    for (const row of localRows) {
      const label = `${row.project ?? ''} · ${row.parent_title ?? ''} · ${row.title ?? ''}`
      if (!keep(label)) continue
      const what = row.title || `Subagent of ${row.parent_title || row.parent_id}`
      const reason = row.why === 'stalled' ? 'Stalled subagent (>2h without progress)' : row.why === 'dead' ? 'Failed/interrupted subagent with no recovery' : 'Completed subagent result unread by parent'
      out.push({
        ref: `${one.id}:${row.subagent_id}`,
        title: `${what} (${row.why})`.slice(0, 200),
        state: 'open',
        url: one.link ? one.link.replace('{id}', encodeURIComponent(row.child_thread_id || row.parent_id)) : null,
        moved_at: iso(row.ended_at || row.child_seen),
        asked_at: iso(row.ended_at || row.child_seen),
        make: one.make !== false,
        facts: {
          project: row.project ?? null,
          chat_ref: row.parent_id,
          child_thread_id: row.child_thread_id,
          orphan_why: row.why,
          left: reason,
          severity: 'P1',
          distance: 'now',
        },
      })
    }

    // Query B: dead delegates launched from another machine, grouped by parent thread (leads only, make: false).
    if (one.remote_leads !== false) {
      const remoteRows = db.prepare(`
        select t.thread_id, p.title as project, t.title as title,
               json_extract(t.payload_json, '$.delegatedFrom.environmentId') as parent_env,
               json_extract(t.payload_json, '$.delegatedFrom.threadId') as parent_id,
               r.status, r.requested_at
        from orchestration_v2_projection_threads t
        left join projection_projects p on p.project_id = t.project_id
        join orchestration_v2_projection_runs r on r.thread_id = t.thread_id
          and r.ordinal = (select max(z.ordinal) from orchestration_v2_projection_runs z where z.thread_id = t.thread_id)
        where t.updated_at > ? and t.deleted_at is null
          and json_extract(t.payload_json, '$.settledAt') is null
          and coalesce(json_extract(t.payload_json, '$.settledOverride'), '') <> 'settled'
          and json_type(t.payload_json, '$.delegatedFrom') = 'object'
          and r.status in ('failed', 'interrupted')
          and not exists (select 1 from orchestration_v2_projection_runs z where z.thread_id = t.thread_id and z.status = 'completed')
          and not exists (select 1 from orchestration_v2_projection_threads pt where pt.thread_id = json_extract(t.payload_json, '$.delegatedFrom.threadId'))
          and not exists (select 1 from orchestration_v2_projection_threads o where o.title = t.title and o.thread_id <> t.thread_id and o.created_at > t.created_at)
      `).all(since)
      const byParent = new Map()
      for (const row of remoteRows) {
        if (!row.parent_id || !keep(`${row.project ?? ''} · ${row.title ?? ''}`)) continue
        const group = byParent.get(row.parent_id) ?? { parent_id: row.parent_id, parent_env: row.parent_env, project: row.project, count: 0, latest: row.requested_at, sample: row.title }
        group.count++
        if (row.requested_at > group.latest) group.latest = row.requested_at
        byParent.set(row.parent_id, group)
      }
      for (const group of byParent.values()) {
        out.push({
          ref: `${one.id}:remote:${group.parent_id}`,
          title: `${group.count} dead remote delegate${group.count === 1 ? '' : 's'} from ${group.parent_env ?? 'other machine'} (${group.sample || group.parent_id})`.slice(0, 200),
          state: 'open',
          url: null,
          moved_at: iso(group.latest),
          asked_at: iso(group.latest),
          make: false,
          facts: { project: group.project ?? null, chat_ref: group.parent_id, remote_dead_count: group.count, orphan_why: 'remote-lead' },
        })
      }
    }
    return out
  } finally { db.close() }
}

/** Issues are work. Pull requests are proof: they carry work, link via closingIssuesReferences, and close it when they merge. */
export async function github(one, { now }) {
  const since = new Date(now - (one.days ?? 30) * DAY).toISOString().slice(0, 10), out = []
  const closingOf = (pull, repo) => (pull.closingIssuesReferences ?? []).map((item) => {
    if (item?.url) return item.url
    if (item?.number) return `${(item.repository?.nameWithOwner ?? repo).toLowerCase()}#${item.number}`
    return null
  }).filter(Boolean)
  await Promise.all(one.repos.flatMap((repo) => [
    run(['gh', 'issue', 'list', '-R', repo, '--state', 'open', '--limit', '400', '--json', 'number,title,url,updatedAt,createdAt,labels']).then((text) => {
      for (const issue of JSON.parse(text)) {
        const labels = (issue.labels ?? []).map((label) => label.name)
        const sev = labels.map(normalizePriority).find(Boolean) ?? null
        out.push({ ref: `${repo.toLowerCase()}#${issue.number}`, title: issue.title, state: 'open', url: issue.url, moved_at: iso(issue.updatedAt), asked_at: iso(issue.createdAt), make: true, facts: { repo, labels, ...(sev ? { severity: sev } : {}) } })
      }
    }),
    run(['gh', 'issue', 'list', '-R', repo, '--state', 'closed', '--search', `closed:>${since}`, '--limit', '400', '--json', 'number,title,url,closedAt,createdAt,stateReason']).then((text) => {
      for (const issue of JSON.parse(text)) out.push({ ref: `${repo.toLowerCase()}#${issue.number}`, title: issue.title, state: 'closed', url: issue.url, moved_at: iso(issue.closedAt), asked_at: iso(issue.createdAt), facts: { repo, reason: issue.stateReason } })
    }),
    run(['gh', 'pr', 'list', '-R', repo, '--state', 'open', '--limit', '200', '--json', 'number,title,url,updatedAt,createdAt,isDraft,closingIssuesReferences']).then((text) => {
      for (const pull of JSON.parse(text)) out.push({ ref: `${repo.toLowerCase()}!${pull.number}`, title: pull.title, state: 'open', url: pull.url, moved_at: iso(pull.updatedAt), asked_at: iso(pull.createdAt), facts: { repo, draft: pull.isDraft, closing: closingOf(pull, repo) } })
    }),
    run(['gh', 'pr', 'list', '-R', repo, '--state', 'merged', '--search', `merged:>${since}`, '--limit', '1000', '--json', 'number,title,url,mergedAt,createdAt,closingIssuesReferences']).then((text) => {
      for (const pull of JSON.parse(text)) out.push({ ref: `${repo.toLowerCase()}!${pull.number}`, title: pull.title, state: 'merged', url: pull.url, moved_at: iso(pull.mergedAt), asked_at: iso(pull.createdAt), facts: { repo, closing: closingOf(pull, repo) } })
    }),
    // Some teams land a change another way and close its page with a note ("Landed in #1127"). GitHub calls that closed, so the note is what counts.
    run(['gh', 'pr', 'list', '-R', repo, '--state', 'closed', '--search', `is:unmerged closed:>${since}`, '--limit', '1000', '--json', 'number,title,url,closedAt,createdAt,comments,closingIssuesReferences']).then((text) => {
      for (const pull of JSON.parse(text)) out.push({ ref: `${repo.toLowerCase()}!${pull.number}`, title: pull.title, state: 'shut', url: pull.url, moved_at: iso(pull.closedAt), asked_at: iso(pull.createdAt), facts: { repo, closing: closingOf(pull, repo), last: (pull.comments?.at(-1)?.body ?? '').replace(/\s+/g, ' ').slice(0, 300) } })
    }),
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

/** Anything that prints JSON (or JSONL with `lines: true`). Supports `only`/`skip` (regex or field-match objects), `private` passthrough, and last-row-wins dedup on JSONL. */
export async function command(one, { folder }) {
  const text = one.run ? await run(one.run, { timeout: one.timeout ?? 50_000, cwd: folder }) : fs.readFileSync(home(one.file, folder), 'utf8')
  const said = one.lines ? text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line)) : JSON.parse(text)
  const rawRows = one.at ? one.at.split('.').reduce((had, key) => had?.[key], said) : said
  if (!Array.isArray(rawRows)) throw new Error(`${one.at ?? 'the answer'} is not a list`)

  const map = one.map, keepStr = keeps(one)
  const from = (row, key) => (map[key] ? dot(row, map[key]) : undefined)

  // Dedupe JSONL event logs (last row wins per ref) when `lines: true` so append-only ledgers keep the latest state.
  let rows = rawRows
  if (one.lines && map.ref) {
    const byRef = new Map()
    for (const row of rawRows) { const r = from(row, 'ref'); if (r != null) byRef.set(String(r), row) }
    rows = [...byRef.values()]
  }

  const out = []
  for (const row of rows) {
    if (one.skip && typeof one.skip === 'object' && matchesRule(row, one.skip)) continue
    if (one.only && typeof one.only === 'object' && !matchesRule(row, one.only)) continue
    const title = String(from(row, 'title') ?? '').replace(/\s+/g, ' ').trim().slice(0, 240)
    if (!title) continue
    if (!keepStr(`${title} ${JSON.stringify(row).slice(0, 400)}`)) continue
    const facts = Object.fromEntries(Object.entries(one.facts ?? {}).map(([name, key]) => [name, dot(row, key)]).filter(([, value]) => value != null && value !== ''))
    // Always preserve raw `private: true` even if the house config forgot to map it.
    if (row.private === true) facts.private = true
    if (facts.severity == null && (row.severity || row.priority)) facts.severity = row.severity ?? row.priority
    const due = from(row, 'due_at')
    if (due) facts.due_at = iso(due)
    out.push({
      ref: `${one.id}:${from(row, 'ref')}`,
      title,
      state: one.states?.[from(row, 'state')] ?? one.states?.['*'] ?? 'open',
      url: from(row, 'url') ?? one.link ?? null,
      moved_at: iso(from(row, 'moved_at')),
      asked_at: iso(from(row, 'asked_at')),
      make: one.make !== false,
      facts,
    })
  }
  return out
}

/** Read-only active lease adapter (e.g. path lease plane JSON): surfaces live agent work without manual claims. */
export async function leases(one, { now, folder, house = null } = {}) {
  const text = one.run ? await run(one.run, { timeout: one.timeout ?? 20_000, cwd: folder }) : fs.readFileSync(home(one.file, folder), 'utf8')
  const parsed = JSON.parse(text)
  const list = Array.isArray(parsed) ? parsed : (parsed?.leases ?? [])
  const keep = keeps(one)
  const repoFullMap = new Map()
  for (const src of house?.sources ?? []) {
    if (src?.kind !== 'github') continue
    for (const full of src.repos ?? []) {
      const clean = String(full).trim().toLowerCase()
      if (!clean.includes('/')) continue
      repoFullMap.set(clean, clean)
      repoFullMap.set(clean.split('/').pop(), clean)
    }
  }
  for (const [k, v] of Object.entries(one.repo_map ?? {})) {
    const clean = String(v).trim().toLowerCase()
    if (clean.includes('/')) repoFullMap.set(String(k).trim().toLowerCase(), clean)
  }
  const repos = Array.isArray(one.repos) ? new Set(one.repos.flatMap((r) => {
    const low = String(r).trim().toLowerCase()
    return low.includes('/') ? [low, low.split('/').pop()] : [low]
  })) : null
  const out = []
  for (const row of list) {
    const id = String(row.id ?? row.lease_id ?? '').trim()
    if (!id) continue
    const until = row.expires_at_iso ?? row.until ?? null
    if (until && Date.parse(until) <= now) continue
    const rawRepo = row.repo ? String(row.repo).trim().toLowerCase() : null
    const shortRepo = rawRepo ? rawRepo.split('/').pop() : null
    if (repos && rawRepo && !repos.has(rawRepo) && !repos.has(shortRepo)) continue
    const fullRepo = rawRepo ? (rawRepo.includes('/') ? rawRepo : (repoFullMap.get(shortRepo) ?? rawRepo)) : null
    const paths = Array.isArray(row.paths) ? row.paths : (row.paths ? [String(row.paths)] : [])
    const title = String(row.goal ?? paths.join(', ') ?? id).replace(/\s+/g, ' ').trim().slice(0, 200)
    if (!keep(`${fullRepo ?? ''} ${row.owner ?? ''} ${title} ${paths.join(' ')}`)) continue

    // Normalize bare PR numbers ("359", "#359"), canonical refs, full URLs, or "(PR 1741)" in goal into URL + owner/repo!N.
    let url = null, prRef = null
    const rawPr = row.pr != null && String(row.pr).trim() !== '' ? String(row.pr).trim() : null
    if (rawPr) {
      const urlMatch = rawPr.match(/^https?:\/\/github\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+)\/pull\/(\d+)/i)
      const refMatch = rawPr.match(/^([a-z0-9_.-]+\/[a-z0-9_.-]+)[!#](\d+)$/i)
      const numMatch = rawPr.match(/^#?(\d+)$/)
      if (urlMatch) {
        url = rawPr; prRef = `${urlMatch[1].toLowerCase()}!${urlMatch[2]}`
      } else if (refMatch) {
        prRef = `${refMatch[1].toLowerCase()}!${refMatch[2]}`
        url = `https://github.com/${refMatch[1].toLowerCase()}/pull/${refMatch[2]}`
      } else if (numMatch && fullRepo?.includes('/')) {
        prRef = `${fullRepo}!${numMatch[1]}`
        url = `https://github.com/${fullRepo}/pull/${numMatch[1]}`
      } else if (/^https?:\/\//i.test(rawPr)) {
        url = rawPr
      }
    } else if (fullRepo?.includes('/')) {
      const goalPr = title.match(/\bPR\s*#?(\d+)\b/i)
      if (goalPr) {
        prRef = `${fullRepo}!${goalPr[1]}`
        url = `https://github.com/${fullRepo}/pull/${goalPr[1]}`
      }
    }

    const frozen = /^(?:frozen|dropped)\b/i.test(title) || /(?:freeze|dropped)$/i.test(String(row.owner ?? '').trim())
    out.push({
      ref: `${one.id}:${id}`,
      title,
      state: 'running',
      url,
      moved_at: iso(row.created_at_iso ?? row.at ?? now),
      asked_at: iso(row.created_at_iso ?? row.at ?? now),
      make: false,
      facts: {
        who: row.owner ?? 'agent',
        lease_id: id,
        repo: fullRepo,
        branch: row.branch ?? null,
        pr_ref: prRef,
        frozen,
        paths: paths.slice(0, 12),
        until: iso(until),
        goal: row.goal ?? null,
      },
    })
  }
  return out
}

/** Read-only local Claude task directory reader (`~/.claude/tasks`): mirrors in-progress/pending tasks without hooks. */
export async function claudeTasks(one, { now }) {
  const root = home(one.folder ?? '~/.claude/tasks')
  if (!root || !fs.existsSync(root)) return []
  const keep = keeps(one), cutoff = now - Number(one.days ?? 7) * DAY, out = []
  const walk = (dir, depth = 0) => {
    if (depth > 2) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = `${dir}/${entry.name}`
      if (entry.isDirectory()) { walk(full, depth + 1); continue }
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const stat = fs.statSync(full, { throwIfNoEntry: false })
      if (!stat || stat.mtimeMs < cutoff) continue
      let data
      try { data = JSON.parse(fs.readFileSync(full, 'utf8')) } catch { continue }
      const tasks = Array.isArray(data) ? data : (Array.isArray(data?.tasks) ? data.tasks : [data])
      for (const task of tasks) {
        const status = String(task?.status ?? '').toLowerCase()
        if (!['in_progress', 'pending', 'running'].includes(status)) continue
        const subject = String(task?.subject ?? task?.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
        if (!subject || !keep(`${subject} ${task?.description ?? ''}`)) continue
        const tid = String(task?.id ?? entry.name.replace(/\.json$/, ''))
        out.push({
          ref: `${one.id}:${entry.name}:${tid}`,
          title: subject,
          state: status === 'in_progress' || status === 'running' ? 'running' : 'open',
          url: null,
          moved_at: iso(stat.mtimeMs),
          asked_at: iso(stat.mtimeMs),
          make: one.make === true,
          facts: {
            who: task?.owner ?? 'agent-task',
            claude_task_id: tid,
            left: task?.description ? String(task.description).slice(0, 200) : null,
          },
        })
      }
    }
  }
  walk(root)
  return out
}

export const SOURCES = { chats, github, steps, command, orphans, leases, 'claude-tasks': claudeTasks }
