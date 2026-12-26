#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { houses, initHouse, openHouse } from '../src/house.mjs'
import { openStore } from '../src/store.mjs'
import { board, gather } from '../src/gather.mjs'
import { guess, road } from '../src/guess.mjs'
import { findWork, verbs } from '../src/say.mjs'
import { priorityRank, readyQueue } from '../src/score.mjs'
import { ago, line, page, STATE_WORDS } from '../src/words.mjs'
import { DISTANCE_WORDS, STATES } from '../src/state.mjs'

const HELP = `task-os: every open piece of work, read from where it already happens. Nobody has to keep it up to date.

  task-os                       what waits on you, to check, ready, lost, and moving
  task-os [list] [words]        everything open, or what has these words (--state lost, --priority P0, --json)
  task-os ready                 scored, unblocked, unclaimed frontier (far-work share protected)
  task-os next --who <n>        atomically pick & claim the top ready piece of work (--run <thread-id>)
  task-os show T-12             what was asked, score breakdown, claim, dependencies, proofs, and places
  task-os goals                 the goals, velocity, guesses and compression delta (was X -> now Y, -Z%)
  task-os add "<title>"         write one down (--distance now|month|year|ten|hundred --priority P0..P3 --due YYYY-MM-DD)
  task-os take T-12 --who <n>   atomically claim it (--run <thread-id>)   task-os release T-12   give it back
  task-os done T-12 --proof <u> verify proof & close                      task-os block T-12 T-5  T-12 needs T-5
  task-os later T-12 [--until]  snooze (optional YYYY-MM-DD wake date)    task-os drop T-12 --why "<words>"
  task-os triage T-12 --action  accept|done|drop|later|merge|distance     task-os priority T-12 P0
  task-os open T-12             open again                                task-os join T-3 T-12 / split T-12

  task-os gather                read everything once (--most 60 chats)    task-os guess      guess goals & velocity
  task-os project [--send]      project verified client status (task-os.client-status.v1; dry-run by default)
  task-os brief [--all] [--send] capped (<=5) probe-verified daily founder brief (--all unifies non-fenced houses)
  task-os compass [--static]    compact (<=200 tok) directional compass (focus goal, fleet leases, top ready, drift)
  task-os preflight --ask ".."  single-call collision, frozen-wall, and prior-failed-tries gate before editing
  task-os checkpoint T-12       extend claim (--status going) or hand off/stuck (--failed ".." --next "..")
  task-os split-work T-12       split parent work into subtasks (--parts "A|B|C") blocking parent until done
  task-os observe --sha <sha>   zero-trust git landing observer: verifies ancestry on main and closes cited T-N
  task-os fleet [--window 24]   live adoption radar (organic agent calls vs handshakes/hooks + T3 coverage)
  task-os api [--host] [--port] zero-trust Tailscale/loopback Bearer-token JSON-RPC server (--token-dir <dir>)
  task-os dispatch [--send]     check P0/P1 owner-thread escalations (dry-run by default; --digest for self-note)
  task-os benchmark [--rounds]  measure warm gather latency p95 & RSS against <15s / <500 MB gates
  task-os serve                 the page, on this machine (--port 5495)   task-os mcp [--remote <url>]  the door for agents
  task-os app                   the house's own app: screens & sync       task-os app link / app agent <name>
  task-os demo                  a made-up harbour, to look around in
  task-os init <name> <folder>  a new house: its settings and database live there, never in the package

Several houses on one machine: --house <name>. What is read, and from where: house.json (docs/HOUSE.md).`

const STRING_OPTS = ['house', 'state', 'distance', 'who', 'run', 'token', 'proof', 'why', 'most', 'port', 'by', 'goal', 'quote', 'priority', 'due', 'until', 'action', 'into', 'rounds', 'limit', 'max', 'id', 'repo', 'ask', 'paths', 'status', 'note', 'failed', 'next', 'parts', 'sha', 'dir', 'window', 'host', 'token-dir', 'token-file', 'remote', 'coordinator', 'check-id', 'request-id']
const BOOL_OPTS = ['json', 'help', 'force', 'version', 'follow', 'send', 'digest', 'warm', 'person', 'all', 'static']
const { values: flag, positionals: said } = parseArgs({
  allowPositionals: true,
  options: Object.fromEntries(STRING_OPTS.map((name) => [name, { type: 'string' }]).concat(BOOL_OPTS.map((name) => [name, { type: 'boolean' }]))),
})

