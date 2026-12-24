#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { houses, initHouse, openHouse } from '../src/house.mjs'
import { openStore } from '../src/store.mjs'
import { board, gather } from '../src/gather.mjs'
import { guess, road } from '../src/guess.mjs'
import { findWork, verbs } from '../src/say.mjs'
import { ago, line, page, STATE_WORDS } from '../src/words.mjs'
import { DISTANCE_WORDS, STATES } from '../src/state.mjs'

const HELP = `task-os: every open piece of work, read from where it already happens. Nobody has to keep it up to date.

  task-os                       what got lost, what waits on you, what is moving
  task-os [list] [words]        everything open, or what has these words (--state lost, --json)
  task-os show T-12             what was asked, in whose words, and every place it stands
  task-os goals                 the goals, near to far, and how far off each is guessed to be
  task-os add "<title>"         write one down (--distance now|month|year|ten|hundred)
  task-os take T-12 --who <n>   somebody is on it        task-os done T-12 --proof <link>
  task-os later T-12            not now                  task-os drop T-12 --why "<words>"
  task-os open T-12             it is not done after all
  task-os join T-3 T-12         the same work            task-os split T-12   it was not the same

  task-os gather                read everything once (--most 60 chats)     task-os guess   guess the goals again
  task-os serve                 the page, on this machine (--port 5495)    task-os mcp     the door for agents
  task-os app                   the house's own app: makes its screens and keeps them filled (docs/APP.md)
  task-os app link              a way in for you         task-os app agent <name>   a way in for an agent
  task-os demo                  a made-up harbour, to look around in
  task-os init <name> <folder>  a new house: its settings and database live there, never in the package

Several houses on one machine: --house <name>. What is read, and from where: house.json (docs/HOUSE.md).`

