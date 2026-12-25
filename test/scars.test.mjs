import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const root = path.resolve(new URL('..', import.meta.url).pathname), source = path.join(root, 'src'), testDir = path.join(root, 'test')
const mutations = [
  ['loss-after-1-day', 'state.mjs', /now: 3/g, 'now: 1', 'triage.test.mjs'],
  ['incomplete-source-ages', 'state.mjs', /if \(completeSources === false\) return say\('triage', 'A source could not be read; frozen until the next clean round'\)/, 'if (false)', 'triage.test.mjs'],
  ['skip-hard-join', 'join.mjs', /export function hardJoin\(store, house, at, joinFn\) \{/, 'export function hardJoin(store, house, at, joinFn) { return 0 }\nexport function hardJoin_disabled(store, house, at, joinFn) {', 'join-hard.test.mjs'],
  ['uncited-goal-accepted', 'goals.mjs', /if \(gid && conf >= 0\.75 && evValid\)/, 'if (gid && conf >= 0.75)', 'goals.test.mjs'],
  ['double-claim-allowed', 'say.mjs', /where claim\.until <= \?4 or claim\.run = excluded\.run/, '', 'dependency.test.mjs'],
  ['prose-proof-accepted', 'say.mjs', /throw new Error\(`Show it: "\$\{ref\.slice\(0, 60\)\}" is not a valid proof[^`]+`\)/, "return { kind: 'prose', ref, ok: 1, checked_at: at, says: 'accepted' }", 'dependency.test.mjs'],
  ['private-leaks-on-all', 'privacy.mjs', /if \(item\?\.private === true \|\| item\?\.facts\?\.private === true \|\|/, 'if (false && item?.private === true || item?.facts?.private === true ||', 'privacy.test.mjs'],
  ['invalid-never-passes', 'privacy.mjs', /if \(!never\.ok\) return \{ allow: false, reason: never\.reason, stripQuote: true \}/, 'if (!never.ok) return { ok: true, list: [] }', 'privacy.test.mjs'],
  ['zombie-outranks-p0', 'score.mjs', /const decay = 2 - 12 \* clamp\(\(daysSince - patience\) \/ Math\.max\(7, patience \* 2\), 0, 1\)/, 'const decay = 60', 'v3.test.mjs'],
  ['settled-remote-orphan-leaks', 'sources.mjs', /and json_extract\(t\.payload_json, '\$\.settledAt'\) is null/, '', 'v3.test.mjs'],
  ['score-drift-triggers-sync', 'app.mjs', /const VOLATILE_SYNC_FIELDS = new Set\(\['Score'\]\)/, 'const VOLATILE_SYNC_FIELDS = new Set()', 'v3.test.mjs'],
  ['open-fails-on-closed-place', 'say.mjs', /update work set said_state = 'open'/, 'update work set said_state = null', 'v3.test.mjs'],
  ['projection-leaks-private', 'project.mjs', /const isPrivate = work\.private === true \|\| \(work\.places \?\? \[\]\)\.some\(\(place\) => place\.facts\?\.private === true \|\| place\.private === true\)/, 'const isPrivate = false', 'project.test.mjs'],
  ['projection-unverified-done-claims-built', 'project.mjs', /else if \(mergedPrs\.length > 0 \|\| buildProofs\.length > 0\)/, "else if (mergedPrs.length > 0 || buildProofs.length > 0 || work.state === 'done')", 'project.test.mjs'],
  ['agent-claim-pollutes-said-who', 'say.mjs', /if \(person\) \{\n        store\.run\('update work set said_who = \?, said_at = \?, said_from = \? where id = \?', holder, at, by \?\? holder, had\.id\)/, "if (true) {\n        store.run('update work set said_who = ?, said_at = ?, said_from = ? where id = ?', holder, at, by ?? holder, had.id)", 'v4-revolution.test.mjs'],
  ['system-file-proof-accepted', 'say.mjs', /if \(file && isSystemFilePath\(file\)\) \{/, 'if (false && file && isSystemFilePath(file)) {', 'v4-revolution.test.mjs'],
  ['api-mounts-fenced-house', 'api.mjs', /if \(house\?\.privacy\?\.fenced === true \|\| house\?\.app\?\.localOnly === true && house\?\.privacy\?\.fenced\) continue/, 'if (false) continue', 'v4-revolution.test.mjs'],
]
function run(dir, file) { return spawnSync('/bin/sh', ['-c', `cd ${JSON.stringify(dir)} && /opt/homebrew/bin/node --no-warnings test/${file}`], { encoding: 'utf8', timeout: 20000 }) }
test('each planted structural bug makes its targeted gate fail', (t) => {
  for (const [name, srcFile, pattern, replacement, target] of mutations) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `task-os-scar-${name}-`)); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); fs.cpSync(root, dir, { recursive: true, filter: (p) => !p.includes('node_modules') })
    const file = path.join(dir, 'src', srcFile), before = fs.readFileSync(file, 'utf8'), after = before.replace(pattern, replacement); assert.notEqual(after, before, `${name} mutation did not apply`); fs.writeFileSync(file, after); const result = run(dir, target); assert.notEqual(result.status, 0, `${name} was not caught\n${result.stdout}\n${result.stderr}`)
  }
})
