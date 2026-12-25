// One round: read every source, keep what was found, run deterministic hard-link joins, assign goals, check proofs, renew active claims
// from running chats, record velocity, and work out where everything stands. A source that fails freezes loss aging so nothing is falsely called lost.
import { SOURCES } from './sources.mjs'
import { each, extractDueDate, fold, readChat, readerOf } from './read.mjs'
import { check } from './check.mjs'
import { canHandOut, checkFrozenWalls, findPeerCollisions, inferContract } from './contract.mjs'
import { apartPairs, graphOf } from './deps.mjs'
import { assignGoals } from './goals.mjs'
import { recordVelocity } from './guess.mjs'
import { askAll, coveredQuestion, hardJoin, near, sameQuestion } from './join.mjs'
import { buildRepoMap, canonicalRepo } from './paths.mjs'
import { compileNever, houseNeverPatterns } from './privacy.mjs'
import { DEFAULT_LEASE_MS } from './say.mjs'
import { normalizePriority, scoreBoard } from './score.mjs'
import { LOSS_AFTER, QUIET, standing } from './state.mjs'
import { mark } from './store.mjs'
import { savedChats } from './talk.mjs'

export async function gather(store, house, { now = Date.now(), ask, most = 60, say = () => {} } = {}) {
  const at = new Date(now).toISOString(), began = Date.now()
  const report = { sources: {}, made: 0, linked: 0, prBound: 0, hardJoined: 0, joined: 0, finished: 0, dropped: 0, goals: null, renewedClaims: 0, faults: [], timings: {} }

  const t0 = Date.now()
  const plain = house.sources.filter((one) => one.kind !== 'saved-chats')
  const found = await each(plain, 4, (one) => SOURCES[one.kind](one, { now, folder: house.folder, house }))
  found.forEach(({ value, error }, n) => {
    const { id } = plain[n]
    if (error) { report.sources[id] = { fault: error }; report.faults.push(`${id}: ${error}`); return }
    report.sources[id] = { places: value.length }
    putPlaces(store, id, plain[n].as ? value.map((place) => ({ ...place, facts: { ...plain[n].as, ...place.facts } })) : value, at)
  })
  report.timings.sources_ms = Date.now() - t0
  say(`read ${plain.length} sources`)

  // Free claim heartbeat: any running chat automatically extends its live claim by 45 minutes.
  report.renewedClaims = renewRunningClaims(store, now)

  // Chats, newest first, a number each round: the first rounds work through the past, later ones only see what changed.
  const tChats = Date.now()
  const reader = ask ?? (house.reader === false ? null : readerOf(house))
  for (const one of reader ? house.sources.filter((source) => source.kind === 'saved-chats') : []) {
    try {
      const memo = { had: (ref, is) => store.kept('spoke', ref, mark(is)), keep: (ref, is, by) => { if (store.kept('spoke', ref, mark(is)) === undefined) store.keep('spoke', ref, mark(is), by, at) } }
      const all = await savedChats(one, { now, memo }), stale = all.filter((chat) => store.one("select mark from kept where what = 'seen' and ref = ?", chat.ref)?.mark !== mark(chat.updated)), lot = stale.slice(0, most)
      const read = await each(lot, Math.min(4, one.at_once ?? 4), async (chat) => { const got = await readChat(store, house, reader, chat, at); if (!got.empty) putChat(store, one, chat, got, at); store.keep('seen', chat.ref, mark(chat.updated), { about: got.about }, at); return got })
      const bad = read.filter((got) => got.error)
      report.sources[one.id] = { chats: all.length, read: lot.length - bad.length, waiting: stale.length - lot.length + bad.length }
      if (bad.length) report.faults.push(`${one.id}: ${bad.length} chats could not be read (${bad[0].error})`)
      say(`read ${lot.length - bad.length} chats, ${stale.length - lot.length + bad.length} to go`)
    } catch (error) { report.sources[one.id] = { fault: error.message }; report.faults.push(`${one.id}: ${error.message}`) }
  }
  report.timings.chats_ms = Date.now() - tChats

  const tWork = Date.now()
  report.made = makeWork(store, at)
  syncPlaceMetadata(store)

  // Deterministic hard-link identity extraction + union-find runs BEFORE any LLM join or check.
  const hard = hardJoin(store, house, at, joinWork)
  report.linked = hard.linked; report.prBound = hard.prBound; report.hardJoined = hard.joined; report.joined = hard.joined
  report.timings.hard_join_ms = Date.now() - tWork

  // Universal goal assignment: person override -> deterministic goal_map -> joined places -> batched model.
  const tGoals = Date.now()
  report.goals = await assignGoals(store, house, { ask: reader, at })
  if (report.goals.faults?.length) report.faults.push(...report.goals.faults)
  report.timings.goals_ms = Date.now() - tGoals

  const tModel = Date.now()
  if (reader) {
    const fencedOut = fencedWorkIds(store, house)
    const same = await joinUp(store, reader, at, fencedOut)
    const loose = worksOpen(store).filter((work) => !fencedOut.has(work.id) && !work.said_who && !store.one("select 1 from place where work = ? and state in ('open', 'running', 'needs-you')", work.id))
    const seen = await check(store, house, loose, ask ?? readerOf(house, 'thinker'), each, { now, at, say })
    report.joined += same.joined
    Object.assign(report, { finished: seen.done, dropped: seen.dropped })
    report.faults.push(...same.faults, ...seen.faults)
  }
  report.timings.model_ms = Date.now() - tModel

  // Mark source completeness across open roots when every configured source succeeded cleanly.
  const complete = report.faults.length === 0
  if (complete) {
    const prevStreak = store.one("select answer from kept where what = 'meta' and ref = 'complete_streak'")
    const streak = (prevStreak ? JSON.parse(prevStreak.answer).n : 0) + 1
    store.inOne(() => {
      store.run("update work set source_complete_at = ? where joined is null and coalesce(said_state, '') not in ('done', 'dropped')", at)
      store.keep('meta', 'complete_streak', 'v2', { n: streak, at }, at)
    })
  } else {
    store.keep('meta', 'complete_streak', 'v2', { n: 0, at }, at)
  }

  // Record weekly velocity rollup for goal timeline compression.
  recordVelocity(store, house, now)

  report.took = Date.now() - began
  store.run('insert or replace into run values (?,?,?)', at, report.took, JSON.stringify(report))
  return report
}