const { values: flag, positionals: said } = parseArgs({ allowPositionals: true, options: Object.fromEntries(['house', 'state', 'distance', 'who', 'proof', 'why', 'most', 'port', 'by', 'goal', 'quote'].map((name) => [name, { type: 'string' }]).concat(['json', 'help', 'force', 'version', 'follow'].map((name) => [name, { type: 'boolean' }]))) })
// Words that are no verb are looked for: "task-os phone test" is "task-os list phone test". With a T-12 behind it, it was a verb spelt wrong.
const VERBS = ['list', 'show', 'goals', 'add', 'take', 'done', 'later', 'drop', 'open', 'join', 'split', 'move', 'name', 'gather', 'guess', 'app', 'serve', 'mcp', 'demo', 'init', 'help']
const [verb, ...rest] = said.length && !VERBS.includes(said[0]) && !said.some((word) => /^T-\d+$/i.test(word)) ? ['list', ...said] : said
const print = (value) => console.log(flag.json ? JSON.stringify(value, null, 2) : value), by = flag.by ?? process.env.TASK_OS_BY ?? 'command line'
async function main() {
  if (flag.help || verb === 'help') return print(HELP)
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
  if (!flag.house && Object.keys(houses()).length > 1 && (!verb || ['list', 'goals', 'gather', 'guess', 'app'].includes(verb))) { for (const name of Object.keys(houses())) { const house = openHouse(name); if (!flag.json) print(`\n# ${house.name}`); await one(house) } return }
  return one(openHouse(flag.house))
}
/** `serve --follow`: stops when its own code is replaced, so whatever keeps it running starts the new one. */
function followCode() {
  const root = path.join(import.meta.dirname, '..'), now = () => ['src', 'web'].flatMap((folder) => fs.readdirSync(path.join(root, folder)).map((name) => fs.statSync(path.join(root, folder, name)).mtimeMs)).join(), had = now()
  setInterval(() => { let same = true; try { same = now() === had } catch { /* half way through being replaced */ } if (!same) process.exit(0) }, 60_000).unref()
}
async function one(house) {
  const store = openStore(house.db), all = () => board(store, house), show = (id) => { const at = findWork(store, id).id; return page(all().find((had) => had.id === at), house) }
  if (!verb) { const now = all(); if (flag.json) return print(now); const last = store.one('select at from run order by at desc'); for (const [state, most] of [['you', 8], ['lost', 10], ['moving', 8]]) { const some = now.filter((had) => had.state === state); if (some.length) print(`${STATE_WORDS[state]} (${some.length})\n${some.slice(0, most).map((had) => `  ${line(had)}`).join('\n')}`) } return print(`${STATES.filter((state) => ['quiet', 'next', 'later'].includes(state)).map((state) => `${now.filter((had) => had.state === state).length} ${STATE_WORDS[state].toLowerCase()}`).join(', ')}. ${last ? `Read ${ago((Date.now() - Date.parse(last.at)) / 864e5)}.` : 'Never read yet: task-os gather'}`) }
  if (verb === 'list') { const words = rest.join(' ').toLowerCase().split(/\s+/).filter(Boolean), some = all().filter((had) => (flag.state ? had.state === flag.state : !['done', 'dropped'].includes(had.state)) && words.every((word) => had.title.toLowerCase().includes(word))); return print(flag.json ? some : some.map(line).join('\n') || 'Nothing.') }
  if (verb === 'goals') { const goals = road(store, house, all()); return print(flag.json ? goals : goals.map((goal) => `${goal.n}. ${goal.title}\n   ${DISTANCE_WORDS[goal.distance]} · ${goal.done} of ${goal.of} done${goal.lost ? ` · ${goal.lost} lost` : ''}${goal.guesses.length ? ` · guessed ${goal.guesses.map((had) => `${Math.round(had.days)} days (${had.at.slice(0, 10)})`).join(' → ')}` : ''}`).join('\n')) }
  if (verb === 'show') return print(show(rest[0]))
  if (verb === 'add') return print(`${verbs.add(store, { title: rest.join(' '), distance: flag.distance, goal: flag.goal, who: flag.who, quote: flag.quote, by })} is written down.`)
  if (verb === 'join') return print(show(verbs.join(store, { id: rest[1], into: rest[0], by })))
  if (['done', 'drop', 'later', 'open', 'take', 'split', 'move', 'name'].includes(verb)) return print(show(verbs[verb](store, { id: rest[0], title: rest.slice(1).join(' '), proof: flag.proof, why: flag.why, who: flag.who, distance: flag.distance, by })))
  if (verb === 'gather') {
    const report = await gather(store, house, { most: Number(flag.most ?? 60), say: (words) => flag.json || console.error(words) })
    // The app comes last, and an app that doesn't answer never spoils the reading.
    if (house.app) try { const did = await (await import('../src/app.mjs')).appRound(store, house); flag.json || console.error(appSays(did)); report.faults.push(...did.faults) } catch (error) { report.faults.push(`the app: ${error.message}`) }
    print(flag.json ? report : `${report.made} new, ${report.joined} joined, ${report.finished} found finished, in ${Math.round(report.took / 1000)} s.${report.faults.length ? `\nNot read:\n${report.faults.map((fault) => `- ${fault}`).join('\n')}` : ''}`); if (Object.values(report.sources).length && Object.values(report.sources).every((source) => source.fault)) process.exitCode = 1
    return
  }
  if (verb === 'guess') return print(await guess(store, house, { force: flag.force }))
  if (verb === 'app') {
    const { agentFile, appRound, linkFor } = await import('../src/app.mjs')
    if (rest[0] === 'link') return print(await linkFor(house, rest[1]))
    if (rest[0] === 'agent') { const file = await agentFile(house, rest.slice(1).join(' ')); return print(`${file}\nIts program takes that file, for one: claude --mcp-config ${file}`) }
    return print(appSays(await appRound(store, house, { force: flag.force })))
  }
  if (verb === 'mcp') return (await import('../src/mcp.mjs')).listen(store, house)
  throw new Error(`No ${verb}. task-os help`)
}
const appSays = (did) => flag.json ? did : `${did.address}: ${did.sent} pieces sent, ${did.taken} taken back, ${did.screens} screens written${did.home ? `, ${did.home} kept at home` : ''}.${did.faults.length ? `\n${did.faults.map((fault) => `- ${fault}`).join('\n')}` : ''}`
main().catch((error) => { console.error(`task-os: ${error.message}`); process.exitCode = 1 })
