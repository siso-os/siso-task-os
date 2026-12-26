// Zero-trust Tailscale/loopback HTTP RPC API (`task-os api`) and thin remote MCP bridge (`task-os mcp --remote`).
// Hard security boundaries:
// 1. Bind ONLY to loopback (127.0.0.1 / ::1) or Tailscale CGNAT (100.64.0.0/10) / Tailscale ULA (fd7a:115c:a1e0::/48).
// 2. Physically unmount any house with `privacy.fenced === true` (returns 404, never opened).
// 3. Per-house Bearer token verified with `timingSafeEqual` (zero cross-house access).
// 4. Remote bridge NEVER falls back to a local SQLite DB (prevents split-brain).
import { timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { answerAsync } from './mcp.mjs'
import { houseRequest } from './house-api.mjs'
import { openStore } from './store.mjs'

const MAX_BODY_BYTES = 256 * 1024
// A house check may run for a minute, and may first wait for another one to end.
const ANSWER_MS = 45_000, CHECK_ANSWER_MS = 150_000

/** True only for loopback or Tailscale IPv4 CGNAT (100.64.0.0/10) / IPv6 ULA (fd7a:115c:a1e0::/48). */
export function isSafeBindHost(rawHost) {
  const host = String(rawHost ?? '').trim().toLowerCase()
  if (!host) return false
  if (host === '127.0.0.1' || host === '::1' || host === 'localhost') return true
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number)
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false
    if (a === 127) return true
    // Tailscale CGNAT 100.64.0.0/10 -> 100.64..100.127
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  if (host.startsWith('fd7a:115c:a1e0:')) return true
  return false
}

function tokenEquals(provided, expected) {
  if (!provided || !expected) return false
  const a = Buffer.from(String(provided), 'utf8')
  const b = Buffer.from(String(expected), 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function loadHouseToken(houseId, { tokens = {}, tokenDir = null } = {}) {
  if (Object.hasOwn(tokens, houseId) && tokens[houseId]) return String(tokens[houseId]).trim()
  if (tokenDir) {
    const file = path.join(tokenDir, `${houseId}.token`)
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim()
  }
  return null
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { statusCode: 413 }))
        // Drain the remaining bytes so the client receives the 413.
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (total > MAX_BODY_BYTES) return
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw.trim()) return resolve({})
      try { resolve(JSON.parse(raw)) } catch { reject(Object.assign(new Error('invalid JSON body'), { statusCode: 400 })) }
    })
    req.on('error', reject)
  })
}

/**
 * Create a Tailscale/loopback-safe HTTP server exposing per-house JSON-RPC endpoints:
 * - `POST /house/:id/rpc` (per-house Bearer token required)
 * - `GET /health` (loopback or valid token for any mounted house)
 */