/** Extend active agent claims whose T3 chat is still in `running` state (never shortens an existing lease; verifies run+token). */
export function renewRunningClaims(store, now = Date.now()) {
  const running = new Set(store.all("select ref from place where state = 'running'").map((one) => one.ref))
  if (!running.size) return 0
  const claims = store.all('select work, run, token, until from claim where until > ?', now)
  let renewed = 0
  store.inOne(() => {
    for (const c of claims) {
      if (running.has(c.run)) {
        const nextUntil = now + DEFAULT_LEASE_MS
        if (nextUntil > c.until) {
          const r = store.run('update claim set until = ? where work = ? and run = ? and token = ? and until < ?', nextUntil, c.work, c.run, c.token, nextUntil)
          if (r.changes > 0) renewed++
        }
      }
    }
  })
  return renewed
}

function putPlaces(store, source, places, at) {
  store.inOne(() => {
    const put = store.db.prepare(`insert into place (source, ref, title, url, state, moved_at, asked_at, seen_at, facts) values (?,?,?,?,?,?,?,?,?)
      on conflict (source, ref) do update set title = excluded.title, url = excluded.url, state = excluded.state, moved_at = excluded.moved_at, asked_at = coalesce(place.asked_at, excluded.asked_at), seen_at = excluded.seen_at, facts = excluded.facts`)
    for (const one of places) put.run(source, one.ref, one.title, one.url ?? null, one.state, one.moved_at ?? null, one.asked_at ?? null, at, JSON.stringify({ ...one.facts, ...(one.make ? { make: true } : {}) }))
    // A list that no longer names a thing has let it go. Disappeared path leases also close cleanly on a fresh snapshot.
    store.run("update place set state = 'closed', moved_at = coalesce(moved_at, ?) where source = ? and seen_at < ? and state = 'open' and json_extract(facts, '$.make')", at, source, at)
    store.run("update place set state = 'closed', moved_at = coalesce(moved_at, ?) where source = ? and seen_at < ? and state = 'running' and json_extract(facts, '$.lease_id') is not null", at, source, at)
  })
}

