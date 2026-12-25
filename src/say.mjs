// What a person or an agent changes. One function for each verb; the command line, the page and the agent door all call these.
// V4 fixes:
// - Claims NEVER pollute `work.said_who` (so crashed agents free work cleanly after TTL instead of hiding it for 7 days).
// - Monotonic per-work claim tokens (`work.claim_seq`) + per-claim secrets + `attempt` table (cross-vendor failed-try memory).
// - Anonymous claim bypass closed on held runs; zero-trust `observe` verifies git landing ancestry directly for `bin/land`.
// - Hardened proofs: blocks system paths (`/etc/hosts`, `/bin/*`), enforces `house.proof_roots`, records git tree + contract hash,
//   and supports house-configured named checks (`house.checks[checkId]`) without ever running commands from DB text.
// - Adds `preflight`, `checkpoint`, `splitWork`, `observe`, and `request_id` idempotency.
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { buildPacket, checkFrozenWalls, classifyWall, contractHash, findPeerCollisions, inferContract, saveContract } from './contract.mjs'
import { addEdge, removeEdge } from './deps.mjs'
import { board, joinWork } from './gather.mjs'
import { home } from './house.mjs'
import { near } from './join.mjs'
import { buildRepoMap, canonicalRepo } from './paths.mjs'
import { normalizePriority, PRIORITIES } from './score.mjs'
import { DISTANCES } from './state.mjs'
import { runSteps } from './steps.mjs'

export const DEFAULT_LEASE_MS = 45 * 60_000

const SYSTEM_FILE_PREFIXES = ['/etc/', '/private/etc/', '/bin/', '/sbin/', '/usr/', '/system/', '/library/', '/dev/', '/proc/', '/sys/']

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

function isSecretFilePath(filePath) {
  const norm = String(filePath ?? '').replace(/\\/g, '/')
  if (/(?:^|\/)(?:\.ssh|\.aws|\.gnupg|secrets|\.config\/[^/]*secret[^/]*)(?:\/|$)/i.test(norm)) return true
  const base = path.basename(norm)
  if (/^\.env(?:\..+)?$/i.test(base)) return true
  if (/(?:^|[._-])(?:secret|secrets|credential|credentials|keychain|id_rsa|id_ed25519)(?:[._-]|$)/i.test(base)) return true
  return false
}

function isSystemFilePath(filePath) {
  const resolved = path.resolve(String(filePath ?? '')).replace(/\\/g, '/').toLowerCase()
  return SYSTEM_FILE_PREFIXES.some((prefix) => resolved === prefix.slice(0, -1) || resolved.startsWith(prefix))
}

function insideRoots(filePath, roots, folder) {
  const target = fs.existsSync(filePath) ? fs.realpathSync(filePath) : path.resolve(filePath)
  for (const rawRoot of roots) {
    const abs = home(rawRoot, folder ?? '.')
    if (!abs) continue
    const root = fs.existsSync(abs) ? fs.realpathSync(abs) : path.resolve(abs)
    if (target === root || target.startsWith(`${root}${path.sep}`)) return true
  }
  return false
}

function* houseCheck(house, checkId) {
  const spec = house?.checks?.[checkId]
  if (!spec || !Array.isArray(spec.cmd) || !spec.cmd.length) {
    throw new Error(`Unknown house check "${checkId}" (must be declared in house.json checks)`)
  }
  const cwd = spec.cwd ? home(spec.cwd, house.folder ?? '.') : (house.folder ?? process.cwd()), timeout = spec.timeout ?? 60_000
  const got = yield { cmd: spec.cmd[0], args: spec.cmd.slice(1), cwd, timeout, oneAtATime: true }
  const sha = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16)
  if (got.status === 0) {
    const outputSha = sha(got.stdout)
    return { ok: 1, exit_code: 0, output_sha256: outputSha, says: `Check ${checkId} passed (sha256:${outputSha})` }
  }
  const why = got.timedOut ? `stopped after ${Math.round(timeout / 1000)} s` : `exit ${got.status}`
  return { ok: 0, exit_code: got.status, output_sha256: sha(`${got.stdout}\n${got.stderr}`), says: `Check ${checkId} failed (${why})` }
}

// In a partial clone, asking for a commit that isn't here goes to the network and can use up the whole 5 seconds, for each checkout.
const git = (dir, ...args) => ({ cmd: 'git', args: ['-C', dir, ...args], timeout: 5000, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } })
const BASES = ['origin/main', 'main', 'HEAD']

/** The full name, tree and message of a commit, or null. */
function* readCommit(dir, ref) {
  const names = yield git(dir, 'rev-parse', ref, `${ref}^{tree}`)
  if (names.status) return null
  const message = yield git(dir, 'log', '-1', '--format=%B', ref)
  if (message.status) return null
  const [sha, tree] = names.stdout.trim().split('\n')
  return { sha, tree, message: message.stdout }
}