// Words that are no verb are looked for: "task-os phone test" is "task-os list phone test". With a T-12 behind it, it was a verb spelt wrong.
const VERBS = ['list', 'ready', 'next', 'show', 'goals', 'add', 'take', 'claim', 'heartbeat', 'release', 'checkpoint', 'split-work', 'preflight', 'observe', 'fleet', 'api', 'done', 'later', 'drop', 'open', 'join', 'split', 'move', 'name', 'priority', 'due', 'goal', 'block', 'unblock', 'triage', 'gather', 'guess', 'project', 'brief', 'compass', 'dispatch', 'benchmark', 'app', 'serve', 'mcp', 'demo', 'init', 'help']
const [verb, ...rest] = said.length && !VERBS.includes(said[0]) && !said.some((word) => /^T-\d+$/i.test(word)) ? ['list', ...said] : said
const print = (value) => console.log(flag.json ? JSON.stringify(value, null, 2) : value), by = flag.by ?? process.env.TASK_OS_BY ?? 'command line'

async function main() {
  if (flag.help || verb === 'help') return print(HELP)
  const isolated = process.env.TASK_OS_ISOLATED_HOUSE
  if (isolated !== undefined) {
    if (verb !== 'api' || flag.all || (flag.house !== undefined && flag.house !== isolated)) {
      throw new Error('Isolated mode requires api with only the configured house')
    }
    if (!/^[a-z0-9][a-z0-9-]*$/.test(isolated) || !Object.hasOwn(houses(), isolated)) {
      throw new Error('Invalid or unregistered TASK_OS_ISOLATED_HOUSE')
    }
    flag.house = isolated
  }
  if (verb === 'demo') {
    const { server } = await import('../src/serve.mjs'), house = { ...openHouse(path.join(import.meta.dirname, '../examples/quay/house.json')), db: ':memory:' }, store = openStore(house.db), port = Number(flag.port ?? 5494)
    await gather(store, house)
    return server([house], { stores: [store] }).listen(port, '127.0.0.1', () => print(`Quay, a made-up harbour: http://localhost:${port}`))
  }
  if (verb === 'init') { const at = initHouse(rest[0], rest[1] ?? '.'); return print(`${at}\nTell it where work happens (docs/HOUSE.md), then: task-os gather`) }
  if (verb === 'serve') {
    const { server } = await import('../src/serve.mjs'), open = (flag.house ? flag.house.split(',') : Object.keys(houses())).map(openHouse), port = Number(flag.port ?? 5495)
    if (!open.length) throw new Error('No house on this machine yet: task-os init <name> <folder>')
    if (flag.follow) followCode()
    return server(open).listen(port, '127.0.0.1', () => print(`${open.map((one) => one.name).join(' and ')}: http://localhost:${port}`))
  }
  if (verb === 'api') {
    const { createApiServer } = await import('../src/api.mjs')
    const { home } = await import('../src/house.mjs')
    const open = (flag.house ? flag.house.split(',') : Object.keys(houses())).map(openHouse)
    if (!open.length) throw new Error('No house on this machine yet: task-os init <name> <folder>')
    const host = flag.host ?? '127.0.0.1'
    const port = Number(flag.port ?? 18442)
    const tokenDir = home(flag['token-dir'] ?? '~/.config/task-os/tokens')
    const { server, mounted, coordinator, busy } = createApiServer(open, { host, tokenDir, coordinator: flag.coordinator })
    if (!mounted.length) throw new Error(`No non-fenced house with a token in ${tokenDir} could be mounted`)
    if (flag.follow) followCode(busy)
    return server.listen(port, host, () => console.error(`task-os api (${coordinator}) listening on http://${host}:${port} · houses: ${mounted.join(', ')}`))
  }
  if (verb === 'mcp' && flag.remote) {
    const { listenRemote } = await import('../src/api.mjs')
    const { home } = await import('../src/house.mjs')
    const tokenFile = flag['token-file'] ? home(flag['token-file']) : null
    const token = process.env.TASK_OS_TOKEN ?? (tokenFile && fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : null)
    return listenRemote({ url: flag.remote, token, coordinator: flag.coordinator ?? null })
  }
  if (verb === 'brief' && flag.all && !flag.house) {
    const { briefAll } = await import('../src/dispatch.mjs')
    const entries = Object.keys(houses()).map((name) => { const house = openHouse(name); return { house, store: openStore(house.db) } })
    const out = await briefAll(entries, { dryRun: !flag.send, maxItems: Number(flag.max ?? 5) })
    return print(flag.json ? out : `${out.dryRun ? '[DRY RUN] ' : out.sent ? '[SENT] ' : `[SKIPPED: ${out.why}] `}${out.text}`)
  }
  if (!flag.house && Object.keys(houses()).length > 1 && (!verb || ['list', 'ready', 'goals', 'gather', 'guess', 'project', 'brief', 'compass', 'fleet', 'dispatch', 'benchmark', 'app'].includes(verb))) {
    for (const name of Object.keys(houses())) { const house = openHouse(name); if (!flag.json) print(`\n# ${house.name}`); await one(house) }
    return
  }
  return one(openHouse(flag.house))
}

