// Counts T3 Code's runs and hand-offs since a time: `node t3-count.mjs <database> <since> <newest rows to look at>`, one line of JSON.
// A program of its own, because that database is many gigabytes and not ours: read inside the API, a slow disk held up every agent for 40 seconds.
import { DatabaseSync } from 'node:sqlite'

const [file, since, tail] = process.argv.slice(2)
const db = new DatabaseSync(file, { readOnly: true })
db.exec('pragma busy_timeout = 5000')
const newest = (table) => db.prepare(`select coalesce(max(rowid), 0) m from ${table}`).get()?.m ?? 0
const tables = new Set(db.prepare("select name from sqlite_master where type = 'table'").all().map((r) => r.name))
const RUNS = 'orchestration_v2_projection_runs', HANDOFFS = 'orchestration_v2_projection_context_handoffs'
let value = null
if (tables.has(RUNS)) {
  // Only the newest rows: a full scan of a multi-GB database took 73 s.
  const row = db.prepare(`select count(*) total, count(distinct thread_id) threads from ${RUNS} where rowid > ? and requested_at >= ?`).get(Math.max(0, newest(RUNS) - Number(tail)), since)
  let handoffs = null
  if (tables.has(HANDOFFS)) {
    const cols = new Set(db.prepare(`pragma table_info(${HANDOFFS})`).all().map((c) => c.name))
    const tsCol = cols.has('updated_at') ? 'updated_at' : cols.has('created_at') ? 'created_at' : null
    handoffs = tsCol
      ? db.prepare(`select count(*) n from ${HANDOFFS} where rowid > ? and ${tsCol} >= ?`).get(Math.max(0, newest(HANDOFFS) - 2000), since)?.n ?? 0
      : db.prepare(`select count(*) n from ${HANDOFFS}`).get()?.n ?? 0
  }
  value = { runs: row?.total ?? 0, threads: row?.threads ?? 0, handoffs }
}
db.close()
console.log(JSON.stringify(value))