/** Verify an agent's proof before allowing work to transition to `done`. */
export const verifyProof = (store, raw, opts) => runSteps(proofSteps(store, raw, opts))

function* proofSteps(store, raw, { house = null, person = false, workId = null, checkId = null, allowReuse = false, now = Date.now() } = {}) {
  const at = new Date(now).toISOString()
  if (person) return { kind: 'person', ref: raw ? String(raw).trim() : 'person', ok: 1, checked_at: at, says: 'Confirmed by person', ran_by: 'person' }
  if (checkId) {
    const ran = yield* houseCheck(house, checkId)
    return { kind: 'check', ref: `check:${checkId}`, ok: ran.ok, checked_at: at, says: ran.says, check_id: checkId, exit_code: ran.exit_code, output_sha256: ran.output_sha256, ran_by: 'task-os-check' }
  }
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
      if (seen && seen.state === 'merged') return { kind: 'pr', ref, ok: 1, checked_at: at, says: `Merged PR ${placeRef}`, ran_by: 'place-verify' }
      if (seen && seen.state === 'open') return { kind: 'pr', ref, ok: 0, checked_at: at, says: `PR ${placeRef} is still open, not merged` }
      if (seen && seen.state === 'shut') return { kind: 'pr', ref, ok: 0, checked_at: at, says: `PR ${placeRef} was closed without merging` }
      if (house?.strict_proofs) return { kind: 'pr', ref, ok: 0, checked_at: at, says: `PR ${placeRef} is not verified merged in this house yet` }
    }
    if (house?.proof_hosts?.length && !house.proof_hosts.some((host) => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`))) {
      return { kind: 'url', ref, ok: 0, checked_at: at, says: `Host ${parsed.hostname} is not on the house's proof_hosts list` }
    }
    if (house?.strict_proofs) {
      return { kind: 'url', ref, ok: 0, checked_at: at, says: `Unfetched URL ${parsed.hostname} requires verification in strict_proofs mode` }
    }
    return { kind: 'url', ref, ok: 1, checked_at: at, says: `Link ${parsed.hostname}` }
  }

  // 2. Canonical PR ref: owner/repo!123 or owner/repo#123
  const ghRef = ref.match(/^([a-z0-9_.-]+\/[a-z0-9_.-]+)([!#])(\d+)$/i)
  if (ghRef) {
    const key = `${ghRef[1].toLowerCase()}${ghRef[2]}${ghRef[3]}`
    const seen = store.one('select state from place where ref = ?', key)
    if (seen && ['merged', 'closed', 'done'].includes(seen.state)) return { kind: 'pr', ref: key, ok: 1, checked_at: at, says: `${key} is ${seen.state}`, ran_by: 'place-verify' }
    return { kind: 'pr', ref: key, ok: 0, checked_at: at, says: `${key} is not verified merged/closed yet` }
  }

  // 3. Git commit SHA (7..40 hex chars) — verifies ancestry on origin/main (or main/HEAD), records full SHA + tree hash.
  if (/^[0-9a-f]{7,40}$/i.test(ref)) {
    const dirs = [...(house?.repo_dirs ?? []), ...(house?.folder ? [house.folder] : [])].map((dir) => home(dir, house?.folder))
    let localOnly = null
    for (const dir of dirs) {
      if (!dir || !fs.existsSync(path.join(dir, '.git'))) continue
      if ((yield git(dir, 'cat-file', '-e', `${ref}^{commit}`)).status) continue
      const repoName = path.basename(dir), short = ref.slice(0, 10)
      let baseRef = null
      for (const candidate of BASES) if (!(yield git(dir, 'rev-parse', '--verify', '--quiet', candidate)).status) { baseRef = candidate; break }
      if (!baseRef) continue
      const landed = !(yield git(dir, 'merge-base', '--is-ancestor', ref, baseRef)).status
      const commit = landed ? yield* readCommit(dir, ref) : null
      if (!commit) { localOnly = `Commit ${short} exists in ${repoName} but is not merged to ${baseRef} yet`; continue }
      // Guard against blindly reusing one unrelated commit SHA across multiple strict-proof tasks unless the commit cites the work ID.
      if (house?.strict_proofs && workId && !allowReuse) {
        const prior = store.one("select work from proof where ok = 1 and work <> ? and (sha = ? or ref = ?)", workId, commit.sha, ref)
        const mentionsWork = new RegExp(`\\b${workId}\\b`, 'i').test(commit.message)
        if (prior && !mentionsWork) {
          return { kind: 'commit', ref, sha: commit.sha, tree: commit.tree, ok: 0, checked_at: at, says: `Commit ${short} already closed ${prior.work} and does not cite ${workId}; needs check` }
        }
      }
      return { kind: 'commit', ref, sha: commit.sha, tree: commit.tree, ok: 1, checked_at: at, says: `Commit ${short} verified on ${baseRef} in ${repoName}`, ran_by: 'git-verify' }
    }
    return { kind: 'commit', ref, ok: 0, checked_at: at, says: localOnly ?? 'Commit not verified on local repo; needs check' }
  }

  // 4. Local file path (must exist, never a secret/credential or OS system path like /etc/hosts or /bin/echo)
  if (ref.startsWith('/') || ref.startsWith('./') || ref.startsWith('~/')) {
    const file = home(ref, house?.folder ?? '.')
    if (file && isSecretFilePath(file)) {
      throw new Error('Show it: never pass a secret or credential file path as proof — use a public link, commit SHA, or non-secret receipt')
    }
    if (file && isSystemFilePath(file)) {
      throw new Error(`Show it: system path "${ref}" cannot be used as proof`)
    }
    if (file && fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      if (house?.proof_roots?.length && !insideRoots(file, [...house.proof_roots, ...(house.folder ? [house.folder] : [])], house.folder)) {
        return { kind: 'file', ref, ok: 0, checked_at: at, says: 'File is outside house proof_roots; needs check' }
      }
      const digest = createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 12)
      return { kind: 'file', ref, ok: 1, checked_at: at, says: `File exists (sha256:${digest})`, output_sha256: digest, ran_by: 'file-verify' }
    }
    throw new Error(`Show it: file "${ref}" does not exist`)
  }

  // Plain prose like "trust me", "done", "fixed it" is never accepted as proof.
  throw new Error(`Show it: "${ref.slice(0, 60)}" is not a valid proof (use an https:// link, merged PR, commit SHA, or existing file path)`)
}

function isoDate(value, label) {
  if (value == null || value === '') return null
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) throw new Error(`${label} is not a valid date`)
  return new Date(ms).toISOString()
}

