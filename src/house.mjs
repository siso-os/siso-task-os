// A house is one business: a settings file, and a database beside it. The package holds neither.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { compileNever } from './privacy.mjs'

export const home = (p, from = '.') => (p?.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p && path.resolve(from, p))
export const KINDS = ['chats', 'saved-chats', 'github', 'steps', 'command', 'orphans', 'leases', 'claude-tasks']

/** Where houses are listed on this machine: name → settings file. */
export const LIST = process.env.TASK_OS_HOUSES ? home(process.env.TASK_OS_HOUSES) : path.join(os.homedir(), '.config/task-os/houses.json')
export const houses = () => (fs.existsSync(LIST) ? JSON.parse(fs.readFileSync(LIST, 'utf8')) : {})

export function openHouse(asked) {
  const all = houses(), names = Object.keys(all)
  const file = asked ? (all[asked] ?? (asked.endsWith('.json') ? asked : null)) : names.length === 1 ? all[names[0]] : null
  if (!file) throw new Error(names.length ? `Say which house: --house ${names.join(' | ')}` : 'No house on this machine yet: task-os init <name>')
  const at = home(file), house = JSON.parse(fs.readFileSync(at, 'utf8')), wrong = check(house)
  if (wrong.length) throw new Error(`${at}: ${wrong.join('; ')}`)
  const folder = path.dirname(at)
  return { ...house, file: at, folder, db: home(house.db ?? 'task-os.db', folder) }
}

export function check(house) {
  const wrong = []
  if (!/^[a-z0-9-]+$/.test(house.id ?? '')) wrong.push('id: small letters, figures and dashes')
  if (!house.name) wrong.push('name is missing')
  if (!Array.isArray(house.sources)) wrong.push('sources is not a list')
  const seen = new Set()
  for (const one of house.sources ?? []) {
    if (!KINDS.includes(one.kind)) wrong.push(`source kind ${one.kind} is none of ${KINDS.join(', ')}`)
    if (!one.id || seen.has(one.id)) wrong.push(`every source needs an id of its own (${one.id ?? one.kind})`)
    seen.add(one.id)
    for (const pat of [one.never, one.live?.never].filter(Boolean)) {
      const compiled = compileNever(pat)
      if (!compiled.ok) wrong.push(`${one.id}: ${compiled.reason}`)
    }
  }
  if (house.privacy?.never) {
    const compiled = compileNever(house.privacy.never)
    if (!compiled.ok) wrong.push(`privacy: ${compiled.reason}`)
  }
  if (house.goal_map != null && !Array.isArray(house.goal_map)) wrong.push('goal_map must be a list of rules')
  if (house.walls !== undefined && !Array.isArray(house.walls)) wrong.push('walls must be a list')
  if (house.checks !== undefined && (!house.checks || typeof house.checks !== 'object' || Array.isArray(house.checks))) {
    wrong.push('checks must be an object mapping check id to { cmd, repo }')
  }
  if (house.proof_roots !== undefined && !Array.isArray(house.proof_roots)) wrong.push('proof_roots must be a list')
  if (house.repo_aliases !== undefined && (!house.repo_aliases || typeof house.repo_aliases !== 'object' || Array.isArray(house.repo_aliases))) {
    wrong.push('repo_aliases must be an object')
  }
  if (house.projections !== undefined) {
    if (!Array.isArray(house.projections)) wrong.push('projections is not a list')
    const projSeen = new Set()
    for (const proj of Array.isArray(house.projections) ? house.projections : []) {
      if (!proj?.id || projSeen.has(proj.id)) wrong.push(`every projection needs an id of its own (${proj?.id ?? '?'})`)
      projSeen.add(proj?.id)
      if (!proj?.source || typeof proj.source !== 'string') wrong.push(`projection ${proj?.id ?? '?'}: source is missing`)
      if (!Array.isArray(proj?.run) || !proj.run.length || proj.run.some((part) => typeof part !== 'string' || !part)) {
        wrong.push(`projection ${proj?.id ?? '?'}: run must be a non-empty command array`)
      }
      if (proj?.never_regex !== undefined) {
        const compiled = compileNever(proj.never_regex)
        if (!compiled.ok) wrong.push(`projection ${proj?.id ?? '?'}: ${compiled.reason}`)
      }
    }
  }
  return wrong
}

export function initHouse(id, folder) {
  const at = path.join(home(folder), 'house.json')
  if (fs.existsSync(at)) throw new Error(`${at} is there already`)
  const house = { id, name: id[0].toUpperCase() + id.slice(1), people: ['me'], quiet: { now: 2, month: 7, year: 30, ten: 120, hundred: 365 }, sources: [] }
  const wrong = check(house)
  if (wrong.length) throw new Error(wrong.join('; '))
  fs.mkdirSync(path.dirname(at), { recursive: true, mode: 0o700 })
  fs.writeFileSync(at, JSON.stringify(house, null, 2) + '\n', { mode: 0o600 })
  fs.mkdirSync(path.dirname(LIST), { recursive: true })
  fs.writeFileSync(LIST, JSON.stringify({ ...houses(), [id]: at }, null, 2) + '\n')
  return at
}
