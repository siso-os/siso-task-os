import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { openStore } from '../src/store.mjs'

test('the page opens while a round is writing: it waits its turn', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'task-os-')), file = path.join(folder, 'task-os.db')
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }))
  // Another program has a new file open and is in the middle of writing, as the round is when both start together.
  const other = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `import { DatabaseSync } from 'node:sqlite'
    const db = new DatabaseSync(${JSON.stringify(file)}); db.exec('begin exclusive; create table t (a)'); console.log('held'); setTimeout(() => { db.exec('commit'); db.close() }, 300)`])
  await new Promise((go) => other.stdout.once('data', go))
  const store = openStore(file)
  assert.equal(store.one('pragma journal_mode').journal_mode, 'wal'); store.close()
})