function getReceipt(store, requestId) {
  if (!requestId) return null
  const row = store.one('select result from op_receipt where id = ?', String(requestId))
  return row ? JSON.parse(row.result) : null
}

function putReceipt(store, requestId, verb, result, at) {
  if (!requestId) return
  store.run('insert or replace into op_receipt (id, verb, at, result) values (?,?,?,?)', String(requestId), verb, at, JSON.stringify(result))
}

function verifyClaimHolder(cur, { id, token, run, secret, by, ms, allowSameName = true }) {
  if (!cur || cur.until <= ms) return
  if (token != null && Number(token) !== cur.token) throw new Error(`${id} is held by ${cur.who}; your claim token is stale`)
  if (secret != null && cur.secret && String(secret) !== cur.secret) throw new Error(`${id} claim secret mismatch (held by ${cur.who})`)
  if (run != null && String(run) !== cur.run) throw new Error(`${id} is currently held by ${cur.who} until ${new Date(cur.until).toISOString()}`)
  const hasSessionRun = cur.run && cur.run !== cur.who
  if (hasSessionRun && run == null && token == null && by !== cur.who) {
    throw new Error(`${id} is currently held by ${cur.who}; pass run or token to act on this claim`)
  }
  const caller = run ?? by
  if (caller && caller !== 'agent' && caller !== 'command line' && cur.run !== caller && (!allowSameName || cur.who !== by)) {
    throw new Error(`${id} is currently held by ${cur.who} until ${new Date(cur.until).toISOString()}`)
  }
}

