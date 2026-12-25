// Work that needs other programs (a house check, git, a look in another app's database) is written once, as a generator that yields each program it wants run.
// `runSteps` runs them and waits: the command line. `runStepsAsync` leaves the event loop free: the API and the MCP door, where one agent's
// 60-second check used to hold up every other agent. Between two programs, and after the last, a generator is never interrupted.
import { spawn, spawnSync } from 'node:child_process'

const MOST_OUTPUT = 16 * 1024 * 1024
const KILL_AFTER_MS = 2000

/** Runs a generator to its end, waiting for each program. A program that fails, hangs or isn't there answers with a status, never an error. */
export function runSteps(steps) {
  let at = steps.next()
  while (!at.done) {
    const { cmd, args, cwd, env, timeout } = at.value
    const got = spawnSync(cmd, args, { cwd, env, timeout, encoding: 'utf8', maxBuffer: MOST_OUTPUT, stdio: ['ignore', 'pipe', 'pipe'] })
    at = steps.next({ status: got.error ? got.status || 1 : got.status ?? 1, stdout: got.stdout ?? '', stderr: got.stderr ?? '', timedOut: got.error?.code === 'ETIMEDOUT' })
  }
  return at.value
}

/** The same, with the event loop free in between. */
export async function runStepsAsync(steps) {
  let at = steps.next()
  while (!at.done) at = steps.next(await (at.value.oneAtATime ? inLine(at.value) : start(at.value)))
  return at.value
}

// A house check can be a whole test suite, so two never run at once, however many agents finish together.
let last = Promise.resolve()
const inLine = (program) => { last = last.then(() => start(program)); return last }

function start({ cmd, args, cwd, env, timeout }) {
  return new Promise((answer) => {
    // Its own process group, so a check that runs out of time takes the programs it started with it.
    let child
    try { child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }) } catch (error) { return answer({ status: 1, stdout: '', stderr: error.message, timedOut: false }) }
    const out = [], err = []
    let size = 0, timedOut = false, stopped = false, killer
    const signal = (name) => { try { process.kill(-child.pid, name) } catch { /* gone already */ } }
    const stop = () => {
      if (stopped) return
      stopped = true
      signal('SIGTERM')
      killer = setTimeout(() => { signal('SIGKILL'); child.stdout.destroy(); child.stderr.destroy() }, KILL_AFTER_MS)
    }
    const timer = setTimeout(() => { timedOut = true; stop() }, timeout)
    const end = (status) => {
      clearTimeout(timer); clearTimeout(killer)
      answer({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut })
    }
    for (const [stream, into] of [[child.stdout, out], [child.stderr, err]]) {
      stream.on('data', (chunk) => { size += chunk.length; if (size > MOST_OUTPUT) stop(); else into.push(chunk) })
    }
    child.on('error', () => end(1))
    child.on('close', (code) => end(stopped ? code || 1 : code ?? 1))
  })
}
