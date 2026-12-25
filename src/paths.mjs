// Canonical repo naming, glob path overlap (ported from the path-lease plane), lease reference extraction, and frozen-wall detection.
// Pure, zero-dependency, deterministic helpers used by sources, hardJoin, contract evaluation, and preflight collision checks.

/** Normalize a repository path/string to canonical lowercase `org/repo` using house GitHub repos + optional `repo_aliases`. */
export function canonicalRepo(raw, { repoMap = null, aliases = null } = {}) {
  if (!raw) return null
  let clean = String(raw).trim().toLowerCase().replace(/\.git$/, '').replace(/^https?:\/\/github\.com\//, '').replace(/^\/+|\/+$/g, '')
  if (!clean) return null
  if (aliases) {
    const direct = aliases[clean] ?? aliases[clean.split('/').pop()]
    if (direct) clean = String(direct).trim().toLowerCase()
  }
  if (repoMap?.has(clean)) return repoMap.get(clean)
  if (!clean.includes('/') && repoMap?.has(clean)) return repoMap.get(clean)
  return clean
}

/** Build a lookup map of full `org/repo` and unambiguous short repo names from a house's GitHub sources and aliases. */
export function buildRepoMap(house, extra = {}) {
  const fulls = new Set()
  for (const src of house?.sources ?? []) {
    if (src?.kind !== 'github') continue
    for (const r of src.repos ?? []) {
      const clean = String(r).trim().toLowerCase()
      if (clean.includes('/')) fulls.add(clean)
    }
  }
  const map = new Map()
  const shortCounts = new Map()
  for (const full of fulls) {
    map.set(full, full)
    const short = full.split('/').pop()
    shortCounts.set(short, (shortCounts.get(short) ?? 0) + 1)
  }
  for (const full of fulls) {
    const short = full.split('/').pop()
    if (shortCounts.get(short) === 1) map.set(short, full)
  }
  const mergedAliases = { ...(house?.repo_aliases ?? {}), ...(extra ?? {}) }
  for (const [k, v] of Object.entries(mergedAliases)) {
    const val = String(v).trim().toLowerCase()
    if (val.includes('/')) map.set(String(k).trim().toLowerCase(), val)
  }
  return map
}

function normPath(raw) {
  let clean = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '')
  return clean || '*'
}

function segMatch(pattern, text) {
  if (pattern === '*' || pattern === '**') return true
  if (pattern === text) return true
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
  return new RegExp(`^${escaped}$`).test(text)
}

function prefixCovers(dirSegs, targetSegs) {
  for (let i = 0; i < dirSegs.length; i++) {
    if (dirSegs[i] === '**') return true
    if (i >= targetSegs.length) return false
    if (!segMatch(dirSegs[i], targetSegs[i])) return false
  }
  return true
}

/** True when two repo-relative paths or glob patterns (e.g. `packages/task-os/**` and `packages/task-os/src/say.mjs`) can touch the same file. */
export function pathOverlaps(aRaw, bRaw) {
  const a = normPath(aRaw), b = normPath(bRaw)
  if (a === '*' || a === '**' || b === '*' || b === '**') return true
  if (a === b) return true
  const aSegs = a.split('/'), bSegs = b.split('/')
  const aHasGlob = a.includes('*') || a.includes('?')
  const bHasGlob = b.includes('*') || b.includes('?')

  // Directory-to-descendant check when no glob suffix is present (e.g. `packages/task-os` vs `packages/task-os/src/say.mjs`).
  if (!aHasGlob && !bHasGlob) {
    if (b.startsWith(`${a}/`) || a.startsWith(`${b}/`)) return true
    return false
  }
  // If either side ends with `**` or `*`, check whether the static/wildcard prefix covers the other side.
  if (aSegs.includes('**') && prefixCovers(aSegs, bSegs)) return true
  if (bSegs.includes('**') && prefixCovers(bSegs, aSegs)) return true

  // Segment-by-segment compatibility check (conservative on overlapping wildcards).
  const minLen = Math.min(aSegs.length, bSegs.length)
  for (let i = 0; i < minLen; i++) {
    const sa = aSegs[i], sb = bSegs[i]
    if (sa === '**' || sb === '**') return true
    if (sa === sb) continue
    const aWild = sa.includes('*') || sa.includes('?')
    const bWild = sb.includes('*') || sb.includes('?')
    if (aWild && !bWild && segMatch(sa, sb)) continue
    if (bWild && !aWild && segMatch(sb, sa)) continue
    if (aWild && bWild) continue
    return false
  }
  // Exact same segment count or one ends with trailing wildcard / directory prefix.
  if (aSegs.length === bSegs.length) return true
  const shorter = aSegs.length < bSegs.length ? aSegs : bSegs
  const last = shorter[shorter.length - 1]
  return last === '**' || (!last.includes('*') && !last.includes('.'))
}