/** What one chat left undone. Read again later, an entry it no longer lists was finished in the chat. */
function putChat(store, source, chat, { left }, at) {
  store.inOne(() => {
    const had = store.all('select ref, title from place where source = ? and ref like ?', source.id, `${chat.ref}#%`), here = new Set()
    for (const one of left) {
      const ref = had.find((old) => fold(old.title) === fold(one.title))?.ref ?? `${chat.ref}#${mark(one.quote).slice(0, 6)}`
      const asked = /^\d{4}-\d\d-\d\d \d\d:\d\d/.test(one.asked ?? '') ? new Date(`${one.asked.slice(0, 10)}T${one.asked.slice(11, 16)}Z`).toISOString() : chat.made
      here.add(ref)
      store.run(`insert into place (source, ref, title, url, state, moved_at, asked_at, seen_at, facts) values (?,?,?,?,'left',?,?,?,?) on conflict (source, ref) do update set title = excluded.title, state = 'left', moved_at = excluded.moved_at, seen_at = excluded.seen_at, facts = excluded.facts`,
        source.id, ref, one.title, source.link ? source.link.replace('{id}', encodeURIComponent(chat.ref)) : null, chat.updated, asked, at,
        JSON.stringify({ make: true, chat: chat.title, chat_ref: chat.ref, project: chat.project, quote: one.quote, left: one.left, distance: one.distance, kind: one.kind, due_at: one.due ?? null, needs_person: one.needs_person === true, goal: Number(one.goal) || null, triage_confidence: one.triage_confidence ?? null, triage_reason: one.triage_reason ?? null }))
    }
    for (const old of had) if (!here.has(old.ref)) store.run("update place set state = 'done', moved_at = ?, seen_at = ? where source = ? and ref = ? and state = 'left'", chat.updated, at, source.id, old.ref)
  })
}

function makeWork(store, at) {
  const fresh = store.all("select * from place where work is null and json_extract(facts, '$.make') and state not in ('done', 'closed', 'merged')")
  store.inOne(() => {
    for (const one of fresh) {
      const facts = JSON.parse(one.facts), id = store.nextId(), kinds = ['job', 'goal', 'idea'], far = ['now', 'month', 'year', 'ten', 'hundred']
      const priority = normalizePriority(facts.severity ?? facts.priority)
      const askedAt = one.asked_at ?? one.moved_at ?? at
      const dueAt = facts.due_at ?? extractDueDate(`${one.title} ${facts.left ?? ''} ${facts.quote ?? ''}`, Date.parse(askedAt))
      const desk = facts.desk ?? null
      const conf = facts.triage_confidence != null ? Number(facts.triage_confidence) : (one.state === 'left' ? 0.85 : 1.0)
      const reason = facts.triage_reason ?? null
      store.run(
        'insert into work (id, title, kind, distance, goal, quote, left_over, project, who, asked_at, made_at, about, priority, due_at, desk, triage_confidence, triage_reason) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        id, one.title, kinds.includes(facts.kind) ? facts.kind : 'job', far.includes(facts.distance) ? facts.distance : facts.step ? 'now' : 'month',
        facts.goal ? String(facts.goal) : null, facts.quote ?? null, facts.left ?? facts.today ?? null, facts.project ?? facts.repo ?? null, facts.who ?? null,
        one.asked_at ?? one.moved_at ?? at, at, facts.counts ?? null, priority, dueAt, desk, conf, reason,
      )
      store.run('update place set work = ? where source = ? and ref = ?', id, one.source, one.ref)
    }
  })
  return fresh.length
}

