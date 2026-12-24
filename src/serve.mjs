// The page, on this machine. It answers this machine, and the devices a house names when Tailscale brings them here (`devices`); a client's
// laptop on the same network is told no. Changes come only from the page itself.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { promisify } from 'node:util'
import { board } from './gather.mjs'
import { road } from './guess.mjs'
import { openStore } from './store.mjs'
import { verbs } from './say.mjs'
import { linkFor } from './app.mjs'

const WEB = path.join(import.meta.dirname, '../web'), TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.webp': 'image/webp' }
const SAFE = { 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'" }
const known = new Map()
export async function deviceOf(ip, run = promisify(execFile), now = Date.now()) {
  if (!/^[\da-f.:]+$/i.test(ip ?? '')) return null
  const had = known.get(ip)
  if (had && now - had.at < 300_000) return had.name
  const name = await run('tailscale', ['whois', '--json', ip], { timeout: 8000 }).then((got) => JSON.parse(got.stdout).Node.Name.split('.')[0]).catch(() => null)
  if (name) known.set(ip, { name, at: now })
  return name
}
/** What the page draws: each house's work, goals and last round. */
export function picture(open, { now = Date.now() } = {}) {
  return { at: new Date(now).toISOString(), houses: open.map(({ house, store }) => {
    const all = board(store, house, { now }), last = store.one('select at, took_ms, report from run order by at desc')
    const week = new Date(now - 7 * 864e5).toISOString()
    return { id: house.id, name: house.name, app: Boolean(house.app?.link), goals: road(store, house, all), work: all.filter((one) => !['done', 'dropped'].includes(one.state) || (one.ended ?? one.moved) > new Date(now - 30 * 864e5).toISOString()), last: last && { at: last.at, ...JSON.parse(last.report) }, doneThisWeek: all.filter((one) => one.state === 'done' && (one.ended ?? one.moved) > week).length }
  }) }
}
export function server(houses, { who = deviceOf, stores, run } = {}) {
  const open = houses.map((house, n) => ({ house, store: stores?.[n] ?? openStore(house.db) })), devices = new Set(houses.flatMap((house) => house.devices ?? []))
  return http.createServer(async (req, res) => {
    const say = (status, body, type = 'application/json') => { res.writeHead(status, { ...SAFE, 'Content-Type': type }); res.end(req.method === 'HEAD' ? undefined : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)) }
    try {
      // `tailscale serve` writes this header itself and drops one the caller sent. Without it, the caller is on this machine.
      const from = req.headers['x-forwarded-for'], host = (req.headers.host ?? '').replace(/:\d+$/, '')
      if (from ? !devices.has(await who(from)) : !['127.0.0.1', 'localhost', '[::1]'].includes(host)) return say(403, 'This device is not on the list for Task OS.\n', 'text/plain')
      const { pathname } = new URL(req.url, 'http://task-os')
      if (pathname === '/api/board' && req.method === 'GET') return say(200, picture(open))
      if (['/api/do', '/api/app'].includes(pathname) && req.method === 'POST') {
        const origin = req.headers.origin && new URL(req.headers.origin).host
        if (origin !== req.headers.host || !/^application\/json/.test(req.headers['content-type'] ?? '')) return say(403, { error: 'Only the page itself may change things.' })
        let text = ''
        for await (const part of req) if ((text += part).length > 20_000) return say(413, { error: 'Too long' })
        const { house, verb, ...given } = JSON.parse(text), at = open.find((one) => one.house.id === house)
        // A way in that works once, for whoever holds one of the house's own devices.
        if (at && pathname === '/api/app') try { return say(200, { url: await linkFor(at.house, undefined, run) }) } catch (error) { console.error(`task-os: the app of ${at.house.id}: ${error.message}`); return say(502, { error: 'The app gave no way in. Try again in a moment.' }) }
        if (!at || !Object.hasOwn(verbs, verb)) return say(400, { error: 'No such house or verb' })
        try { return say(200, { id: verbs[verb](at.store, { ...given, now: undefined, by: at.house.people?.[0] ?? 'me', person: true }) }) } catch (error) { return say(400, { error: error.message }) }
      }
      if (!['GET', 'HEAD'].includes(req.method)) return say(405, { error: 'Read only' })
      const file = path.join(WEB, pathname === '/' ? 'index.html' : decodeURIComponent(pathname))
      if (path.relative(WEB, file).startsWith('..') || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return say(404, 'Nothing here\n', 'text/plain')
      say(200, fs.readFileSync(file), TYPES[path.extname(file)] ?? 'application/octet-stream')
    } catch (error) { console.error(`task-os: ${req.method} ${error.message}`); if (!res.headersSent) say(500, { error: 'That did not work. Try again in a moment.' }); else res.end() }
  })
}
