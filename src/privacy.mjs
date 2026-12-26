// One fail-closed privacy fence used everywhere work leaves the machine: Business OS rows, goals, screens, dependency labels and model prompts.
// Anything unreadable, unreviewed, invalidly configured, marked private or matching a house's home/never words stays at home.
import { mark } from './store.mjs'

export const escapeRegex = (text) => String(text ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function compileNever(patterns) {
  const list = [patterns ?? []].flat().filter(Boolean), compiled = []
  for (const raw of list) {
    try { compiled.push(new RegExp(raw, 'iu')) }
    catch { return { ok: false, reason: `invalid never regex: ${String(raw).slice(0, 60)}` } }
  }
  return { ok: true, list: compiled }
}

export function compileHomeWords(words) {
  return [words ?? []].flat().filter(Boolean).map((word) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(word)}(?![\\p{L}\\p{N}])`, 'iu'))
}

export function isLocalAddress(address) {
  if (!address) return false
  try {
    const { hostname } = new URL(address)
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname.endsWith('.ts.net') || hostname.endsWith('.local')
  } catch { return false }
}

export const privacyHash = (item, policyVersion = 'v2') => mark([item.title ?? '', item.left ?? item.left_over ?? '', policyVersion])

/** All configured `never` regexes across the house and its sources. */
export function houseNeverPatterns(house) {
  return [
    ...(house?.privacy?.never ? [house.privacy.never].flat() : []),
    ...(house?.sources ?? []).flatMap((source) => [source.never, source.live?.never].filter(Boolean)),
  ]
}

/** Whether a piece of work or goal has been explicitly cleared by the private-classifier cache. */
export function cachedPrivate(store, item, hash = null) {
  if (!store) return true
  const h = hash ?? mark([item.title ?? '', item.left ?? item.left_over ?? ''])
  return store.kept('home', item.id, h) !== false
}

/**
 * Pure fail-closed decision: may `item` be serialized to `destination` ('cloud' | 'local' | 'house')?
 * Returns `{ allow: boolean, reason: string, stripQuote: boolean }`.
 */
export function privacyDecision(item, house, { store, destination, address, isPrivateCheck } = {}) {
  const app = house?.app ?? {}
  const localAllowed = app.all === true && (!app.localOnly || !address || isLocalAddress(address))
  const dest = destination ?? (localAllowed ? 'local' : 'cloud')
  const stripQuote = dest !== 'local' || !localAllowed

  // 1. Invalid `never` regex fails closed for everything.
  const never = compileNever(houseNeverPatterns(house))
  if (!never.ok) return { allow: false, reason: never.reason, stripQuote: true }

  // 2. Explicit `private` flag on work or any of its places NEVER leaves (even when app.all is true).
  if (item?.private === true || item?.facts?.private === true || (item?.places ?? []).some((place) => place?.facts?.private === true || place?.private === true)) {
    return { allow: false, reason: 'marked-private', stripQuote: true }
  }

  // 3. `never` regexes block unconditionally across every field, for every destination.
  const allText = [
    dest === 'house' && item?.who, item?.title, item?.left, item?.left_over, item?.quote, item?.project, item?.about, item?.yours, item?.proof,
    ...(item?.places ?? []).flatMap((place) => [place?.title, place?.url, place?.ref, typeof place?.facts === 'string' ? place.facts : JSON.stringify(place?.facts ?? {})]),
  ].filter(Boolean).join('\n')
  if (never.list.some((re) => re.test(allText))) return { allow: false, reason: 'never-fence', stripQuote: true }

  // 4. `app.localOnly` with non-local address fails closed even if `app.all` was set.
  if (app.localOnly && address && !isLocalAddress(address)) return { allow: false, reason: 'non-local-destination', stripQuote: true }

  // 5. Local house app (`app.all: true` on local/tailnet destination) passes once `private` and `never` clear.
  if (dest === 'local' && localAllowed) return { allow: true, reason: 'local-app', stripQuote: false }

  // 6. Cloud destination: check `app.home` word-boundary list over title, left, project, URLs and facts.
  const homeRes = compileHomeWords(app.home)
  if (homeRes.some((re) => re.test(allText))) return { allow: false, reason: 'home-word', stripQuote: true }

  // The authenticated house API stays inside the house. Keep explicit privacy fences
  // and home words, without requiring cloud export approval for every local task.
  if (dest === 'house') {
    const verdict = store.kept('home', item.id, mark([item.title, item.left ?? '']))
    if (verdict === true) return { allow: false, reason: 'marked-private', stripQuote: true }
    return { allow: true, reason: 'house-api', stripQuote: true }
  }

  // 7. Cloud destination: fail closed unless the item has a cached `isPrivate === false` verdict.
  const priv = isPrivateCheck ? isPrivateCheck(item) : cachedPrivate(store, item)
  if (priv) return { allow: false, reason: 'unreviewed-or-private', stripQuote: true }

  return { allow: true, reason: 'allowed-cloud', stripQuote: true }
}

/** Opaque placeholder when a public item depends on a private/home item. */
export const safeDependencyLabel = (dep, homeIds) => (homeIds?.has(dep.id) ? 'something kept at home' : `${dep.id} ${dep.title}`)
