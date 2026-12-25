// What a person or an agent changes. One function for each verb; the command line, the page and the agent door all call these.
// V2 fixes concurrent ID collisions (nextId inside BEGIN IMMEDIATE), enforces atomic claims with expiry + tokens, checks proof before closing,
// supports dependencies with cycle rejection, wake dates on Later, priority/due/goal overrides, and 1-key triage.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { addEdge, removeEdge } from './deps.mjs'
import { joinWork } from './gather.mjs'
import { home } from './house.mjs'
import { normalizePriority, PRIORITIES } from './score.mjs'
import { DISTANCES } from './state.mjs'

export const DEFAULT_LEASE_MS = 45 * 60_000

const words = (text, most, what) => {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) throw new Error(`${what} is empty`)
  if (clean.length > most) throw new Error(`${what} is longer than ${most} letters`)
  return clean
}

export function findWork(store, asked) {
  const id = /^\d+$/.test(String(asked)) ? `T-${asked}` : String(asked ?? '').toUpperCase()
  const had = store.one('select * from work where id = ?', id)
  if (!had) throw new Error(`There is no ${asked}`)
  return had.joined ? findWork(store, had.joined) : had
}

/** Verify an agent's proof before allowing work to transition to `done`. */
export function verifyProof(store, raw, { house = null, person = false, now = Date.now() } = {}) {
  const at = new Date(now).toISOString()
  if (person) return { kind: 'person', ref: raw ? String(raw).trim() : 'person', ok: 1, checked_at: at, says: 'Confirmed by person' }
  const ref = String(raw ?? '').trim()
  if (!ref) throw new Error('Show it: --proof with a valid https:// link, merged PR, commit on main, or existing file')

  // 1. HTTP(S) URL (including GitHub PRs)
  if (/^https?:\/\//i.test(ref)) {
    let parsed
    try { parsed = new URL(ref) } catch { throw new Error(`Show it: "${ref}" is not a valid URL`) }
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || (!parsed.hostname.includes('.') && parsed.hostname !== 'localhost')) {
      throw new Error(`Show it: "${ref}" is not a valid web address`)
    }
    const pr = parsed.hostname.toLowerCase() === 'github.com' && parsed.pathname.match(/^\/([^/]+\/[^/]+)\/pull\/(\d+)/i)
    if (pr) {
      const placeRef = `${pr[1].toLowerCase()}!${pr[2]}`
      const seen = store.one('select state from place where ref = ?', placeRef)
      if (seen && seen.state === 'merged') return { kind: 'pr', ref, ok: 1, checked_at: at, says: `Merged PR ${placeRef}` }
      if (seen && seen.state === 'open') return { kind: 'pr', ref, ok: 0, checked_at: at, says: `PR ${placeRef} is still open, not merged` }
      if (seen && seen.state === 'shut') return { kind: 'pr', ref, ok: 0, checked_at: at, says: `PR ${placeRef} was closed without merging` }
      if (house?.strict_proofs) return { kind: 'pr', ref, ok: 0, checked_at: at, says: `PR ${placeRef} is not verified merged in this house yet` }
    }
    if (house?.proof_hosts?.length && !house.proof_hosts.some((host) => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`))) {
      return { kind: 'url', ref, ok: 0, checked_at: at, says: `Host ${parsed.hostname} is not on the house's proof_hosts list` }
    }
    if (house?.strict_proofs && !house?.proof_hosts?.length) {
      return { kind: 'url', ref, ok: 0, checked_at: at, says: `Link ${parsed.hostname} is unverified (no proof_hosts allowlist configured)` }
    }
    return { kind: 'url', ref, ok: 1, checked_at: at, says: `Link ${parsed.hostname}` }
  }

  // 2. Canonical PR ref: owner/repo!123 or owner/repo#123
  const ghRef = ref.match(/^([a-z0-9_.-]+\/[a-z0-9_.-]+)([!#])(\d+)$/i)
  if (ghRef) {
    const key = `${ghRef[1].toLowerCase()}${ghRef[2]}${ghRef[3]}`
    const seen = store.one('select state from place where ref = ?', key)
    if (seen && ['merged', 'closed', 'done'].includes(seen.state)) return { kind: 'pr', ref: key, ok: 1, checked_at: at, says: `${key} is ${seen.state}` }
    return { kind: 'pr', ref: key, ok: 0, checked_at: at, says: `${key} is not verified merged/closed yet` }
  }

  // 3. Git commit SHA (7..40 hex chars) — verifies ancestry on origin/main (or main/HEAD), never dangling local commits.
  if (/^[0-9a-f]{7,40}$/i.test(ref)) {
    const dirs = [...(house?.repo_dirs ?? []), ...(house?.folder ? [house.folder] : [])].map((dir) => home(dir, house?.folder))
    let localOnly = null
    for (const dir of dirs) {
      if (!dir || !fs.existsSync(path.join(dir, '.git'))) continue
      try {
        execFileSync('git', ['-C', dir, 'cat-file', '-e', `${ref}^{commit}`], { stdio: 'ignore', timeout: 5000 })
      } catch { continue }
      const repoName = path.basename(dir), short = ref.slice(0, 10)
      let baseRef = null
      for (const candidate of ['origin/main', 'main', 'HEAD']) {
        try { execFileSync('git', ['-C', dir, 'rev-parse', '--verify', '--quiet', candidate], { stdio: 'ignore', timeout: 5000 }); baseRef = candidate; break } catch { /* next */ }
      }
      if (!baseRef) continue
      try {
        execFileSync('git', ['-C', dir, 'merge-base', '--is-ancestor', ref, baseRef], { stdio: 'ignore', timeout: 5000 })
        return { kind: 'commit', ref, ok: 1, checked_at: at, says: `Commit ${short} verified on ${baseRef} in ${repoName}` }
      } catch {
        localOnly = `Commit ${short} exists in ${repoName} but is not merged to ${baseRef} yet`
      }
    }
    return { kind: 'commit', ref, ok: 0, checked_at: at, says: localOnly ?? 'Commit not verified on local repo; needs check' }
  }

  // 4. Local file path (must exist on disk; sha256 recorded; never allow secret/credential paths in proof.ref)
  if (ref.startsWith('/') || ref.startsWith('./') || ref.startsWith('~/')) {
    const file = home(ref, house?.folder ?? '.')
    if (file && isSecretFilePath(file)) {
      throw new Error('Show it: never pass a secret or credential file path as proof — use a public link, commit SHA, or non-secret receipt')
    }
    if (file && fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      const digest = createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 12)
      return { kind: 'file', ref, ok: 1, checked_at: at, says: `File exists (sha256:${digest})` }
    }
    throw new Error(`Show it: file "${ref}" does not exist`)
  }

  // Plain prose like "trust me", "done", "fixed it" is never accepted as proof.
  throw new Error(`Show it: "${ref.slice(0, 60)}" is not a valid proof (use an https:// link, merged PR, commit SHA, or existing file path)`)
}

function isSecretFilePath(filePath) {
  const norm = String(filePath ?? '').replace(/\\/g, '/')
  if (/(?:^|\/)(?:\.ssh|\.aws|\.gnupg|secrets|\.config\/[^/]*secret[^/]*)(?:\/|$)/i.test(norm)) return true
  const base = path.basename(norm)
  if (/^\.env(?:\..+)?$/i.test(base)) return true
  if (/(?:^|[._-])(?:secret|secrets|credential|credentials|keychain|id_rsa|id_ed25519)(?:[._-]|$)/i.test(base)) return true
  return false
}

function isoDate(value, label) {
  if (value == null || value === '') return null
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) throw new Error(`${label} is not a valid date`)
  return new Date(ms).toISOString()
}

/** `by` is who says it: a person's name, or an agent's. An agent can't say a thing is done without showing valid proof. */
export const verbs = {
  add(store, { title, distance = 'month', goal = null, who = null, quote = null, priority = null, due = null, desk = null, needs = [], by = 'command line', now }) {
    if (!DISTANCES.includes(distance)) throw new Error(`distance is one of ${DISTANCES.join(', ')}`)
    const prio = priority != null ? normalizePriority(priority) : null
    if (priority != null && !prio) throw new Error(`priority is one of ${PRIORITIES.join(', ')}`)
    const dueAt = isoDate(due, 'due'), at = new Date(now ?? Date.now()).toISOString(), name = words(title, 200, 'The title')
    let id
    store.inOne(() => {
      // Next ID computed inside BEGIN IMMEDIATE so parallel writers never collide on work.id.
      id = store.nextId()
      store.run(
        'insert into work (id, title, distance, goal, quote, who, asked_at, made_at, priority, due_at, desk, said_seen, triage_confidence) values (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        id, name, distance, goal && String(goal), quote, who, at, at, prio, dueAt, desk, at, 1.0,
      )
      store.run("insert into place (source, ref, work, title, state, moved_at, asked_at, seen_at) values ('typed', ?, ?, ?, 'left', ?, ?, ?)", id, id, name, at, at, at)
      store.log(at, id, 'added', by)
      for (const dep of [needs ?? []].flat().filter(Boolean)) {
        const target = findWork(store, dep)
        addEdge(store, { work: id, needs: target.id, source: 'person', by, now: Date.parse(at) })
      }
    })
    return id
  },

  claim(store, { id, who, run, ttlMs = DEFAULT_LEASE_MS, force = false, person = false, by, now }) {
    const had = findWork(store, id), ms = now ?? Date.now(), at = new Date(ms).toISOString()
    const holder = words(who ?? by, 60, 'Who'), runId = String(run ?? holder).slice(0, 120)
    const until = person ? ms + 365 * 864e5 : ms + Math.max(60_000, Number(ttlMs) || DEFAULT_LEASE_MS)
    let result
    store.inOne(() => {
      // Check open dependencies unless forced or person override.
      if (!force && !person) {
        const blockers = store.all(`
          select e.needs id from edge e join work w on w.id = e.needs
          where e.work = ? and w.joined is null and w.ended_at is null and coalesce(w.said_state, '') not in ('done', 'dropped')`, had.id)
        if (blockers.length) throw new Error(`${had.id} is blocked by ${blockers.map((one) => one.id).join(', ')}. Finish those first or pick another with next_work.`)
      }
      if (force || person) {
        store.run(`
          insert into claim (work, who, run, token, at, until) values (?1, ?2, ?3, 1, ?4, ?5)
          on conflict (work) do update set who = excluded.who, run = excluded.run, at = excluded.at, until = excluded.until,
            token = claim.token + (case when claim.run <> excluded.run then 1 else 0 end)`, had.id, holder, runId, ms, until)
        result = store.one('select work id, who, run, token, at, until from claim where work = ?', had.id)
      } else {
        result = store.one(`
          insert into claim (work, who, run, token, at, until) values (?1, ?2, ?3, 1, ?4, ?5)
          on conflict (work) do update set who = excluded.who, run = excluded.run, at = excluded.at, until = excluded.until,
            token = claim.token + (case when claim.run <> excluded.run then 1 else 0 end)
          where claim.until <= ?4 or claim.run = excluded.run
          returning work id, who, run, token, at, until`, had.id, holder, runId, ms, until)
        if (!result) {
          const cur = store.one('select who, run, until from claim where work = ?', had.id)
          throw new Error(`${had.id} is already held by ${cur.who} until ${new Date(cur.until).toISOString()}. Pick another with next_work.`)
        }
      }
      store.run('update work set said_who = ?, said_at = ?, said_from = ? where id = ?', holder, at, by ?? holder, had.id)
      store.log(at, had.id, 'claimed', by ?? holder, `${holder} (run=${runId}, token=${result.token})`)
    })
    return result
  },

  heartbeat(store, { id, token, run, ttlMs = DEFAULT_LEASE_MS, by = 'agent', now }) {
    const had = findWork(store, id), ms = now ?? Date.now(), until = ms + Math.max(60_000, Number(ttlMs) || DEFAULT_LEASE_MS)
    let updated
    store.inOne(() => {
      const cur = store.one('select * from claim where work = ?', had.id)
      if (!cur || cur.until <= ms) throw new Error(`${had.id} has no live claim to extend`)
      if (token != null && Number(token) !== cur.token) throw new Error(`${had.id} claim token mismatch (held by ${cur.who})`)
      if (run != null && String(run) !== cur.run) throw new Error(`${had.id} is held by ${cur.who}, not ${run}`)
      store.run('update claim set until = ? where work = ?', until, had.id)
      updated = { ...cur, until }
    })
    return updated
  },

  release(store, { id, token, run, force = false, person = false, by = 'agent', now }) {
    const had = findWork(store, id), ms = now ?? Date.now(), at = new Date(ms).toISOString()
    store.inOne(() => {
      const cur = store.one('select * from claim where work = ?', had.id)
      if (cur && !force && !person && cur.until > ms) {
        if (token != null && Number(token) !== cur.token) throw new Error(`${had.id} is held by ${cur.who}; token does not match`)
        if (run != null && String(run) !== cur.run) throw new Error(`${had.id} is held by ${cur.who}, not ${run}`)
      }
      store.run('delete from claim where work = ?', had.id)
      if (!cur || had.said_who === cur.who || force || person) {
        store.run('update work set said_who = null, said_at = ?, said_from = ? where id = ?', at, by, had.id)
      }
      store.log(at, had.id, 'released', by, cur ? cur.who : null)
    })
    return had.id
  },

  take(store, { id, who, run, ttlMs, person = false, by, now }) {
    const got = verbs.claim(store, { id, who: who ?? by, run: run ?? who ?? by, ttlMs, person, by: by ?? who, now })
    return got.id
  },

  done(store, { id, proof, token, run, by = 'agent', person = false, house = null, now }) {
    const had = findWork(store, id), ms = now ?? Date.now(), at = new Date(ms).toISOString()
    if (!person && !proof) throw new Error('Show it: --proof with the link, commit or file that shows it is done')
    const check = verifyProof(store, proof, { house, person, now: ms })
    store.inOne(() => {
      // An agent cannot close work currently held by a different live claim or stale token.
      const cur = store.one('select * from claim where work = ?', had.id)
      if (!person && cur && cur.until > ms) {
        if (token != null && Number(token) !== cur.token) throw new Error(`${had.id} is held by ${cur.who}; your claim token is stale`)
        const caller = run ?? by
        if (caller && caller !== 'agent' && caller !== 'command line' && cur.run !== caller && cur.who !== by) {
          throw new Error(`${had.id} is currently held by ${cur.who} until ${new Date(cur.until).toISOString()}`)
        }
      }
      store.run(
        'insert or replace into proof (work, kind, ref, by, at, ok, checked_at, says) values (?,?,?,?,?,?,?,?)',
        had.id, check.kind, check.ref, by, at, check.ok, check.checked_at, check.says,
      )
      if (check.ok === 1) {
        store.run('update work set said_state = ?, proof = ?, said_at = ?, said_from = ? where id = ?', 'done', proof ?? had.proof ?? null, at, by, had.id)
        store.run('delete from claim where work = ?', had.id)
        store.log(at, had.id, 'done', by, proof ?? check.says)
      } else {
        // Unverified proof moves work into `review` ("To check") instead of closing it falsely.
        store.run('update work set proof = ?, said_at = ?, said_from = ? where id = ?', proof ?? null, at, by, had.id)
        store.log(at, had.id, 'review', by, `${check.ref} (${check.says})`)
      }
    })
    return had.id
  },

  drop: (store, { id, why, by, now }) => {
    const had = findWork(store, id), reason = words(why ?? 'not wanted', 300, 'Why'), at = new Date(now ?? Date.now()).toISOString()
    store.inOne(() => {
      store.run('update work set said_state = ?, said_at = ?, said_from = ? where id = ?', 'dropped', at, by, had.id)
      store.run('delete from claim where work = ?', had.id)
      store.log(at, had.id, 'dropped', by, reason)
    })
    return had.id
  },

  later(store, { id, until = null, by, now }) {
    const wakeAt = isoDate(until, 'until')
    return change(store, id, { said_state: 'later', said_until: wakeAt, said_seen: new Date(now ?? Date.now()).toISOString() }, 'later', by, now, wakeAt ? `until ${wakeAt.slice(0, 10)}` : null)
  },

  open(store, { id, by, now }) {
    const had = findWork(store, id), at = new Date(now ?? Date.now()).toISOString()
    store.inOne(() => {
      store.run("update work set said_state = 'open', said_until = null, ended_at = null, ended_as = null, proof = null, said_at = ?, said_from = ? where id = ?", at, by, had.id)
      store.run('delete from proof where work = ?', had.id)
      store.log(at, had.id, 'opened again', by)
    })
    return had.id
  },

  move(store, { id, distance, by, now }) {
    if (!DISTANCES.includes(distance)) throw new Error(`distance is one of ${DISTANCES.join(', ')}`)
    return change(store, id, { said_distance: distance }, 'moved', by, now, distance)
  },

  name: (store, { id, title, by, now }) => change(store, id, { said_title: words(title, 200, 'The title') }, 'named', by, now),

  priority(store, { id, priority, by, now }) {
    const prio = normalizePriority(priority)
    if (!prio) throw new Error(`priority is one of ${PRIORITIES.join(', ')}`)
    return change(store, id, { priority: prio }, 'priority', by, now, prio)
  },

  due(store, { id, due, by, now }) {
    const dueAt = isoDate(due, 'due')
    return change(store, id, { due_at: dueAt }, 'due', by, now, dueAt?.slice(0, 10) ?? 'cleared')
  },

  goal(store, { id, goal, by, now }) {
    const had = findWork(store, id), at = new Date(now ?? Date.now()).toISOString(), val = goal == null || goal === '' ? null : String(goal)
    store.inOne(() => {
      store.run('update work set said_goal = ?, goal = ?, said_at = ?, said_from = ? where id = ?', val, val, at, by, had.id)
      store.run('insert or replace into goal_assignment (work, goal_id, method, confidence, evidence, model_version, locked, at) values (?,?,?,?,?,?,1,?)', had.id, val, 'person', 1.0, by, null, at)
      store.log(at, had.id, 'goal', by, val ?? 'none')
    })
    return had.id
  },

  need(store, { id, needs, why = null, source = 'person', by = 'person', now }) {
    const a = findWork(store, id), b = findWork(store, needs)
    addEdge(store, { work: a.id, needs: b.id, why, source, by, now })
    return a.id
  },

  unneed(store, { id, needs, by = 'person', now }) {
    const a = findWork(store, id), b = findWork(store, needs)
    removeEdge(store, { work: a.id, needs: b.id, by, now })
    return a.id
  },

  triage(store, { id, action = 'accept', distance, into, until, why, proof, by = 'person', person = true, house = null, now }) {
    const had = findWork(store, id), at = new Date(now ?? Date.now()).toISOString()
    if (action === 'accept') return change(store, had.id, { said_seen: at, triage_confidence: 1.0, triage_reason: null }, 'triaged', by, now, 'accepted')
    if (action === 'done') return verbs.done(store, { id: had.id, proof, by, person, house, now })
    if (action === 'drop') return verbs.drop(store, { id: had.id, why: why ?? 'dropped in triage', by, now })
    if (action === 'later') return verbs.later(store, { id: had.id, until, by, now })
    if (action === 'merge') { if (!into) throw new Error('merge requires into=<target id>'); return verbs.join(store, { id: had.id, into, by, now }) }
    if (action === 'distance') return verbs.move(store, { id: had.id, distance, by, now })
    throw new Error(`triage action is one of accept, done, drop, later, merge, distance (got ${action})`)
  },

  join(store, { id, into, by, now }) {
    const a = findWork(store, id), b = findWork(store, into)
    if (a.id === b.id) throw new Error('That is one thing already')
    store.inOne(() => joinWork(store, a.id, b.id, new Date(now ?? Date.now()).toISOString(), by))
    return b.id
  },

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
  store.inOne(() => {
    store.run(`update work set ${keys.map((key) => `${key} = ?`).join(', ')} where id = ?`, ...keys.map((key) => all[key]), had.id)
    store.log(at, had.id, what, by, line)
  })
  return had.id
}