export function createApiServer(houseEntries, {
  host = '127.0.0.1',
  tokens = {},
  tokenDir = null,
  coordinator = `task-os-${os.hostname()}`,
  stores = null,
  isolatedHouse = process.env.TASK_OS_ISOLATED_HOUSE,
} = {}) {
  if (!isSafeBindHost(host)) {
    throw new Error(`Refusing to bind task-os api to non-loopback/non-Tailscale host "${host}"`)
  }
  if (isolatedHouse !== undefined && (typeof isolatedHouse !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(isolatedHouse)
    || houseEntries.filter((house) => house.id === isolatedHouse).length !== 1)) {
    throw new Error('Invalid or ambiguous isolated house')
  }
  const mounted = new Map()
  const stats = new Map()
  const startedAt = Date.now()
  let answering = 0

  for (let i = 0; i < houseEntries.length; i++) {
    const house = houseEntries[i]
    if (isolatedHouse !== undefined && house.id !== isolatedHouse) continue
    // Hard fence: privacy.fenced houses are NEVER mounted on the network API.
    if (house?.privacy?.fenced === true || house?.app?.localOnly === true && house?.privacy?.fenced) continue
    const token = loadHouseToken(house.id, { tokens, tokenDir })
    if (isolatedHouse !== undefined && !/^[a-zA-Z0-9._~+/-]{32,}=*$/.test(token ?? '')) {
      throw new Error('Isolated house requires a bearer token of at least 32 characters')
    }
    if (!token) continue
    const store = stores?.[i] ?? openStore(house.db)
    mounted.set(house.id, { house, store, token, ownsStore: !stores?.[i] })
    stats.set(house.id, { handshakes: 0, discovery: 0, toolCalls: 0, toolWrites: 0, toolErrors: 0 })
  }

  const isolated = mounted.get(isolatedHouse)
  if (isolatedHouse !== undefined && !isolated) throw new Error('Cannot serve a fenced house')
  const send = (res, status, body) => {
    const text = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) })
    res.end(text)
  }

  const srv = http.createServer(async (req, res) => {
    let url
    try { url = new URL(req.url ?? '/', 'http://localhost') }
    catch { return send(res, 400, { error: 'invalid URL' }) }
    const auth = String(req.headers.authorization ?? '')
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : null

    // Exclusive route table. Even local callers cannot reach health, RPC or the board.
    if (isolated) {
      res.setHeader('cache-control', 'no-store')
      if (!bearer) return send(res, 401, { error: 'missing bearer token' })
      if (!tokenEquals(bearer, isolated.token)) return send(res, 403, { error: 'forbidden' })
      answering++
      try {
        const [status, body] = await houseRequest(isolated, req, url, readJsonBody)
        return send(res, status, body)
      } catch (error) {
        const status = error.statusCode ?? 500
        return send(res, status, { error: status === 500 ? 'request failed' : error.message })
      } finally { answering-- }
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      const remote = String(req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
      const isLocal = remote === '127.0.0.1' || remote === '::1'
      const authed = bearer && [...mounted.values()].some((m) => tokenEquals(bearer, m.token))
      if (!isLocal && !authed) return send(res, 401, { error: 'unauthorized' })
      return send(res, 200, {
        ok: true,
        coordinator,
        host,
        uptime_s: Math.round((Date.now() - startedAt) / 1000),
        houses: Object.fromEntries([...mounted.keys()].map((id) => [id, stats.get(id)])),
      })
    }

    const rpcMatch = req.method === 'POST' && url.pathname.match(/^\/house\/([a-z0-9-]+)\/rpc$/i)
    if (!rpcMatch) return send(res, 404, { error: 'not found' })

    const houseId = rpcMatch[1].toLowerCase()
    const entry = mounted.get(houseId)
    if (!entry) return send(res, 404, { error: `house "${houseId}" is not mounted on this API` })
    if (!bearer) return send(res, 401, { error: 'missing bearer token' })
    if (!tokenEquals(bearer, entry.token)) return send(res, 403, { error: `token rejected for house "${houseId}"` })

    let payload
    try {
      payload = await readJsonBody(req)
    } catch (error) {
      return send(res, error.statusCode ?? 400, { error: error.message })
    }
    if (payload === null || typeof payload !== 'object') return send(res, 400, { error: 'the body is not a JSON-RPC request' })

    const expectedCoord = req.headers['x-task-os-coordinator']
    if (expectedCoord && String(expectedCoord) !== coordinator) {
      return send(res, 409, { error: `coordinator mismatch (got ${expectedCoord}, live ${coordinator})` })
    }

    const meta = {
      via: String(req.headers['x-task-os-via'] ?? 'api').slice(0, 24),
      caller: req.headers['x-task-os-caller'] ? String(req.headers['x-task-os-caller']).slice(0, 80) : null,
      run: req.headers['x-task-os-run'] ? String(req.headers['x-task-os-run']).slice(0, 120) : null,
      client: req.headers['x-task-os-client'] ? String(req.headers['x-task-os-client']).slice(0, 60) : 'remote-api',
      remote: true,
    }
    answering++
    const response = await answerAsync(entry.store, entry.house, payload, meta).finally(() => { answering-- })
    const counter = stats.get(houseId)
    if (payload.method === 'initialize' || payload.method === 'ping') counter.handshakes++
    else if (payload.method === 'tools/list') counter.discovery++
    else if (payload.method === 'tools/call') {
      counter.toolCalls++
      if (['add_work', 'take_work', 'next_work', 'heartbeat_work', 'release_work', 'checkpoint_work', 'split_work', 'finish_work', 'block_work', 'triage_work'].includes(payload.params?.name)) {
        counter.toolWrites++
      }
      if (response?.result?.isError || response?.error) counter.toolErrors++
    }
    return send(res, 200, response ?? { jsonrpc: '2.0', id: payload.id ?? null, result: {} })
  })

  srv.on('close', () => {
    for (const entry of mounted.values()) if (entry.ownsStore) try { entry.store.close() } catch {}
  })
  return { server: srv, mounted: [...mounted.keys()], coordinator, busy: () => answering > 0 }
}

/** Send one JSON-RPC request to a remote `task-os api` endpoint (never falls back to a local DB). */
export async function remoteRpc({ url, token, payload, coordinator = null, caller = null, run = null, client = 'task-os-remote', via = 'api', timeoutMs = payload?.params?.arguments?.check_id ? CHECK_ANSWER_MS : ANSWER_MS }) {
  if (!url) throw new Error('remote API URL is required')
  if (!token) throw new Error('remote API bearer token is required (refusing unauthenticated or local fallback)')
  const target = new URL(url)
  const headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
    'x-task-os-via': via,
    'x-task-os-client': client,
  }
  if (coordinator) headers['x-task-os-coordinator'] = coordinator
  if (caller) headers['x-task-os-caller'] = caller
  if (run) headers['x-task-os-run'] = run

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(target, { method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal })
    const text = await res.text()
    let data
    try { data = JSON.parse(text) } catch { data = { error: text } }
    if (!res.ok) throw new Error(`remote task-os api HTTP ${res.status}: ${data?.error ?? text.slice(0, 160)}`)
    return data
  } catch (error) {
    if (error.name === 'AbortError') throw new Error(`remote task-os api timed out after ${timeoutMs}ms — read again before retrying because a write may have landed (no local fallback DB)`)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/** Thin stdio MCP proxy forwarding every JSON-RPC line to the authoritative Mini `task-os api` (zero local SQLite fallback). */
export function listenRemote({ url, token, coordinator = null, client = 'task-os-remote-mcp', input = process.stdin, output = process.stdout }) {
  if (!url || !token) throw new Error('task-os mcp --remote requires both URL and bearer token')
  let activeClient = client
  createInterface({ input }).on('line', async (text) => {
    if (!text.trim()) return
    let req
    try { req = JSON.parse(text) } catch {
      output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'not JSON' } })}\n`)
      return
    }
    if (req.id === undefined) return
    if (req.method === 'initialize' && req.params?.clientInfo?.name) activeClient = req.params.clientInfo.name
    try {
      const reply = await remoteRpc({
        url,
        token,
        payload: req,
        coordinator,
        client: activeClient,
        caller: req.params?._meta?.siso?.caller ?? req.params?.arguments?.who ?? null,
        run: req.params?._meta?.siso?.thread_id ?? req.params?.arguments?.run ?? null,
        via: req.params?._meta?.siso?.via ?? 'api',
      })
      output.write(`${JSON.stringify(reply)}\n`)
    } catch (error) {
      output.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: error.message }], isError: true } })}\n`)
    }
  })
}