/** What `done` does. The proof is looked at first; from there to the last write nothing else gets in between. */
export function* doneSteps(store, { id, proof, checkId = null, token, run, secret = null, by = 'agent', person = false, house = null, now, request_id = null }) {
  let had = findWork(store, id)
  const ms = now ?? Date.now(), at = new Date(ms).toISOString()
  if (!person && !proof && !checkId) throw new Error('Show it: --proof with the link, commit or file that shows it is done')
  const existingReceipt = getReceipt(store, request_id)
  if (existingReceipt) return existingReceipt.id
  const check = yield* proofSteps(store, proof, { house, person, workId: had.id, checkId, now: ms })
  store.inOne(() => {
    const prior = getReceipt(store, request_id)
    if (prior) return
    // A check can take a minute, and others go on meanwhile: act on the work and the claim as they are now.
    had = findWork(store, id)
    const cur = store.one('select * from claim where work = ?', had.id)
    if (!person && cur && cur.until > ms) {
      verifyClaimHolder(cur, { id: had.id, token, run, secret, by, ms })
    }
    const contractRow = store.one('select hash from contract where work = ?', had.id)
    store.run(
      `insert or replace into proof (work, kind, ref, by, at, ok, checked_at, says, attempt, check_id, sha, tree, exit_code, output_sha256, contract_hash, ran_by)
       values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      had.id, check.kind, check.ref, by, at, check.ok, check.checked_at, check.says,
      cur?.attempt ?? null, check.check_id ?? null, check.sha ?? null, check.tree ?? null,
      check.exit_code ?? null, check.output_sha256 ?? null, contractRow?.hash ?? cur?.contract_hash ?? null, check.ran_by ?? by,
    )
    if (check.ok === 1) {
      store.run('update work set said_state = ?, proof = ?, said_at = ?, said_from = ? where id = ?', 'done', check.ref ?? proof ?? had.proof ?? null, at, by, had.id)
      if (cur?.attempt) store.run("update attempt set status = 'done', ended_at = ? where id = ?", at, cur.attempt)
      store.run('delete from claim where work = ?', had.id)
      store.log(at, had.id, 'done', by, check.ref ?? proof ?? check.says)
    } else {
      // Unverified proof moves work into `review` ("To check") instead of closing it falsely.
      store.run('update work set proof = ?, said_at = ?, said_from = ? where id = ?', check.ref ?? proof ?? null, at, by, had.id)
      store.log(at, had.id, 'review', by, `${check.ref} (${check.says})`)
    }
    putReceipt(store, request_id, 'done', { id: had.id, ok: check.ok }, at)
  })
  return had.id
}

/** `by` is who says it: a person's name, or an agent's. An agent can't say a thing is done without showing valid proof. */
export const verbs = {
  add(store, { title, distance = 'month', goal = null, guess = null, who = null, quote = null, about = null, project = null, priority = null, due = null, desk = null, needs = [], parent = null, repo = null, paths = null, wall = null, checks = null, by = 'command line', now, house = null, request_id = null }) {
    if (!DISTANCES.includes(distance)) throw new Error(`distance is one of ${DISTANCES.join(', ')}`)
    const prio = priority != null ? normalizePriority(priority) : null
    if (priority != null && !prio) throw new Error(`priority is one of ${PRIORITIES.join(', ')}`)
    const dueAt = isoDate(due, 'due'), at = new Date(now ?? Date.now()).toISOString(), name = words(title, 200, 'The title'), said = goal ? String(goal) : null
    let id
    store.inOne(() => {
      const prior = getReceipt(store, request_id)
      if (prior) { id = prior.id; return }
      // Next ID computed inside BEGIN IMMEDIATE so parallel writers never collide on work.id.
      id = store.nextId()
      const parentId = parent ? findWork(store, parent).id : null
      store.run(
        'insert into work (id, title, distance, goal, said_goal, about, quote, project, who, asked_at, made_at, priority, due_at, desk, said_seen, triage_confidence) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        id, name, distance, said ?? guess, said, about, quote, project ?? repo ?? null, who, at, at, prio, dueAt, desk, at, 1.0,
      )
      store.run("insert into place (source, ref, work, title, state, moved_at, asked_at, seen_at) values ('typed', ?, ?, ?, 'left', ?, ?, ?)", id, id, name, at, at, at)
      if (parentId || repo || paths?.length || wall || checks?.length) {
        const repoMap = buildRepoMap(house)
        const cRepo = canonicalRepo(repo ?? project, { repoMap })
        const cPaths = Array.isArray(paths) ? paths.filter(Boolean) : (paths ? [String(paths)] : [])
        const cChecks = Array.isArray(checks) ? checks.filter(Boolean) : []
        const cWall = wall ?? classifyWall({ title: name, quote, about })
        const grade = cRepo && (about || name) && cChecks.length ? 'checkable' : (cRepo || cPaths.length) ? 'scoped' : 'bare'
        saveContract(store, id, { parent: parentId, repo: cRepo, base: 'main', paths: cPaths, accept: about ?? name, checks: cChecks, guards: house?.guards ?? [], wall: cWall, grade, source: 'agent' }, at)
      }
      store.log(at, id, 'added', by)
      for (const dep of [needs ?? []].flat().filter(Boolean)) {
        const target = findWork(store, dep)
        addEdge(store, { work: id, needs: target.id, source: 'person', by, now: Date.parse(at) })
      }
      putReceipt(store, request_id, 'add', { id }, at)
    })
    return id
  },

  claim(store, { id, who, run, ttlMs = DEFAULT_LEASE_MS, force = false, person = false, via = 'mcp', house = null, by, now, request_id = null }) {
    const had = findWork(store, id), ms = now ?? Date.now(), at = new Date(ms).toISOString()
    const holder = words(who ?? by, 60, 'Who'), runId = String(run ?? holder).slice(0, 120)
    const until = person ? ms + 365 * 864e5 : ms + Math.max(60_000, Number(ttlMs) || DEFAULT_LEASE_MS)
    let result
    store.inOne(() => {
      const prior = getReceipt(store, request_id)
      if (prior) { result = prior; return }
      // Check open dependencies & frozen walls unless forced or person override.
      if (!force && !person) {
        const blockers = store.all(`
          select e.needs id from edge e join work w on w.id = e.needs
          where e.work = ? and w.joined is null and w.ended_at is null and coalesce(w.said_state, '') not in ('done', 'dropped')`, had.id)
        if (blockers.length) throw new Error(`${had.id} is blocked by ${blockers.map((one) => one.id).join(', ')}. Finish those first or pick another with next_work.`)
        const places = store.all('select * from place where work = ?', had.id).map((p) => ({ ...p, facts: JSON.parse(p.facts ?? '{}') }))
        const existingContract = store.one('select * from contract where work = ?', had.id)
        const contract = inferContract(had, places, house, existingContract)
        const walls = checkFrozenWalls(store, house, { repo: contract.repo, paths: contract.paths, title: had.said_title ?? had.title, now: ms })
        if (walls.length) throw new Error(`${had.id} hits frozen wall ${walls[0].id}: ${walls[0].reason}`)
        if (contract.wall && contract.wall.startsWith('human_')) {
          throw new Error(`${had.id} requires a person (${contract.wall}) and cannot be claimed by an autonomous agent`)
        }
      }

      const cur = store.one('select * from claim where work = ?', had.id)
      const seq = Number(store.one('select coalesce(max(token), 0) n from attempt where work = ?', had.id)?.n ?? 0)
      const sameLiveRun = cur && cur.run === runId && cur.until > ms
      const nextToken = sameLiveRun ? cur.token : Math.max(seq, cur?.token ?? 0) + 1
      const nextUntil = sameLiveRun ? Math.max(cur.until, until) : until
      const nextSecret = sameLiveRun ? (cur.secret ?? randomBytes(8).toString('hex')) : randomBytes(8).toString('hex')
      const contractRow = store.one('select hash from contract where work = ?', had.id)

      if (force || person) {
        store.run(`
          insert into claim (work, who, run, token, at, until, secret, contract_hash) values (?1, ?2, ?3, ?6, ?4, ?5, ?7, ?8)
          on conflict (work) do update set who = excluded.who, run = excluded.run, at = excluded.at, until = excluded.until,
            token = excluded.token, secret = excluded.secret, contract_hash = excluded.contract_hash`,
        had.id, holder, runId, ms, nextUntil, nextToken, nextSecret, contractRow?.hash ?? null)
        result = store.one('select work id, who, run, token, at, until, attempt, secret from claim where work = ?', had.id)
      } else {
        result = store.one(`
          insert into claim (work, who, run, token, at, until, secret, contract_hash) values (?1, ?2, ?3, ?6, ?4, ?5, ?7, ?8)
          on conflict (work) do update set who = excluded.who, run = excluded.run, at = excluded.at, until = excluded.until,
            token = excluded.token, secret = excluded.secret, contract_hash = excluded.contract_hash
          where claim.until <= ?4 or claim.run = excluded.run
          returning work id, who, run, token, at, until, attempt, secret`,
        had.id, holder, runId, ms, nextUntil, nextToken, nextSecret, contractRow?.hash ?? null)
        if (!result) {
          const live = store.one('select who, run, until from claim where work = ?', had.id)
          throw new Error(`${had.id} is already held by ${live.who} until ${new Date(live.until).toISOString()}. Pick another with next_work.`)
        }
      }

      // Record a new attempt row when acquiring fresh or taking over after expiry/force; never pollute human `said_who`!
      if (!sameLiveRun) {
        if (cur?.attempt) {
          store.run("update attempt set status = 'expired', ended_at = coalesce(ended_at, ?) where id = ? and status = 'active'", at, cur.attempt)
        }
        const inserted = store.run(
          "insert into attempt (work, who, run, via, status, token, started_at) values (?,?,?,?,'active',?,?)",
          had.id, holder, runId, via, result.token, at,
        )
        const attemptId = Number(inserted.lastInsertRowid)
        store.run('update claim set attempt = ? where work = ?', attemptId, had.id)
        result = { ...result, attempt: attemptId }
      }
      // Only a human (`person: true`) sets human ownership column `said_who`; agent claims expire cleanly without 7-day hiding.
      if (person) {
        store.run('update work set said_who = ?, said_at = ?, said_from = ? where id = ?', holder, at, by ?? holder, had.id)
      }
      store.log(at, had.id, 'claimed', by ?? holder, `${holder} (run=${runId}, token=${result.token}, attempt=${result.attempt ?? 0})`)
      putReceipt(store, request_id, 'claim', result, at)
    })
    return result
  },

  heartbeat(store, { id, token, run, secret = null, ttlMs = DEFAULT_LEASE_MS, by = 'agent', now }) {
    const had = findWork(store, id), ms = now ?? Date.now()
    let updated
    store.inOne(() => {
      const cur = store.one('select * from claim where work = ?', had.id)
      if (!cur || cur.until <= ms) throw new Error(`${had.id} has no live claim to extend`)
      if (token != null && Number(token) !== cur.token) throw new Error(`${had.id} claim token mismatch (held by ${cur.who})`)
      if (secret != null && cur.secret && String(secret) !== cur.secret) throw new Error(`${had.id} claim secret mismatch (held by ${cur.who})`)
      if (run != null && String(run) !== cur.run) throw new Error(`${had.id} is held by ${cur.who}, not ${run}`)
      if (cur.run && cur.run !== cur.who && run == null && token == null && by !== cur.who) {
        throw new Error(`${had.id} is held by ${cur.who}; pass run or token to extend`)
      }
      const until = Math.max(cur.until, ms + Math.max(60_000, Number(ttlMs) || DEFAULT_LEASE_MS))
      store.run('update claim set until = ? where work = ? and token = ?', until, had.id, cur.token)
      updated = { ...cur, until }
    })
    return updated
  },

  checkpoint(store, { id, status = 'going', note = null, failed = [], next = null, needs = [], token = null, run = null, secret = null, ttlMs = DEFAULT_LEASE_MS, by = 'agent', now, request_id = null }) {
    if (!['going', 'hand_off', 'stuck'].includes(status)) {
      throw new Error(`checkpoint status is one of going, hand_off, stuck (got ${status})`)
    }
    const had = findWork(store, id), ms = now ?? Date.now(), at = new Date(ms).toISOString()
    const failedList = [failed ?? []].flat().map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 8)
    const needsList = [needs ?? []].flat().map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 8)
    let out
    store.inOne(() => {
      const prior = getReceipt(store, request_id)
      if (prior) { out = prior; return }
      const cur = store.one('select * from claim where work = ?', had.id)
      if (!cur || cur.until <= ms) throw new Error(`${had.id} has no live claim to checkpoint`)
      verifyClaimHolder(cur, { id: had.id, token, run, secret, by, ms })

      const attemptId = cur.attempt
      const cleanNote = note ? String(note).replace(/\s+/g, ' ').trim().slice(0, 400) : null
      const cleanNext = next ? String(next).replace(/\s+/g, ' ').trim().slice(0, 300) : null

      if (attemptId) {
        const existing = store.one('select failed, needs from attempt where id = ?', attemptId)
        const prevFailed = (() => { try { return JSON.parse(existing?.failed ?? '[]') } catch { return [] } })()
        const prevNeeds = (() => { try { return JSON.parse(existing?.needs ?? '[]') } catch { return [] } })()
        const mergedFailed = [...new Set([...prevFailed, ...failedList])].slice(-12)
        const mergedNeeds = [...new Set([...prevNeeds, ...needsList])].slice(-12)
        const attemptStatus = status === 'going' ? 'active' : status === 'hand_off' ? 'handed_off' : 'stuck'
        store.run(
          'update attempt set status = ?, note = coalesce(?, note), failed = ?, next_step = coalesce(?, next_step), needs = ?, ended_at = ? where id = ?',
          attemptStatus, cleanNote, JSON.stringify(mergedFailed), cleanNext, JSON.stringify(mergedNeeds), status === 'going' ? null : at, attemptId,
        )
      }

      for (const dep of needsList) {
        if (/^T-\d+$/i.test(dep)) {
          const target = findWork(store, dep)
          addEdge(store, { work: had.id, needs: target.id, why: cleanNote ?? 'checkpoint need', source: 'agent', by, now: ms })
        }
      }

      if (status === 'going') {
        const until = Math.max(cur.until, ms + Math.max(60_000, Number(ttlMs) || DEFAULT_LEASE_MS))
        store.run('update claim set until = ? where work = ? and token = ?', until, had.id, cur.token)
        store.log(at, had.id, 'checkpoint', by, cleanNote ?? cleanNext ?? 'going')
        out = { id: had.id, status: 'going', token: cur.token, attempt: attemptId, until: new Date(until).toISOString(), failed: failedList, next: cleanNext }
      } else {
        store.run('delete from claim where work = ? and token = ?', had.id, cur.token)
        store.log(at, had.id, status, by, [cleanNote, failedList.length ? `failed=${failedList.join('; ')}` : null, cleanNext ? `next=${cleanNext}` : null].filter(Boolean).join(' · ') || status)
        out = { id: had.id, status, released: true, attempt: attemptId, failed: failedList, next: cleanNext, needs: needsList }
      }
      putReceipt(store, request_id, 'checkpoint', out, at)
    })
    return out
  },

  release(store, { id, token, run, secret = null, force = false, person = false, by = 'agent', now }) {
    const had = findWork(store, id), ms = now ?? Date.now(), at = new Date(ms).toISOString()
    store.inOne(() => {
      const cur = store.one('select * from claim where work = ?', had.id)
      if (cur && !force && !person && cur.until > ms) {
        if (token != null && Number(token) !== cur.token) throw new Error(`${had.id} is held by ${cur.who}; token does not match`)
        if (secret != null && cur.secret && String(secret) !== cur.secret) throw new Error(`${had.id} claim secret mismatch`)
        if (run != null && String(run) !== cur.run) throw new Error(`${had.id} is held by ${cur.who}, not ${run}`)
        if (cur.run && cur.run !== cur.who && run == null && token == null && by !== cur.who) {
          throw new Error(`${had.id} is held by ${cur.who}; pass run or token to release`)
        }
      }
      if (cur?.attempt) {
        store.run("update attempt set status = 'released', ended_at = coalesce(ended_at, ?) where id = ? and status = 'active'", at, cur.attempt)
      }
      store.run('delete from claim where work = ?', had.id)
      // Only a human release (or forced reset) clears human `said_who`.
      if (person || force) {
        store.run('update work set said_who = null, said_at = ?, said_from = ? where id = ?', at, by, had.id)
      }
      store.log(at, had.id, 'released', by, cur ? cur.who : null)
    })
    return had.id
  },

  take(store, { id, who, run, ttlMs, person = false, house = null, by, now }) {
    const got = verbs.claim(store, { id, who: who ?? by, run: run ?? who ?? by, ttlMs, person, house, by: by ?? who, now })
    return got.id
  },

  done: (store, given) => runSteps(doneSteps(store, given)),

  /** Zero-trust git landing observer (`bin/land`): verifies ancestry directly on `origin/main`/`main` and closes cited T-N works even if held. */
  observe: (store, house, given) => runSteps(observeSteps(store, house, given)),

  /** Single-call V4 preflight ("I was just asked to do this"): checks matches, walls, live collisions, and prior failed tries. */
  preflight(store, house, { ask = '', id = null, repo = null, paths = [], run = null, now = Date.now() } = {}) {
    const repoMap = buildRepoMap(house)
    const targetRepo = canonicalRepo(repo, { repoMap })
    const targetPaths = [paths ?? []].flat().filter(Boolean)
    const allItems = board(store, house, { now })
    const openItems = allItems.filter((w) => !['done', 'dropped'].includes(w.state))

    let matches = []
    if (id) {
      try {
        const found = findWork(store, id)
        const full = allItems.find((w) => w.id === found.id)
        if (full) matches = [full]
      } catch { /* not found */ }
    } else if (ask) {
      const explicitId = String(ask).match(/\b(T-\d+)\b/i)
      if (explicitId) {
        try {
          const found = findWork(store, explicitId[1])
          const full = allItems.find((w) => w.id === found.id)
          if (full) matches.push(full)
        } catch { /* ignore */ }
      }
      const nearMatches = near(String(ask), openItems.map((w) => ({ id: w.id, title: `${w.title} ${w.left ?? ''}` })), 4, 0.25)
      for (const m of nearMatches) {
        if (!matches.some((x) => x.id === m.id)) {
          const full = openItems.find((w) => w.id === m.id)
          if (full) matches.push(full)
        }
      }
    }

    const top = matches[0] ?? null
    const effRepo = targetRepo ?? top?.contract?.repo ?? null
    const effPaths = targetPaths.length ? targetPaths : (top?.contract?.paths ?? [])
    const effTitle = ask || top?.title || ''

    const walls = checkFrozenWalls(store, house, { repo: effRepo, paths: effPaths, title: effTitle, now })
    const collisions = findPeerCollisions(store, house, { workId: top?.id ?? null, repo: effRepo, paths: effPaths, title: effTitle, run, now })
    const priorAttempts = top
      ? store.all('select id, who, run, via, status, note, failed, next_step, started_at, ended_at from attempt where work = ? order by id desc limit 5', top.id)
          .map((a) => ({ ...a, failed: (() => { try { return JSON.parse(a.failed ?? '[]') } catch { return [] } })() }))
      : []

    let action = 'create_and_claim'
    if (walls.length) action = 'blocked_by_wall'
    else if (top?.claim && (!run || top.claim.run !== run)) action = 'wait'
    else if (top?.claim && run && top.claim.run === run) action = 'resume'
    else if (collisions.length) action = 'wait'
    else if (top && top.state === 'done') action = 'already_done'
    else if (top && top.contract?.wall && top.contract.wall !== 'agent') action = 'human_wall'
    else if (top) action = 'claim_existing'

    const packet = top ? buildPacket(store, house, top, { now }) : null
    return {
      action,
      repo: effRepo,
      paths: effPaths,
      walls,
      collisions,
      matches: matches.slice(0, 4).map((m) => ({ id: m.id, state: m.state, priority: m.priority, title: m.title, wall: m.contract?.wall ?? 'agent', claimed_by: m.claim?.who ?? null })),
      prior_attempts: priorAttempts,
      packet,
    }
  },

  /** Decompose one parent piece of work into 1..12 child pieces inheriting repo/goal/checks and blocking the parent until children finish. */
  splitWork(store, { id, parts = [], by = 'agent', house = null, now, request_id = null }) {
    const parent = findWork(store, id), ms = now ?? Date.now(), at = new Date(ms).toISOString()
    const list = [parts ?? []].flat().filter(Boolean)
    if (!list.length || list.length > 12) throw new Error('split_work requires between 1 and 12 parts')
    const parentContract = store.one('select * from contract where work = ?', parent.id)
    const created = []
    store.inOne(() => {
      const prior = getReceipt(store, request_id)
      if (prior) { created.push(...prior.children); return }
      for (const raw of list) {
        const spec = typeof raw === 'string' ? { title: raw } : raw
        const childId = verbs.add(store, {
          title: spec.title,
          distance: spec.distance ?? parent.said_distance ?? parent.distance ?? 'now',
          goal: spec.goal ?? parent.said_goal ?? null,
          guess: parent.goal,
          priority: spec.priority ?? parent.priority ?? null,
          due: spec.due ?? parent.due_at ?? null,
          about: spec.accept ?? spec.about ?? null,
          quote: spec.quote ?? parent.quote ?? null,
          project: spec.repo ?? parentContract?.repo ?? parent.project ?? null,
          repo: spec.repo ?? parentContract?.repo ?? null,
          paths: spec.paths ?? (parentContract ? JSON.parse(parentContract.paths ?? '[]') : []),
          wall: spec.wall ?? parentContract?.wall ?? 'agent',
          checks: spec.checks ?? (parentContract ? JSON.parse(parentContract.checks ?? '[]') : []),
          parent: parent.id,
          house,
          by,
          now: ms,
        })
        addEdge(store, { work: parent.id, needs: childId, why: 'subtask of split_work', source: 'agent', by, now: ms })
        created.push(childId)
      }
      store.log(at, parent.id, 'split_work', by, created.join(','))
      putReceipt(store, request_id, 'split_work', { parent: parent.id, children: created }, at)
    })
    return { parent: parent.id, children: created }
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

function* observeSteps(store, house, { sha, repo = null, dir = null, now = Date.now() } = {}) {
  if (!sha || !/^[0-9a-f]{7,40}$/i.test(String(sha).trim())) {
    throw new Error(`observe requires a valid commit SHA (got "${sha ?? ''}")`)
  }
  const cleanSha = String(sha).trim()
  const at = new Date(now).toISOString()
  const candidates = [
    ...(dir ? [dir] : []),
    ...(house?.repo_dirs ?? []),
    ...(house?.folder ? [house.folder] : []),
  ].map((d) => home(d, house?.folder)).filter(Boolean)

  let matchedDir = null, baseRef = null, commit = null
  for (const d of candidates) {
    if (!fs.existsSync(path.join(d, '.git'))) continue
    if ((yield git(d, 'cat-file', '-e', `${cleanSha}^{commit}`)).status) continue
    for (const cand of BASES) if (!(yield git(d, 'merge-base', '--is-ancestor', cleanSha, cand)).status) { baseRef = cand; break }
    if (!baseRef) continue
    commit = yield* readCommit(d, cleanSha)
    if (!commit) throw new Error(`Commit ${cleanSha.slice(0, 10)} could not be read in ${path.basename(d)}`)
    matchedDir = d
    break
  }
  if (!matchedDir) throw new Error(`Commit ${cleanSha.slice(0, 10)} is not verified on main in any repo of house ${house?.id ?? 'unknown'}`)

  const { sha: fullSha, tree } = commit
  const ids = [...new Set([...commit.message.matchAll(/\b(?:Closes|Fixes|Done|Task)\s+(T-\d+)\b/gi)].map((m) => m[1].toUpperCase()))]
  const closed = [], skipped = []
  store.inOne(() => {
    for (const rawId of ids) {
      let had
      try { had = findWork(store, rawId) } catch { skipped.push({ id: rawId, reason: 'not_found' }); continue }
      const cur = store.one('select * from claim where work = ?', had.id)
      const contractRow = store.one('select hash from contract where work = ?', had.id)
      const says = `Commit ${fullSha.slice(0, 10)} verified on ${baseRef} in ${repo ?? path.basename(matchedDir)}`
      store.run(
        `insert or replace into proof (work, kind, ref, by, at, ok, checked_at, says, attempt, sha, tree, contract_hash, ran_by)
         values (?,?,?,?,?,?,?, ?,?,?,?,?,?)`,
        had.id, 'commit', fullSha, 'git-observe', at, 1, at, says,
        cur?.attempt ?? null, fullSha, tree, contractRow?.hash ?? cur?.contract_hash ?? null, 'git-observe',
      )
      store.run('update work set said_state = ?, proof = ?, said_at = ?, said_from = ? where id = ?', 'done', fullSha, at, 'git-observe', had.id)
      if (cur?.attempt) store.run("update attempt set status = 'done', ended_at = ? where id = ?", at, cur.attempt)
      store.run('delete from claim where work = ?', had.id)
      store.log(at, had.id, 'done', 'git-observe', `${fullSha.slice(0, 10)} on ${baseRef}`)
      closed.push(had.id)
    }
  })
  return { sha: fullSha, tree, base: baseRef, repo: repo ?? path.basename(matchedDir), cited: ids, closed, skipped }
}

function change(store, id, fields, what, by, now, line = null) {
  const had = findWork(store, id), at = new Date(now ?? Date.now()).toISOString(), all = { ...fields, said_at: at, said_from: by }, keys = Object.keys(all)
  store.inOne(() => {
    store.run(`update work set ${keys.map((key) => `${key} = ?`).join(', ')} where id = ?`, ...keys.map((key) => all[key]), had.id)
    store.log(at, had.id, what, by, line)
  })
  return had.id
}