/** Refresh machine-derived priority, due_at, and desk from updated places without ever overwriting person `said_*` edits. */
function syncPlaceMetadata(store) {
  const places = store.all('select work, facts from place where work is not null')
  const best = new Map()
  const rank = { P0: 0, P1: 1, P2: 2, P3: 3 }
  for (const p of places) {
    const f = JSON.parse(p.facts ?? '{}')
    const sev = normalizePriority(f.severity ?? f.priority)
    const entry = best.get(p.work) ?? { priority: null, due: null, desk: null }
    if (sev && (!entry.priority || rank[sev] < rank[entry.priority])) entry.priority = sev
    if (f.due_at && (!entry.due || f.due_at < entry.due)) entry.due = f.due_at
    if (f.desk && !entry.desk) entry.desk = String(f.desk)
    best.set(p.work, entry)
  }
  const openWorks = store.all("select id, title, left_over, quote, asked_at, made_at from work where joined is null and due_at is null and coalesce(said_state, '') not in ('done', 'dropped')")
  for (const w of openWorks) {
    const inferred = extractDueDate(`${w.title} ${w.left_over ?? ''} ${w.quote ?? ''}`, Date.parse(w.asked_at ?? w.made_at))
    if (inferred) {
      const entry = best.get(w.id) ?? { priority: null, due: null, desk: null }
      if (!entry.due || inferred < entry.due) entry.due = inferred
      best.set(w.id, entry)
    }
  }
  store.inOne(() => {
    const upd = store.db.prepare("update work set priority = coalesce(priority, ?), due_at = coalesce(due_at, ?), desk = coalesce(desk, ?) where id = ? and coalesce(said_from, '') = ''")
    const updDue = store.db.prepare('update work set due_at = coalesce(due_at, ?) where id = ?')
    for (const [id, meta] of best) {
      if (meta.priority || meta.due || meta.desk) upd.run(meta.priority, meta.due, meta.desk, id)
      if (meta.due) updDue.run(meta.due, id)
    }
  })
}

/** IDs of works that carry `private: true` or match a `never` regex and therefore must never be sent to an external model. */
function fencedWorkIds(store, house) {
  const compiled = compileNever(houseNeverPatterns(house))
  const works = worksOpen(store)
  if (!compiled.ok) return new Set(works.map((w) => w.id))
  const placesByWork = new Map()
  for (const p of store.all('select work, title, facts from place where work is not null')) {
    const list = placesByWork.get(p.work) ?? []; list.push(p); placesByWork.set(p.work, list)
  }
  const blocked = new Set()
  for (const w of works) {
    const places = placesByWork.get(w.id) ?? []
    const hasPrivate = places.some((p) => { try { return JSON.parse(p.facts ?? '{}').private === true } catch { return false } })
    if (hasPrivate) { blocked.add(w.id); continue }
    if (compiled.list.length) {
      const hay = `${w.said_title ?? w.title} ${w.left_over ?? ''} ${w.quote ?? ''} ${places.map((p) => `${p.title} ${p.facts}`).join(' ')}`
      if (compiled.list.some((re) => re.test(hay))) blocked.add(w.id)
    }
  }
  return blocked
}

const worksOpen = (store) => store.all("select * from work where joined is null and ended_at is null and coalesce(said_state, '') not in ('done', 'dropped')")
async function joinUp(store, ask, at, fenced = new Set()) {
  let joined = 0
  // Older first, so a new find joins what is there and names stay as people know them.
  const open = worksOpen(store).filter((w) => !fenced.has(w.id)).sort((a, z) => Number(a.id.slice(2)) - Number(z.id.slice(2))), apart = apartPairs(store, open), pairs = []
  open.forEach((work, n) => { const some = near(work.title, open.slice(0, n).filter((one) => !apart.has(`${work.id} ${one.id}`)), 5, 0.3); if (some.length) pairs.push({ work, near: some }) })
  const same = await askAll(store, 'same', pairs, sameQuestion, 'same', ask, each, at)
  // Nine of the first 52 joins hid something that was asked for, so each two get a second look on their own.
  const byId = new Map(open.map((one) => [one.id, one])), two = pairs.flatMap(({ work }) => { const stays = byId.get(same.said.get(work.id)); return stays ? [{ work, near: [stays] }] : [] })
  const covered = await askAll(store, 'covered', two, coveredQuestion, 'into', ask, each, at), gone = new Set()
  // What was to stay and went itself this round is not what we asked about: that one waits for the next round.
  store.inOne(() => { for (const [id, into] of covered.said) if (into && !gone.has(into) && joinWork(store, id, into, at, 'reader', apart)) { gone.add(id); joined++ } })
  return { joined, faults: [...same.faults, ...covered.faults].map((one) => `joining: ${one}`) }
}