/** `--follow`: stops when its own code is replaced, so whatever keeps it running starts the new one. An answer under way goes out first. */
function followCode(busy = () => false) {
  const root = path.join(import.meta.dirname, '..'), now = () => ['src', 'web'].flatMap((folder) => fs.readdirSync(path.join(root, folder)).map((name) => fs.statSync(path.join(root, folder, name)).mtimeMs)).join(), had = now()
  const look = setInterval(() => {
    let same = true
    try { same = now() === had } catch { /* half way through being replaced */ }
    if (same) return
    clearInterval(look)
    const latest = Date.now() + 180_000, leave = () => { if (busy() && Date.now() < latest) setTimeout(leave, 250); else process.exit(0) }
    leave()
  }, 60_000).unref()
}

async function one(house) {
  const store = openStore(house.db), all = () => board(store, house), show = (id) => { const at = findWork(store, id).id; return page(all().find((had) => had.id === at), house) }
  if (!verb) {
    const now = all(); if (flag.json) return print(now)
    const last = store.one('select at from run order by at desc')
    for (const [state, most] of [['you', 8], ['review', 6], ['lost', 10], ['moving', 8]]) {
      const some = now.filter((had) => had.state === state).sort((a, z) => priorityRank(a.priority) - priorityRank(z.priority) || (z.score ?? 0) - (a.score ?? 0))
      if (some.length) print(`${STATE_WORDS[state]} (${some.length})\n${some.slice(0, most).map((had) => `  ${line(had)}`).join('\n')}`)
    }
    const ready = readyQueue(now, { limit: 5 })
    if (ready.length) print(`Ready next (${readyQueue(now, { limit: 500 }).length})\n${ready.map((had) => `  ${line(had)}`).join('\n')}`)
    return print(`${STATES.filter((state) => ['triage', 'blocked', 'quiet', 'next', 'later'].includes(state)).map((state) => `${now.filter((had) => had.state === state).length} ${STATE_WORDS[state].toLowerCase()}`).join(', ')}. ${last ? `Read ${ago((Date.now() - Date.parse(last.at)) / 864e5)}.` : 'Never read yet: task-os gather'}`)
  }
  if (verb === 'list') {
    const words = rest.join(' ').toLowerCase().split(/\s+/).filter(Boolean)
    const some = all().filter((had) => (flag.state ? had.state === flag.state : !['done', 'dropped'].includes(had.state)) && (!flag.priority || had.priority === flag.priority.toUpperCase()) && words.every((word) => had.title.toLowerCase().includes(word))).sort((a, z) => priorityRank(a.priority) - priorityRank(z.priority) || (z.score ?? 0) - (a.score ?? 0))
    return print(flag.json ? some : some.map(line).join('\n') || 'Nothing.')
  }
  if (verb === 'ready') {
    const queue = readyQueue(all(), { limit: Number(flag.limit ?? 20), distance: flag.distance, find: rest.join(' ') || null })
    return print(flag.json ? queue : queue.map(line).join('\n') || 'Nothing ready.')
  }
  if (verb === 'next') {
    const who = flag.who ?? by
    const queue = readyQueue(all(), { limit: 25, distance: flag.distance, find: rest.join(' ') || null })
    for (const item of queue) {
      try {
        const claim = verbs.claim(store, { id: item.id, who, run: flag.run ?? who, by: who })
        return print(flag.json ? claim : `Claimed ${claim.id} (token ${claim.token})\n${show(claim.id)}`)
      } catch { /* raced */ }
    }
    return print(flag.json ? null : 'Nothing ready to claim.')
  }
  if (verb === 'goals') {
    const goals = road(store, house, all())
    return print(flag.json ? goals : goals.map((goal) => {
      const vel = goal.velocity ? ` · ${goal.velocity.closedPerWeek} units/wk (forecast ${goal.velocity.forecastDays}d)` : ''
      const comp = goal.compression ? ` · ${goal.compression.text}` : goal.guesses.length ? ` · guessed ${goal.guesses.map((had) => `${Math.round(had.days)} days (${had.at.slice(0, 10)})`).join(' → ')}` : ''
      return `${goal.n}. ${goal.title}\n   ${DISTANCE_WORDS[goal.distance]} · ${goal.done} of ${goal.of} done${goal.lost ? ` · ${goal.lost} lost` : ''}${vel}${comp}`
    }).join('\n'))
  }
  if (verb === 'show') return print(show(rest[0]))
  if (verb === 'add') return print(`${verbs.add(store, { title: rest.join(' '), distance: flag.distance, goal: flag.goal, who: flag.who, quote: flag.quote, priority: flag.priority, due: flag.due, by })} is written down.`)
  if (verb === 'join') return print(show(verbs.join(store, { id: rest[1], into: rest[0], by })))
  if (verb === 'block') return print(show(verbs.need(store, { id: rest[0], needs: rest[1], why: flag.why, by })))
  if (verb === 'unblock') return print(show(verbs.unneed(store, { id: rest[0], needs: rest[1], by })))
  if (verb === 'priority') return print(show(verbs.priority(store, { id: rest[0], priority: rest[1] ?? flag.priority, by })))
  if (verb === 'due') return print(show(verbs.due(store, { id: rest[0], due: rest[1] ?? flag.due, by })))
  if (verb === 'goal') return print(show(verbs.goal(store, { id: rest[0], goal: rest[1] ?? flag.goal, by })))
  if (verb === 'triage') return print(show(verbs.triage(store, { id: rest[0], action: flag.action ?? rest[1] ?? 'accept', distance: flag.distance, into: flag.into, until: flag.until, why: flag.why, proof: flag.proof, by, person: true, house })))
  if (verb === 'claim') { const c = verbs.claim(store, { id: rest[0], who: flag.who ?? by, run: flag.run ?? flag.who ?? by, via: 'cli', house, by: flag.who ?? by, person: flag.person, request_id: flag['request-id'] }); return print(flag.json ? c : `${c.id} claimed (token ${c.token}, until ${new Date(c.until).toISOString()})`) }
  if (verb === 'heartbeat') { const c = verbs.heartbeat(store, { id: rest[0], token: flag.token ? Number(flag.token) : undefined, run: flag.run, by }); return print(flag.json ? c : `${c.work} extended until ${new Date(c.until).toISOString()}`) }
  if (verb === 'checkpoint') {
    const out = verbs.checkpoint(store, {
      id: rest[0],
      status: flag.status ?? 'going',
      note: flag.note ?? (rest.slice(1).join(' ') || null),
      failed: flag.failed ? flag.failed.split('|').map((s) => s.trim()).filter(Boolean) : [],
      next: flag.next ?? null,
      token: flag.token ? Number(flag.token) : undefined,
      run: flag.run,
      by,
      request_id: flag['request-id'],
    })
    return print(flag.json ? out : `${out.id} checkpoint (${out.status})${out.released ? ' — released' : ` until ${out.until}`}`)
  }
  if (verb === 'split-work') {
    const parts = flag.parts ? flag.parts.split('|').map((s) => s.trim()).filter(Boolean) : rest.slice(1)
    const out = verbs.splitWork(store, { id: rest[0], parts, house, by, request_id: flag['request-id'] })
    return print(flag.json ? out : `${out.parent} split into ${out.children.join(', ')}`)
  }
  if (verb === 'preflight') {
    const out = verbs.preflight(store, house, {
      ask: flag.ask ?? (rest.join(' ') || ''),
      id: flag.id ?? null,
      repo: flag.repo ?? null,
      paths: flag.paths ? flag.paths.split(',').map((s) => s.trim()).filter(Boolean) : [],
      run: flag.run ?? null,
    })
    return print(flag.json ? out : `PREFLIGHT action=${out.action}${out.repo ? ` · repo=${out.repo}` : ''}${out.walls.length ? `\nWALLS: ${out.walls.map((w) => `${w.id}: ${w.reason}`).join(' | ')}` : ''}${out.collisions.length ? `\nCOLLISIONS: ${out.collisions.map((c) => `${c.who} (${c.reason})`).join(' | ')}` : ''}${out.packet ? `\n\n${out.packet}` : ''}`)
  }
  if (verb === 'observe') {
    const out = verbs.observe(store, house, { sha: flag.sha ?? rest[0], repo: flag.repo ?? null, dir: flag.dir ?? null })
    return print(flag.json ? out : `Observed ${out.sha.slice(0, 10)} on ${out.base}: closed ${out.closed.length ? out.closed.join(', ') : 'none'}${out.skipped.length ? ` (skipped ${out.skipped.map((s) => s.id).join(', ')})` : ''}`)
  }
  if (verb === 'fleet') {
    const { fleetReport, formatFleet } = await import('../src/fleet.mjs')
    const out = fleetReport(store, house, { windowHours: Number(flag.window ?? 24) })
    return print(flag.json ? out : formatFleet(out))
  }
  if (verb === 'release') return print(show(verbs.release(store, { id: rest[0], token: flag.token ? Number(flag.token) : undefined, run: flag.run, force: flag.force, person: flag.person, by })))
  if (['done', 'drop', 'later', 'open', 'take', 'split', 'move', 'name'].includes(verb)) {
    return print(show(verbs[verb](store, { id: rest[0], title: rest.slice(1).join(' '), proof: flag.proof, checkId: flag['check-id'], why: flag.why, who: flag.who, run: flag.run, token: flag.token ? Number(flag.token) : undefined, distance: flag.distance, until: flag.until, person: flag.person, house, by, request_id: flag['request-id'] })))
  }
  if (verb === 'gather') {
    const report = await gather(store, house, { most: Number(flag.most ?? 60), say: (words) => flag.json || console.error(words) })
    // The app comes last, and an app that doesn't answer never spoils the reading. Skipped when `app.enabled === false`.
    if (house.app?.link && house.app?.enabled !== false) try { const did = await (await import('../src/app.mjs')).appRound(store, house); flag.json || console.error(appSays(did)); report.faults.push(...did.faults) } catch (error) { report.faults.push(`the app: ${error.message}`) }
    // Run enabled status projections independently of unrelated gather faults (skip only if a projection's own source failed).
    if (house.projections?.some((p) => p.enabled !== false)) {
      try {
        const failedSources = new Set(Object.entries(report.sources).filter(([, s]) => s.fault).map(([id]) => id))
        const { runProjections } = await import('../src/project.mjs')
        const proj = runProjections(store, house, { send: true, failedSources })
        report.projections = proj.results
        report.faults.push(...proj.faults)
      } catch (error) { report.faults.push(`projections: ${error.message}`) }
    }
    const projNote = report.projections?.length ? ` Projections: ${report.projections.map((r) => `${r.id}=${r.status}(${r.items})`).join(', ')}.` : ''
    print(flag.json ? report : `${report.made} new, ${report.hardJoined ?? 0} hard-joined (${report.joined} total), ${report.prBound ?? 0} PRs bound, ${report.finished} found finished, in ${Math.round(report.took / 1000)} s.${projNote}${report.faults.length ? `\nNot read:\n${report.faults.map((fault) => `- ${fault}`).join('\n')}` : ''}`)
    if (Object.values(report.sources).length && Object.values(report.sources).every((source) => source.fault)) process.exitCode = 1
    return
  }
  if (verb === 'project') {
    const { runProjections } = await import('../src/project.mjs')
    const out = runProjections(store, house, { send: Boolean(flag.send), force: Boolean(flag.force), only: flag.id || null })
    if (out.faults.length) process.exitCode = 1
    return print(flag.json ? out : out.results.length
      ? out.results.map((r) => `${r.id}: ${r.status} (${r.items} item(s)${r.skipped?.private ? `, ${r.skipped.private} private skipped` : ''}${r.error ? ` — ${r.error}` : ''})${r.payload?.items?.length ? `\n${r.payload.items.map((i) => `  - ${i.external_id} (${i.work_id}) -> ${i.stage} [${i.evidence_kind} @ ${i.evidence_at.slice(0, 10)}]`).join('\n')}` : ''}`).join('\n')
      : 'No projections configured in house.json.')
  }
  if (verb === 'guess') return print(await guess(store, house, { force: flag.force }))
  if (verb === 'brief') {
    const { brief } = await import('../src/dispatch.mjs')
    const out = await brief(store, house, { dryRun: !flag.send, maxItems: Number(flag.max ?? 5) })
    return print(flag.json ? out : `${out.dryRun ? '[DRY RUN] ' : out.sent ? '[SENT] ' : `[SKIPPED: ${out.why}] `}${out.text}`)
  }
  if (verb === 'compass') {
    const { formatCompass, fullCompass, staticCompass } = await import('../src/compass.mjs')
    const data = flag.static ? staticCompass(house) : fullCompass(store, house, { repo: flag.repo, limit: Number(flag.limit ?? 3) })
    return print(flag.json ? data : formatCompass(data))
  }
  if (verb === 'dispatch') {
    const { dispatch } = await import('../src/dispatch.mjs')
    const out = await dispatch(store, house, { dryRun: !flag.send, digest: Boolean(flag.digest) })
    return print(flag.json ? out : `${out.dryRun ? '[DRY RUN] ' : ''}${out.candidates} urgent candidate(s), ${out.actions.length} owner dispatch(es), ${out.skipped.length} to digest.${out.actions.map((a) => `\n- ${a.id} [${a.priority}] -> ${a.area} (${a.threadId})`).join('')}${out.digest ? `\n\nDigest:\n${out.digest.text}` : ''}`)
  }
  if (verb === 'benchmark') {
    const rounds = Math.max(1, Number(flag.rounds ?? 3)), times = [], rssMb = []
    for (let i = 0; i < rounds; i++) {
      const r = await gather(store, house, { most: 0, ask: flag.warm ? (async () => { throw new Error('warm round called model') }) : undefined })
      times.push(r.took); rssMb.push(Math.round((process.memoryUsage().rss / 1048576) * 10) / 10)
    }
    const sorted = [...times].sort((a, b) => a - b), p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)], maxRss = Math.max(...rssMb)
    const ok = p95 < 15_000 && maxRss < 500
    print(flag.json ? { house: house.id, rounds, times_ms: times, p95_ms: p95, max_rss_mb: maxRss, ok } : `${house.name}: ${rounds} round(s), p95=${p95} ms (<15000), max RSS=${maxRss} MB (<500) -> ${ok ? 'PASS' : 'FAIL'}`)
    if (!ok) process.exitCode = 1
    return
  }
  if (verb === 'app') {
    const { agentFile, appRound, linkFor } = await import('../src/app.mjs')
    if (rest[0] === 'link') return print(await linkFor(house, rest[1]))
    if (rest[0] === 'agent') { const file = await agentFile(house, rest.slice(1).join(' ')); return print(`${file}\nIts program takes that file, for one: claude --mcp-config ${file}`) }
    return print(appSays(await appRound(store, house, { force: flag.force })))
  }
  if (verb === 'mcp') return (await import('../src/mcp.mjs')).listen(store, house)
  throw new Error(`No ${verb}. task-os help`)
}
const appSays = (did) => flag.json ? did : `${did.address}: ${did.sent} pieces sent${did.queued ? `, ${did.queued} queued` : ''}, ${did.taken} taken back, ${did.screens} screens written${did.home ? `, ${did.home} kept at home` : ''}.${did.faults.length ? `\n${did.faults.map((fault) => `- ${fault}`).join('\n')}` : ''}`
main().catch((error) => { console.error(`task-os: ${error.message}`); process.exitCode = 1 })