/** True when any path in list A overlaps any path in list B. */
export function pathsOverlap(listA, listB) {
  const a = [listA ?? []].flat().filter(Boolean)
  const b = [listB ?? []].flat().filter(Boolean)
  if (!a.length || !b.length) return false
  for (const one of a) for (const two of b) if (pathOverlaps(one, two)) return true
  return false
}

/** Detect frozen/dropped policy walls on a lease row (must block hand-outs, never masquerade as a builder claim). */
export function isFrozenLease(row) {
  const kind = String(row?.kind ?? '').trim().toLowerCase()
  if (['frozen', 'freeze', 'dropped', 'wall', 'policy'].includes(kind)) return true
  const goal = String(row?.goal ?? row?.title ?? '').trim()
  const owner = String(row?.owner ?? '').trim()
  if (/^(?:frozen|dropped|do not\b|wall:)/i.test(goal)) return true
  if (/\b(?:frozen|dropped)\b.*(?:do not|never|wall|lock)/i.test(goal)) return true
  if (/(?:^|[-_])(?:freeze|frozen|dropped|wall)$/i.test(owner)) return true
  return false
}

/** Extract canonical PR, issue, and Task OS work ID (`T-123`) references from a lease row. */
export function extractLeaseRefs(row, fullRepo = null) {
  let url = null, prRef = null, issueRef = null, workId = null
  const goal = String(row?.goal ?? '').trim()
  const branch = String(row?.branch ?? '').trim()

  // 1. Explicit work_id field or `T-\d+` inside branch or goal.
  const rawWid = row?.work_id ?? row?.task_id ?? null
  if (rawWid && /^T-\d+$/i.test(String(rawWid).trim())) {
    workId = String(rawWid).trim().toUpperCase()
  } else {
    const widMatch = `${branch} ${goal}`.match(/\b(T-\d+)\b/i)
    if (widMatch) workId = widMatch[1].toUpperCase()
  }

  // 2. Explicit `pr` field (full URL, org/repo!N, org/repo#N, or bare number / #N).
  const rawPr = row?.pr != null && String(row.pr).trim() !== '' ? String(row.pr).trim() : null
  if (rawPr) {
    const urlMatch = rawPr.match(/^https?:\/\/github\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+)\/pull\/(\d+)/i)
    const refMatch = rawPr.match(/^([a-z0-9_.-]+\/[a-z0-9_.-]+)[!#](\d+)$/i)
    const numMatch = rawPr.match(/^#?(\d+)$/)
    if (urlMatch) {
      url = rawPr
      prRef = `${urlMatch[1].toLowerCase()}!${urlMatch[2]}`
    } else if (refMatch) {
      prRef = `${refMatch[1].toLowerCase()}!${refMatch[2]}`
      url = `https://github.com/${refMatch[1].toLowerCase()}/pull/${refMatch[2]}`
    } else if (numMatch && fullRepo?.includes('/')) {
      prRef = `${fullRepo}!${numMatch[1]}`
      url = `https://github.com/${fullRepo}/pull/${numMatch[1]}`
    } else if (/^https?:\/\//i.test(rawPr)) {
      url = rawPr
    }
  }

  // 3. Fallback PR/issue refs inside branch or goal (`PR #412`, `org/repo#95`, `fix-pr-799`).
  const hay = `${branch} ${goal}`
  if (!prRef) {
    const fullPr = hay.match(/\b([a-z0-9_.-]+\/[a-z0-9_.-]+)!(\d+)\b/i)
    const ghPrUrl = hay.match(/https?:\/\/github\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+)\/pull\/(\d+)/i)
    const goalPr = fullRepo?.includes('/') ? hay.match(/\b(?:PR|pull)[-\s#]*(\d+)\b/i) : null
    if (ghPrUrl) {
      prRef = `${ghPrUrl[1].toLowerCase()}!${ghPrUrl[2]}`
      url = url ?? ghPrUrl[0]
    } else if (fullPr) {
      prRef = `${fullPr[1].toLowerCase()}!${fullPr[2]}`
      url = url ?? `https://github.com/${fullPr[1].toLowerCase()}/pull/${fullPr[2]}`
    } else if (goalPr) {
      prRef = `${fullRepo}!${goalPr[1]}`
      url = url ?? `https://github.com/${fullRepo}/pull/${goalPr[1]}`
    }
  }
  const fullIssue = hay.match(/\b([a-z0-9_.-]+\/[a-z0-9_.-]+)#(\d+)\b/i)
  if (fullIssue) issueRef = `${fullIssue[1].toLowerCase()}#${fullIssue[2]}`

  return { url, prRef, issueRef, workId }
}