/** `apart`: the pairs this caller may not join, not even through a third piece. A person who says `join` gives none. */
export function joinWork(store, id, into, at, by, apart = null) {
  let end = into; for (let n = 0; n < 9; n++) { const next = store.one('select joined from work where id = ?', end)?.joined; if (!next) break; end = next }
  if (end === id || apart?.has(`${id} ${end}`) || !store.one('select 1 from work where id = ? and joined is null', id)) return false
  store.run('update work set joined = ? where id = ?', end, id)
  store.run('update place set work = ? where work = ?', end, id)
  store.run('insert or ignore into link (work, scheme, ref, how, confidence, at) select ?, scheme, ref, how, confidence, at from link where work = ?', end, id)
  store.log(at, end, 'joined', by, id)
  return true
}

/** Everything that is open or lately done, with state, claims, dependencies, urgency score, and links worked out now. */
export function board(store, house, { now = Date.now() } = {}) {
  const quiet = { ...QUIET, ...house?.quiet }
  const lossAfter = { ...LOSS_AFTER, ...house?.loss_after }
  const by = new Map()
  const chats = new Map(store.all("select ref, state, moved_at, url, title, facts from place where work is null and state in ('running', 'needs-you', 'quiet')").map((one) => [one.ref, one]))
  const liveLeases = store.all("select work, source, ref, title, url, moved_at, facts from place where state = 'running' and json_extract(facts, '$.lease_id') is not null")
    .map((one) => ({ ...one, facts: JSON.parse(one.facts) }))
    .filter((one) => !one.facts.frozen && (!one.facts.until || Date.parse(one.facts.until) > now))
  const shows = new Map(store.all("select work, line from log where what in ('done', 'dropped') and by = 'reader' order by at").map((one) => [one.work, one.line]))
  const claims = new Map(store.all('select work, who, run, token, at, until, attempt from claim where until > ?', now).map((one) => [one.work, one]))
  const contractsByWork = new Map(store.all('select * from contract').map((one) => [one.work, one]))
  const failedAttemptsByWork = new Map()
  for (const row of store.all("select work, status, failed from attempt where status in ('stuck', 'handed_off', 'failed')")) {
    const failed = (() => { try { return JSON.parse(row.failed ?? '[]') } catch { return [] } })()
    if (failed.length || row.status === 'failed' || row.status === 'stuck') {
      failedAttemptsByWork.set(row.work, (failedAttemptsByWork.get(row.work) ?? 0) + 1)
    }
  }
  const unverifiedProofs = new Map(store.all('select work, kind, ref, by, at, says from proof where ok = 0 order by at').map((one) => [one.work, one]))
  const linksByWork = new Map()
  for (const row of store.all('select work, scheme, ref, how from link')) {
    const list = linksByWork.get(row.work) ?? []; list.push({ scheme: row.scheme, ref: row.ref, how: row.how }); linksByWork.set(row.work, list)
  }
  const lastRun = store.one('select report from run order by at desc')
  const lastFaults = lastRun ? (JSON.parse(lastRun.report).faults?.length ?? 0) : 0
  const completeSources = lastFaults === 0

  for (const one of store.all('select * from place where work is not null')) {
    const facts = JSON.parse(one.facts)
    by.set(one.work, [...(by.get(one.work) ?? []), { ...one, facts }])
  }

  // Preload collision + frozen-wall snapshot ONCE per board() call (eliminates ~1,180 N+1 SQL scans).
  const repoMap = buildRepoMap(house)
  const rawLeaseRows = store.all("select work, ref, title, url, facts from place where state = 'running' and json_extract(facts, '$.lease_id') is not null")
    .map((r) => { const _facts = JSON.parse(r.facts ?? '{}'); return { ...r, _facts, _repo: canonicalRepo(_facts.repo, { repoMap }) } })
  const collisionSnapshot = {
    repoMap,
    frozenRows: rawLeaseRows.filter((r) => r._facts.frozen),
    leaseRows: rawLeaseRows,
    activeClaims: store.all('select c.work, c.who, c.run, c.until, w.title, ct.repo, ct.paths from claim c join work w on w.id = c.work left join contract ct on ct.work = c.work where c.until > ?', now)
      .map((c) => ({ ...c, _repo: canonicalRepo(c.repo, { repoMap }), _paths: JSON.parse(c.paths ?? '[]') })),
  }

  // Pass 1: base standing without dependency edges so we know which targets are open vs done/dropped.
  const youStaleDays = house?.you_stale_days ?? null
  const rawWorks = store.all('select * from work where joined is null')
  const firstPass = rawWorks.map((work) => {
    const places = by.get(work.id) ?? []
    const live = places.flatMap((one) => { const chat = chats.get(one.facts.chat_ref); return chat && chat.state !== 'quiet' ? [{ source: 'chat', ref: chat.ref, title: chat.title, url: chat.url, state: chat.state, moved_at: chat.moved_at, facts: {} }] : [] })
    const allPlaces = [...places, ...live]
    let claim = claims.get(work.id) ?? null
    if (!claim && liveLeases.length && !['done', 'dropped'].includes(work.said_state ?? '')) {
      const workUrls = new Set(places.map((p) => p.url?.toLowerCase()).filter(Boolean))
      const workPrRefs = new Set((linksByWork.get(work.id) ?? []).filter((l) => l.scheme === 'github-pr').map((l) => l.ref.toLowerCase()))
      for (const p of places) if (/^[a-z0-9_.-]+\/[a-z0-9_.-]+!\d+$/i.test(p.ref ?? '')) workPrRefs.add(p.ref.toLowerCase())
      const matched = liveLeases.find((l) => l.work === work.id)
        ?? liveLeases.find((l) => (l.facts.pr_ref && workPrRefs.has(l.facts.pr_ref.toLowerCase())) || (l.url && workUrls.has(l.url.toLowerCase())))
        ?? liveLeases.find((l) => !l.work && near(work.said_title ?? work.title, [{ id: l.ref, title: l.title }], 1, 0.45).length > 0)
      if (matched) {
        const untilMs = matched.facts.until ? Date.parse(matched.facts.until) : now + DEFAULT_LEASE_MS
        claim = { work: work.id, who: matched.facts.who ?? 'agent', run: matched.facts.lease_id, token: 0, at: Date.parse(matched.moved_at ?? '') || now, until: untilMs, derived: true }
      }
    }
    const unverifiedProof = unverifiedProofs.get(work.id) ?? null
    const stands = standing({ ...work, needs_person: places.some((one) => one.facts.needs_person) }, allPlaces, { now, quiet, lossAfter, claim, unverifiedProof, completeSources, youStaleDays })
    const priority = normalizePriority(work.priority) ?? places.map((p) => normalizePriority(p.facts?.severity ?? p.facts?.priority)).find(Boolean) ?? null
    const isPrivatePlace = places.some((one) => one.facts?.private === true)
    const contract = inferContract(work, allPlaces, house, contractsByWork.get(work.id) ?? null)
    const frozenWalls = ['done', 'dropped'].includes(stands.state)
      ? []
      : checkFrozenWalls(store, house, { repo: contract.repo, paths: contract.paths, title: work.said_title ?? work.title, now, snapshot: collisionSnapshot })
    const peerCollisions = ['done', 'dropped'].includes(stands.state)
      ? []
      : findPeerCollisions(store, house, { workId: work.id, repo: contract.repo, paths: contract.paths, title: work.said_title ?? work.title, run: claim?.run ?? null, now, snapshot: collisionSnapshot }).filter((c) => !(c.kind === 'claim' && c.work === work.id))
    return {
      work, places, allPlaces, claim, unverifiedProof,
      item: {
        id: work.id, title: work.said_title ?? work.title, kind: work.kind, goal: work.said_goal ?? work.goal,
        parent: contractsByWork.get(work.id)?.parent ?? null,
        project: work.project, desk: work.desk ?? null, who: claim?.who ?? work.said_who ?? work.who, by: work.said_by,
        quote: work.quote, left: work.left_over, about: work.about, asked: work.asked_at, due: work.due_at ?? null,
        priority, said_until: work.said_until ?? null, said_seen: work.said_seen ?? null,
        triageConfidence: work.triage_confidence ?? null, triageReason: work.triage_reason ?? null,
        proof: work.proof, ended: work.ended_at ?? (work.said_state === 'done' ? work.said_at : null),
        step: places.some((one) => one.facts.step), yours: work.yours,
        shows: work.ended_as ? shows.get(work.id)?.replace(/^\S+: /, '') : null,
        checked: work.checked_at, private: isPrivatePlace,
        times: new Set(places.map((one) => one.facts.chat_ref).filter(Boolean)).size,
        claim: claim ? { who: claim.who, run: claim.run, token: claim.token, ...(claim.attempt ? { attempt: claim.attempt } : {}), until: new Date(claim.until).toISOString(), ...(claim.derived ? { derived: true } : {}) } : null,
        contract, frozenWalls, peerCollisions,
        failedAttempts: failedAttemptsByWork.get(work.id) ?? 0,
        unverifiedProof: unverifiedProof ? { kind: unverifiedProof.kind, ref: unverifiedProof.ref, by: unverifiedProof.by, says: unverifiedProof.says } : null,
        links: linksByWork.get(work.id) ?? [],
        ...stands, days: Math.round(stands.days * 10) / 10,
        places: allPlaces.map(({ source, ref, title, url, state, moved_at, facts }) => ({ source, ref, title: facts.chat ?? title, url, state, moved: moved_at, private: facts?.private === true, needs_person: facts?.needs_person === true })),
      },
    }
  })

  // Pass 2: resolve dependency graph, update blocked states, and compute urgency scores with blocker inheritance.
  const graph = graphOf(store, firstPass.map((one) => one.item))
  const finalItems = firstPass.map(({ work, places, allPlaces, claim, unverifiedProof, item }) => {
    const needs = graph.needsMap.get(item.id) ?? []
    const frees = graph.freesMap.get(item.id) ?? []
    const blockedBy = graph.openNeeds(item.id)
    const stands = blockedBy.length
      ? standing({ ...work, needs_person: places.some((one) => one.facts.needs_person) }, allPlaces, { now, quiet, lossAfter, claim, blockedBy, unverifiedProof, completeSources })
      : { state: item.state, why: item.why, moved: item.moved, days: item.days, distance: item.distance }
    return {
      ...item,
      ...stands,
      days: Math.round(stands.days * 10) / 10,
      needs, frees, blockedBy,
      unblocksCount: graph.openFreesCount(item.id),
    }
  })

  // Refresh needs/frees target states using final post-blocking states.
  const finalStateById = new Map(finalItems.map((one) => [one.id, one.state]))
  const syncedItems = finalItems.map((one) => ({
    ...one,
    needs: one.needs.map((dep) => ({ ...dep, state: finalStateById.get(dep.id) ?? dep.state })),
    frees: one.frees.map((dep) => ({ ...dep, state: finalStateById.get(dep.id) ?? dep.state })),
  }))

  const scored = scoreBoard(syncedItems, { now, quiet, freesMap: graph.freesMap, openFreesCount: graph.openFreesCount, focusGoal: house?.focus_goal ?? null })
  return syncedItems.map((item) => {
    const s = scored.get(item.id)
    const handOut = canHandOut(item, { house, failedCount: item.failedAttempts ?? 0 })
    return { ...item, score: s?.score ?? 0, bucket: s?.bucket ?? 'BACKLOG', scoreParts: s?.parts ?? null, canHandOut: handOut.ok, handOutBlockers: handOut.reasons }
  })
}
