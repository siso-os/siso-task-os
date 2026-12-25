// Single-direction dependencies: this piece of work `needs` that one. Loops are refused with the existing order named plainly.
const OVER = new Set(['done', 'dropped'])

/** Finds a path from `start` to `target` following existing `edge.needs` links, or null if none. */
export function findPath(store, start, target) {
  if (start === target) return [start]
  const row = store.one(`
    with recursive walk(id, path, depth) as (
      select needs, work || '>' || needs, 1 from edge where work = ?
      union all
      select e.needs, w.path || '>' || e.needs, w.depth + 1
      from edge e join walk w on e.work = w.id
      where w.depth < 32 and instr('>' || w.path || '>', '>' || e.needs || '>') = 0
    )
    select path from walk where id = ? limit 1`, start, target)
  return row ? row.path.split('>') : null
}

/** Record `work` needs `needs` inside a transaction, refusing self-loops and cycles. */
export function addEdge(store, { work, needs, why = null, source = 'person', by = 'person', now }) {
  if (work === needs) throw new Error(`${work} cannot wait for itself`)
  const at = new Date(now ?? Date.now()).toISOString()
  store.inOne(() => {
    const cycle = findPath(store, needs, work)
    if (cycle) throw new Error(`That would make a loop: ${cycle.join(' needs ')}`)
    store.run('insert or replace into edge (work, needs, why, source, at) values (?,?,?,?,?)', work, needs, why, source, at)
    store.log(at, work, 'needs', by, `${needs}${why ? `: ${why}` : ''}`)
  })
  return { work, needs }
}

export function removeEdge(store, { work, needs, by = 'person', now }) {
  const at = new Date(now ?? Date.now()).toISOString()
  store.inOne(() => {
    store.run('delete from edge where work = ? and needs = ?', work, needs)
    store.log(at, work, 'unneeded', by, needs)
  })
  return { work, needs }
}

/** Resolves edges through `joined` redirects and returns open/all dependency maps for a board. */
export function graphOf(store, works) {
  const byId = new Map(works.map((one) => [one.id, one]))
  const redirect = new Map(store.all('select id, joined from work where joined is not null').map((row) => [row.id, row.joined]))
  const rootOf = (id) => { let cur = id; for (let n = 0; n < 9 && redirect.has(cur); n++) cur = redirect.get(cur); return cur }
  const needsMap = new Map(), freesMap = new Map()
  for (const row of store.all('select work, needs, why, source from edge')) {
    const w = rootOf(row.work), n = rootOf(row.needs)
    if (w === n || !byId.has(w) || !byId.has(n)) continue
    const list = needsMap.get(w) ?? []
    if (!list.some((one) => one.id === n)) list.push({ id: n, title: byId.get(n).title, state: byId.get(n).state, why: row.why, source: row.source })
    needsMap.set(w, list)
    const rev = freesMap.get(n) ?? []
    if (!rev.some((one) => one.id === w)) rev.push({ id: w, title: byId.get(w).title, state: byId.get(w).state, why: row.why, source: row.source })
    freesMap.set(n, rev)
  }
  const openFreesCount = (id) => {
    const seen = new Set(), stack = [id]
    while (stack.length) {
      const cur = stack.pop()
      for (const dep of freesMap.get(cur) ?? []) {
        if (seen.has(dep.id) || OVER.has(dep.state)) continue
        seen.add(dep.id); stack.push(dep.id)
      }
    }
    return seen.size
  }
  const openNeeds = (id) => (needsMap.get(id) ?? []).filter((one) => !OVER.has(one.state))
  return { needsMap, freesMap, openNeeds, openFreesCount }
}

/** Pairs no round may join by itself: a person split them, or a plan names them apart (one waits for the other, however far down, or one piece waits for both). */
export function apartPairs(store, works) {
  const apart = new Set(), never = (a, b) => { apart.add(`${a} ${b}`); apart.add(`${b} ${a}`) }
  for (const { ref } of store.all("select ref from kept where what = 'apart'")) never(...ref.split(' '))
  const { needsMap } = graphOf(store, works), on = (id) => (needsMap.get(id) ?? []).map((one) => one.id)
  for (const work of needsMap.keys()) {
    const below = new Set(), next = on(work)
    while (next.length) { const one = next.pop(); if (!below.has(one)) { below.add(one); never(work, one); next.push(...on(one)) } }
    on(work).forEach((one, n, all) => all.slice(n + 1).forEach((other) => never(one, other)))
  }
  return apart
}
