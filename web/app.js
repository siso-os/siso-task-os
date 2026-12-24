// The page. Everything on it comes from /api/board; every change is one verb sent to /api/do, and the board is read again.
// Every two seconds it asks /api/stamp whether anything moved, and reads the whole board only when something did.
// What can be done to a piece of work is in ACTIONS, once: the buttons, the keys in Triage and the palette (⌘K) all come from there.
const DISTANCE = { now: 'Now', month: 'This month', year: 'This year', ten: 'Ten years', hundred: 'A hundred years' }
const SHORT = { now: 'Now', month: 'Month', year: 'Year', ten: '10 years', hundred: '100 years' }
const STATE = { you: 'Waits on you', review: 'To check', blocked: 'Blocked', lost: 'Lost', new: 'Just asked', triage: 'Triage', quiet: 'Gone quiet', moving: 'Moving', next: 'Next', later: 'Later', done: 'Done', dropped: 'Let go' }
const PRIORITY = { P0: 'P0, drop everything', P1: 'P1, soon', P2: 'P2, normal', P3: 'P3, when there is room' }
const PARTS = { late: 'Waited long', due: 'Date is near', asked: 'Asked again', frees: 'Frees other work', priority: 'Priority', goal: 'Serves a goal', age: 'Age', inherited: 'Passed on by what it frees' }
const FAR = ['year', 'ten', 'hundred'], OVER = ['done', 'dropped']
const STAMP_MS = 2000, BOARD_MS = 60_000

const by = (id) => document.getElementById(id)
const main = by('main'), find = by('find'), houses = by('houses'), toast = by('toast'), palette = by('palette'), ask = by('ask'), answers = by('answers'), adder = by('adder')
let board = null, far = null, state = null, words = '', wide = new Set()
let house = (() => { try { return localStorage.getItem('house') } catch { return null } })()

// ---------------------------------------------------------------- small things
/** Words from a chat or a client are only ever text here, never markup. */
function fill(at, given, inside) {
  for (const [key, value] of Object.entries(given)) { if (value == null || value === false) continue; if (key.startsWith('on')) at.addEventListener(key.slice(2), value); else if (key === 'color') at.style.setProperty('--c', `var(--${value})`); else at.setAttribute(key, value === true ? '' : value) }
  at.append(...inside.flat(9).filter((one) => one != null && one !== false)); return at
}
const el = (tag, given = {}, ...inside) => fill(document.createElement(tag), given, inside)
const draws = (tag, given = {}, ...inside) => fill(document.createElementNS('http://www.w3.org/2000/svg', tag), given, inside)
const safe = (url) => (/^https?:\/\//i.test(url ?? '') ? url : null)
const away = (url, name) => (safe(url) ? el('a', { href: url, target: '_blank', rel: 'noreferrer' }, name ?? url) : name ?? url)
const ago = (days) => (days < 0.05 ? 'just now' : days < 1 ? `${Math.max(1, Math.round(days * 24))} h ago` : days < 60 ? `${Math.round(days)} ${Math.round(days) === 1 ? 'day' : 'days'} ago` : `${Math.round(days / 30)} months ago`)
const since = (at) => ago((Date.now() - Date.parse(at)) / 864e5)
const many = (n, one, more = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : more}`
const long = (days) => (days < 60 ? many(Math.round(days), 'day') : days < 700 ? many(Math.round(days / 30), 'month') : many(Math.round(days / 365), 'year'))
const day = (at) => new Date(`${at.slice(0, 10)}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(at.slice(0, 4) === String(new Date().getFullYear()) ? {} : { year: 'numeric' }) })
const clock = (at) => { const when = new Date(at), time = when.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }); return when.toDateString() === new Date().toDateString() ? time : `${when.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}, ${time}` }
/** The day it will be here, so many days from now, as YYYY-MM-DD. */
const inDays = (n) => { const at = new Date(); at.setDate(at.getDate() + n); return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}` }
const say = (text) => { toast.textContent = text; toast.classList.add('on'); clearTimeout(say.at); say.at = setTimeout(() => toast.classList.remove('on'), 2600) }

// ---------------------------------------------------------------- the work
const key = (work) => `${work.house}/${work.id}`
const href = (work) => `#/${key(work)}`
const live = (work) => !OVER.includes(work.state)
const shown = () => board.houses.filter((one) => !house || one.id === house)
const worksOf = (one) => one.work.map((work) => ({ ...work, house: one.id, of: one.name }))
const all = () => shown().flatMap(worksOf)
const whole = (at) => board?.houses.flatMap(worksOf).find((one) => key(one) === at) ?? null
const RANK = { now: 0, month: 1, year: 2, ten: 3, hundred: 4 }
const byScore = (a, z) => (z.score ?? 0) - (a.score ?? 0)
/** What a person asked for in the most chats comes first: asking again is the plainest sign that it matters. */
const order = (a, z) => (z.state === 'lost' && a.state === 'lost' ? z.times - a.times : 0) || RANK[a.distance] - RANK[z.distance] || (z.asked ?? '').localeCompare(a.asked ?? '')
/** Each house keeps its own order, which holds a few turns for far work; several houses take turns. */
function readyNext() {
  const lists = shown().map((one) => { const had = new Map(worksOf(one).map((work) => [work.id, work])); return (one.readyIds ?? []).map((id) => had.get(id)).filter(Boolean) }), out = []
  for (let n = 0; lists.some((list) => n < list.length); n++) for (const list of lists) if (list[n]) out.push(list[n])
  return out
}
const pullsOf = (work) => (work.links ?? []).filter((one) => one.scheme === 'chat-pr').flatMap((one) => { const got = /^([\w.-]+\/[\w.-]+)!(\d+)$/.exec(one.ref); return got ? [{ name: `${got[1]} #${got[2]}`, url: `https://github.com/${got[1]}/pull/${got[2]}` }] : [] })

// ---------------------------------------------------------------- changing something
let busy = false
/** Sends one verb. `then` runs once it worked, before the board is read again. */
async function send(at, id, verb, more, told, then) {
  if (busy) return null
  busy = true
  try {
    const got = await fetch('/api/do', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ house: at, id, verb, ...more }) }).then((res) => res.json()).catch(() => ({ error: 'No answer. Is Task OS running?' }))
    if (got.error) { say(got.error); return null }
    then?.(got); say(typeof told === 'function' ? told(got) : told); await read(); return got
  } finally { busy = false }
}
const change = (work, verb, more, told, then) => send(work.house, work.id, verb, more, told, then)
const brief = (work) => [`Finish this for me: ${work.title}`, work.quote && `What I said: “${work.quote}”`, work.left && `Still missing: ${work.left}`, work.about && `It is done when: ${work.about}`, ...work.places.filter((one) => safe(one.url)).map((one) => `Where it stands: ${one.url}`), `It is ${work.id} in Task OS. First run: task-os take ${work.id} --who "<this chat>" --house ${work.house}. When it is done and you have seen it work: task-os done ${work.id} --proof <link> --house ${work.house}`].filter(Boolean).join('\n')
const copy = (work) => (navigator.clipboard?.writeText(brief(work)) ?? Promise.reject()).then(() => say('Copied. Paste it into a new chat.'), () => say('This browser would not copy it.'))

// Triage: which piece is in front of you, what you did here, what you kept (`kept`), and what came back by undoing (`again`).
const deck = { at: null, n: 0, did: [], kept: new Set(), again: new Set(), hold: 0 }
let asking = null
const place = () => { const [, a = '', b] = location.hash.split('/'); return b ? { page: 'piece', house: a, id: b } : { page: ['triage', 'all', 'goals'].includes(a) ? a : 'today' } }
/** The piece the page is about, if it is about one. */
const current = () => { const here = place(); return board ? here.page === 'piece' ? whole(`${here.house}/${here.id}`) : here.page === 'triage' ? whole(deck.at) : null : null }

/** Looked at once is enough, unless it was put off since and has come back. */
const seen = (work) => Boolean(work.said_seen) && !(work.said_until && work.said_until > work.said_seen)
function turn(work) {
  if (deck.again.has(key(work)) && live(work)) return 0
  if (deck.kept.has(key(work))) return -1
  if (work.state === 'review') return 1
  if (!['triage', 'lost', 'new', 'quiet'].includes(work.state) || seen(work)) return -1
  return work.times > 1 || pullsOf(work).length ? 2 : work.state === 'triage' ? 3 : work.state === 'lost' ? 4 : -1
}
const queue = () => all().map((work) => [turn(work), work]).filter(([n]) => n >= 0).sort(([a, one], [z, two]) => a - z || byScore(one, two) || key(one).localeCompare(key(two), 'en', { numeric: true })).map(([, work]) => work)

/** Something that takes the piece out of the pile. In Triage it is remembered, and the next one comes up. `back` is the verb that takes it back. */
function settle(work, verb, more, told, back) {
  const here = place().page === 'triage', line = here ? queue() : [], n = line.findIndex((one) => key(one) === key(work)), next = line[n + 1] ?? line[n - 1]
  return change(work, verb, more, told, () => {
    asking = null
    if (!here) return
    deck.did.push({ key: key(work), title: work.title, house: work.house, back }); deck.again.delete(key(work))
    if (!back) deck.kept.add(key(work))
    deck.at = next ? key(next) : null
  })
}
async function undo() {
  const last = deck.did.at(-1)
  if (!last) return say('Nothing to take back.')
  const then = () => { deck.did.pop(); deck.kept.delete(last.key); deck.again.add(last.key); deck.at = last.key; asking = null }
  if (last.back) return send(last.house, last.back.id, last.back.verb, last.back.more, `Taken back: ${last.title.slice(0, 60)}`, then)
  then(); say(`Taken back: ${last.title.slice(0, 60)}`); draw()
}
function step(by) {
  const line = queue(), n = line.findIndex((one) => key(one) === deck.at), next = line[n + by]
  if (!next) return say(by > 0 ? 'That was the last one.' : 'This is the first one.')
  deck.at = key(next); asking = null; draw(); scrollTo(0, 0)
}
const wake = (work, until) => settle(work, 'later', { until }, until ? `Put off until ${day(until)}.` : 'Put off. It will not nag.', { id: work.id, verb: 'open' })
const shift = (work, distance) => distance === work.distance ? null : change(work, 'move', { distance }, `Moved to ${DISTANCE[distance].toLowerCase()}.`, () => { if (place().page === 'triage') deck.did.push({ key: key(work), title: work.title, house: work.house, back: { id: work.id, verb: 'move', more: { distance: work.distance } } }) })

/**
 * Everything the page can do. `on: 'work'` acts on one piece, `on: 'deck'` only means something in Triage, `on: 'page'` always works.
 * `key` is its key in Triage. `when` says whether it makes sense now.
 */
const ACTIONS = [
  { id: 'accept', on: 'work', key: 'a', name: (work) => (work.state === 'review' ? 'Check it later' : 'Accept'), when: (work) => live(work) && ['review', 'triage', 'lost', 'new', 'quiet'].includes(work.state), run: (work) => settle(work, 'triage', { action: 'accept' }, 'Kept on the list.', null) },
  { id: 'done', on: 'work', key: 'd', name: (work) => (work.state === 'review' ? 'Confirm done' : 'Done'), when: live, run: (work) => settle(work, 'done', work.unverifiedProof ? { proof: work.unverifiedProof.ref } : {}, 'Done. It is off your list.', { id: work.id, verb: 'open' }) },
  { id: 'later', on: 'work', key: 'l', name: () => 'Later', when: live, run: (work) => { asking = asking === key(work) ? null : key(work); draw(); main.querySelector('.when button')?.focus() } },
  { id: 'drop', on: 'work', key: 'x', name: () => 'Let go', when: live, run: (work) => settle(work, 'drop', { why: place().page === 'triage' ? 'dropped in triage' : 'let go on the page' }, 'Let go.', { id: work.id, verb: 'open' }) },
  { id: 'merge', on: 'work', key: 'm', name: (work) => `Same as ${work.likelyDuplicate.id}`, when: (work) => live(work) && Boolean(work.likelyDuplicate), run: (work) => settle(work, 'join', { into: work.likelyDuplicate.id }, `One piece of work now: ${work.likelyDuplicate.id}.`, { id: work.likelyDuplicate.id, verb: 'split' }) },
  ...Object.keys(DISTANCE).map((id, n) => ({ id: `to-${id}`, on: 'work', key: String(n + 1), name: () => `Move to ${DISTANCE[id].toLowerCase()}`, when: (work) => live(work) && work.distance !== id, run: (work) => shift(work, id) })),
  { id: 'next', on: 'deck', key: 'j', name: () => 'Next piece', when: () => queue().length > 1, run: () => step(1) },
  { id: 'back', on: 'deck', key: 'k', name: () => 'Piece before', when: () => queue().length > 1, run: () => step(-1) },
  { id: 'undo', on: 'deck', key: 'u', name: () => 'Undo', when: () => deck.did.length > 0, run: undo },
  { id: 'copy', on: 'work', name: () => 'Copy for an agent', when: live, run: copy },
  { id: 'reopen', on: 'work', name: (work) => (work.state === 'review' ? 'Not done, reopen' : 'Open it again'), when: (work) => [...OVER, 'later', 'review'].includes(work.state), run: (work) => change(work, 'open', {}, 'Open again.') },
  { id: 'release', on: 'work', name: () => 'Release claim', when: (work) => Boolean(work.claim), run: (work) => change(work, 'release', {}, 'Free again.') },
  ...Object.keys(PRIORITY).map((id) => ({ id: `as-${id}`, on: 'work', name: () => `Make it ${PRIORITY[id]}`, when: (work) => live(work) && work.priority !== id, run: (work) => change(work, 'priority', { priority: id }, `${id} now.`) })),
  ...[['today', 'Today', '#/'], ['triage', 'Triage', '#/triage'], ['all', 'Everything', '#/all'], ['goals', 'Goals', '#/goals']].map(([id, name, at]) => ({ id: `go-${id}`, on: 'page', name: () => `Go to ${name}`, when: () => place().page !== id, run: () => { location.hash = at } })),
  { id: 'add', on: 'page', name: () => 'Write down new work', when: () => true, run: () => addOpen() },
]
const action = (id) => ACTIONS.find((one) => one.id === id)
const act = (id, work, { look = 'btn', name, withKey = false } = {}) => {
  const one = action(id)
  if (!one.when(work)) return null
  return el('button', { class: look, type: 'button', 'data-k': `${id}:${place().page === 'triage' ? '' : key(work)}`, 'aria-keyshortcuts': withKey ? one.key : null, onclick: () => one.run(work) }, name ?? one.name(work), withKey && el('kbd', { 'aria-hidden': 'true' }, one.key.toUpperCase()))
}

// ---------------------------------------------------------------- pieces of page
const badge = (work) => work.priority && el('b', { class: `prio ${work.priority.toLowerCase()}`, title: PRIORITY[work.priority] }, work.priority)
const horizon = (work) => FAR.includes(work.distance) && el('span', { class: 'horizon', title: 'Far work gets its own turns in this list' }, DISTANCE[work.distance])
const partsOf = (work) => Object.keys(PARTS).map((id) => [id, Number(work.scoreParts?.[id] ?? 0)])
let tip = null
const tipShow = (at) => { tip = at; for (const one of main.querySelectorAll('.score')) one.setAttribute('aria-expanded', String(one.dataset.k === `score:${tip}`)) }
/** The score. Hover, focus or press shows what it is made of. */
const score = (work) => work.score != null && el('button', { class: 'score', type: 'button', 'data-k': `score:${key(work)}`, 'aria-expanded': String(tip === key(work)), 'aria-label': `Score ${work.score}. ${partsOf(work).filter(([, n]) => n > 0).map(([id, n]) => `${PARTS[id]} ${n}`).join(', ')}`, onclick: () => tipShow(tip === key(work) ? null : key(work)) }, `★${work.score}`,
  el('span', { class: 'tip', 'aria-hidden': 'true' }, partsOf(work).filter(([, n]) => n > 0).map(([id, n]) => el('span', {}, PARTS[id], el('b', {}, String(n))))))

function row(work, { scored = false } = {}) {
  const yours = work.state === 'you' && work.yours, under = yours ? `For: ${work.title}` : work.state === 'review' && work.unverifiedProof ? `Shown: ${work.unverifiedProof.ref}. ${work.unverifiedProof.says}` : work.shows ? work.shows.slice(0, 180) : work.left || (work.quote && `“${work.quote}”`)
  const where = [work.id, shown().length > 1 && work.of, STATE[work.state], work.blockedBy?.length > 0 && `waits for ${work.blockedBy.map((one) => one.id).join(', ')}`, work.times > 1 && `asked in ${work.times} chats`, work.who && `with ${work.who}`, work.due && `due ${day(work.due)}`, ago(work.days)].filter(Boolean).join(' · ')
  const does = work.state === 'review' ? [act('done', work), act('reopen', work, { name: 'Reopen' })] : work.shows ? [el('button', { class: 'btn', type: 'button', 'data-k': `reopen:${key(work)}`, onclick: () => action('reopen').run(work) }, 'Not done')] : work.state === 'you' ? [act('done', work)] : ['lost', 'new', 'quiet', 'triage'].includes(work.state) || scored ? [act('copy', work)] : []
  return el('li', { class: 'row' }, el('i', { color: work.state, 'aria-hidden': 'true' }), el('div', {}, el('div', { class: 'line' }, badge(work), el('a', { class: 'title', href: href(work) }, yours || work.title)), under && el('p', { class: 'said' }, under), el('p', { class: 'facts' }, where)),
    (does.length > 0 || scored) && el('div', { class: 'acts' }, scored && [horizon(work), score(work)], does))
}
function list(name, line, works, most = 8, given = {}) {
  if (!works.length) return null
  const open = wide.has(name), some = open ? works : works.slice(0, most)
  return el('section', {}, el('h2', {}, name, el('small', {}, String(works.length))), line && el('p', {}, line), el('ul', { class: given.lit ? 'rows lit-box' : 'rows' }, some.map((work) => row(work, given))), works.length > most && el('button', { class: 'btn more', type: 'button', 'data-k': `more:${name}`, onclick: () => { open ? wide.delete(name) : wide.add(name); draw() } }, open ? 'Show fewer' : `Show all ${works.length}`))
}
function distances(works) {
  const open = works.filter(live), sort = ['lost', 'you', 'review', 'blocked', 'triage', 'new', 'moving', 'next', 'quiet', 'later'], told = el('div', { class: 'under' })
  const aims = Object.fromEntries(Object.keys(DISTANCE).map((id) => [id, ['ten', 'hundred'].includes(id) ? shown().flatMap((one) => one.goals.filter((goal) => goal.distance === id).map((goal) => goal.title)) : []]))
  const legend = () => told.replaceChildren(...sort.filter((one) => open.some((work) => work.state === one)).map((one) => el('span', {}, el('i', { color: one }), STATE[one])))
  legend()
  return [el('div', { class: 'far', role: 'group', 'aria-label': 'How far off', style: open.length < 60 ? '--dot: 22px; --dot-phone: 16px' : open.length < 250 ? '--dot: 14px; --dot-phone: 9px' : null }, Object.entries(DISTANCE).map(([id, name]) => {
    const here = open.filter((one) => one.distance === id).sort((a, z) => sort.indexOf(a.state) - sort.indexOf(z.state)), lost = here.filter((one) => one.state === 'lost').length
    return el('button', { type: 'button', 'data-k': `far:${id}`, 'aria-pressed': String(far === id), 'aria-label': `${name}: ${here.length} open, ${lost} lost`, onclick: () => { far = far === id ? null : id; draw() }, onpointerover: (event) => { const work = here[[...event.currentTarget.querySelectorAll('i')].indexOf(event.target)]; event.currentTarget.querySelector('.lit')?.classList.remove('lit'); if (!work) return legend(); event.target.classList.add('lit'); told.replaceChildren(el('span', {}, el('i', { color: work.state }), el('b', {}, work.title))) }, onpointerleave: (event) => { event.currentTarget.querySelector('.lit')?.classList.remove('lit'); legend() } },
      aims[id].length > 0 && el('span', { class: 'aims' }, aims[id].map((title) => el('span', {}, title))), el('span', { class: 'dots', 'aria-hidden': 'true' }, here.map((one) => el('i', { color: one.state }))), el('span', { class: 'name' }, name), el('span', { class: 'many' }, [here.length ? `${here.length} open` : null, lost ? `${lost} lost` : null, aims[id].length && !here.length ? many(aims[id].length, 'goal') : null].filter(Boolean).join(', ') || 'Nothing yet'))
  })), told]
}
/** The app of a house, signed in: the way in is made now, works once, and is never shown. */
async function enter(one, button) {
  button.disabled = true
  try { const res = await fetch('/api/app', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ house: one.id }) }), got = await res.json(); if (!res.ok) throw new Error(got.error); if (!safe(got.url)) throw new Error('The app gave no way in.'); location.href = got.url } catch (error) { say(error.message) } finally { button.disabled = false }
}
const faults = () => shown().flatMap((one) => (one.last?.faults ?? []).map((fault) => `${one.name}: ${fault}`))
const last = () => shown().map((one) => one.last?.at).filter(Boolean).sort()[0]
const stand = (work) => el('p', { class: 'stand' }, el('i', { color: work.state, 'aria-hidden': 'true' }), el('span', {}, el('b', {}, STATE[work.state]), `. ${work.why}.`), badge(work), horizon(work))
const quote = (work) => work.quote && el('blockquote', {}, `“${work.quote}”`, el('footer', {}, `Asked ${work.asked ? new Date(work.asked).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : 'some time ago'}${work.times > 1 ? `, in ${work.times} chats` : ''}`))
/** An agent says it is done and nothing proves it yet. */
const shownProof = (work, asks = true) => work.state === 'review' && work.unverifiedProof && el('div', { class: 'proof' }, el('b', {}, 'Is this done?'), el('p', {}, `${work.unverifiedProof.by} says so, and showed `, away(work.unverifiedProof.ref), `. ${work.unverifiedProof.says}.`), asks && el('div', { class: 'acts' }, act('done', work, { look: 'btn main' }), act('reopen', work)))
const picker = (work) => asking === key(work) && el('div', { class: 'when', role: 'group', 'aria-label': 'Bring it back' }, el('span', {}, 'Bring it back'),
  [['+3 days', 3], ['+7 days', 7], ['+30 days', 30], ['No date', null]].map(([name, n], at) => el('button', { class: 'btn', type: 'button', 'data-k': `when:${at}`, onclick: () => wake(work, n && inDays(n)) }, name, place().page === 'triage' && el('kbd', { 'aria-hidden': 'true' }, String(at + 1)))))

/** What somebody has typed and not sent stays when the page is drawn again. */
const drafts = new Map()
const typed = (name, given) => el('input', { ...given, 'data-k': name, value: drafts.get(name) ?? given.value, oninput: (event) => drafts.set(name, event.target.value) })
const form = (name, given, ...inside) => el('form', { ...given, onsubmit: (event) => { event.preventDefault(); const box = event.currentTarget.querySelector('input'); given.onsubmit(box.value.trim(), () => drafts.delete(name)) } }, ...inside)

// ---------------------------------------------------------------- Today
function spotlight(work) {
  const at = work.places.find((one) => safe(one.url))
  return el('section', { class: 'spot lit-box', 'aria-label': 'Your one thing' }, el('p', { class: 'facts' }, 'Your one thing'), el('h2', {}, el('a', { href: href(work) }, work.yours || work.title)), el('p', { class: 'said' }, work.yours ? `For: ${work.title}` : work.left || work.why), el('p', { class: 'facts line' }, badge(work), [work.id, shown().length > 1 && work.of, DISTANCE[work.distance], work.due && `due ${day(work.due)}`, ago(work.days)].filter(Boolean).join(' · ')),
    el('div', { class: 'acts' }, act('done', work, { look: 'btn main' }), act('copy', work, { name: 'Copy' }), el('a', { class: 'btn', href: href(work) }, 'Open'), at && el('a', { class: 'btn', href: at.url, target: '_blank', rel: 'noreferrer' }, 'Go to its place')))
}
function today() {
  const works = all(), near = works.filter((one) => !far || one.distance === far), of = (one) => near.filter((work) => work.state === one).sort(order), lost = works.filter((one) => one.state === 'lost'), week = shown().reduce((sum, one) => sum + one.doneThisWeek, 0), at = last()
  if (!works.length) return [el('div', { class: 'hero' }, el('h1', {}, 'Nothing read yet.'), el('p', {}, 'Tell house.json where your work happens, then run task-os gather.')), el('div', { class: 'apps' }, addButton())]
  const one = works.filter((work) => work.state === 'you').sort((a, z) => byScore(a, z) || order(a, z))[0]
  return [one && spotlight(one),
    el('div', { class: one ? 'hero second' : 'hero' }, el('h1', { class: lost.length ? null : 'fine' }, el('em', {}, lost.length ? many(lost.length, 'thing') : 'Nothing'), lost.length ? ' you asked for got lost.' : ' got lost.'),
      el('p', {}, `${lost.length ? 'The chats they were asked in ended, and no issue, person or running chat carries them. ' : ''}${many(works.filter((work) => work.state === 'moving').length, 'thing')} moving, ${week} finished this week.${at ? ` Read ${since(at)}.` : ''}`)),
    el('div', { class: 'apps' }, shown().filter((each) => each.app).map((each) => el('button', { class: 'btn', type: 'button', 'data-k': `app:${each.id}`, onclick: (event) => enter(each, event.currentTarget) }, `Open the ${each.name} app`)), addButton()),
    faults().length > 0 && el('p', { class: 'fault', role: 'alert' }, `Not everything could be read. ${faults().join(' · ')}`), ...distances(works),
    list('To check', 'An agent says these are done. Look, then say yes or no.', of('review'), 6),
    list('Also waits on you', 'Nobody else can do these.', of('you').filter((work) => key(work) !== key(one)), 6),
    list('Ready next', `Nothing blocks these and nobody holds them. The best one to start is first${shown().length > 1 ? ', and the houses take turns' : ''}.`, readyNext().filter((work) => !far || work.distance === far), 6, { scored: true }),
    list('Lost', 'Give one to an agent, or let it go.', of('lost'), 12), list('Just asked', 'Asked lately. Nobody has them yet.', of('new'), 6), list('Triage', 'A quick look decides whether these are work at all.', of('triage'), 5), list('Moving', null, of('moving')), list('Blocked', 'Each waits for another piece of work to finish.', of('blocked'), 6), list('Next', 'On the plan, not started.', of('next'), 5), list('Gone quiet', 'On a list somewhere, and nobody has touched them.', of('quiet'), 5),
    list('Found finished', 'A later answer or a merged change shows these are done. If one is not, open it again.', near.filter((work) => work.shows && work.checked > new Date(Date.now() - 7 * 864e5).toISOString()), 5)]
}
const addButton = () => el('button', { class: 'btn', type: 'button', 'data-k': 'add', onclick: () => addOpen() }, 'Write down new work')

// ---------------------------------------------------------------- Triage
function triage(fresh) {
  const line = queue()
  let n = line.findIndex((one) => key(one) === deck.at)
  if (n < 0) {
    // Somebody else settled the piece you were looking at. The next key was meant for that one, so keys rest for a moment.
    if (fresh && deck.at) { deck.hold = Date.now() + 1000; say('That one was settled elsewhere. Here is the next.') }
    n = Math.max(0, Math.min(deck.n, line.length - 1))
  }
  deck.n = n; deck.at = line[n] ? key(line[n]) : null
  const work = line[n]
  if (!work) return [el('div', { class: 'hero' }, el('h1', { class: 'fine' }, el('em', {}, 'Nothing'), ' to sort.'), el('p', {}, 'What agents say is done, what you asked for twice, and what may be lost comes here, one at a time.')), el('div', { class: 'apps' }, act('undo', { id: '', house: '' }), el('a', { class: 'btn', href: '#/' }, 'Back to Today'))]
  const twin = work.likelyDuplicate, pulls = pullsOf(work), parts = partsOf(work).filter(([, much]) => much > 0), fact = (name, ...value) => value[0] && [el('dt', {}, name), el('dd', {}, ...value)]
  return [el('article', { class: 'one deck' }, el('p', { class: 'facts' }, `${n + 1} of ${line.length} · ${work.id}${shown().length > 1 ? ` · ${work.of}` : ''}`), el('h1', {}, el('a', { href: href(work) }, work.title)), stand(work), shownProof(work, false), quote(work),
    el('dl', {}, fact('Still missing', work.left), fact('Changes from its chat', ...pulls.slice(0, 5).map((one) => el('div', {}, away(one.url, one.name))))),
    twin && el('div', { class: 'twin' }, el('div', {}, el('p', { class: 'facts' }, 'Looks like the same thing'), el('a', { href: `#/${work.house}/${twin.id}` }, twin.title), el('p', { class: 'facts' }, `${twin.id} · ${STATE[twin.state]}`)), act('merge', work, { withKey: true })),
    el('div', { class: 'acts keys-row', role: 'group', 'aria-label': 'What to do with it' }, ['accept', 'done', 'later', 'drop'].map((id) => act(id, work, { look: id === (work.state === 'review' ? 'done' : 'accept') ? 'btn main' : 'btn', withKey: true })), act('reopen', work), act('copy', work)), picker(work),
    el('div', { class: 'steps', role: 'group', 'aria-label': 'How far off' }, Object.entries(DISTANCE).map(([id, name], at) => el('button', { type: 'button', 'data-k': `to:${id}`, 'aria-pressed': String(work.distance === id), 'aria-keyshortcuts': String(at + 1), onclick: () => shift(work, id) }, name, el('kbd', { 'aria-hidden': 'true' }, String(at + 1))))),
    el('div', { class: 'acts turn' }, act('back', work, { name: 'Before', withKey: true }), act('next', work, { name: 'Next', withKey: true }), act('undo', work, { withKey: true })),
    parts.length > 0 && el('div', { class: 'made' }, el('p', { class: 'facts' }, `Score ${work.score}`), el('div', { class: 'stack', role: 'img', 'aria-label': parts.map(([id, much]) => `${PARTS[id]} ${much}`).join(', ') }, parts.map(([id, much]) => { const part = el('i', { class: `part-${id}`, title: `${PARTS[id]}: ${much}` }); part.style.flexGrow = much; return part })), el('p', { class: 'under' }, parts.map(([id, much]) => el('span', {}, el('i', { class: `part-${id}` }), `${PARTS[id]} ${much}`)))))]
}

// ---------------------------------------------------------------- Everything
function everything() {
  const works = all().filter((one) => (!far || one.distance === far) && words.toLowerCase().split(/\s+/).filter(Boolean).every((word) => `${one.id} ${one.title} ${one.quote ?? ''} ${one.who ?? ''} ${one.project ?? ''}`.toLowerCase().includes(word))), some = works.filter((one) => (state ? one.state === state : words ? true : live(one))).sort(order), most = wide.has('all') ? some.length : 60
  return [el('div', { class: 'hero' }, el('h1', {}, words ? `“${words}”` : 'Everything')), el('div', { class: 'pills', role: 'group', 'aria-label': 'State' }, Object.entries(STATE).map(([id, name]) => [id, name, works.filter((one) => one.state === id).length]).filter(([, , n]) => n).map(([id, name, n]) => el('button', { type: 'button', 'data-k': `state:${id}`, 'aria-pressed': String(state === id), onclick: () => { state = state === id ? null : id; draw() } }, el('i', { color: id, 'aria-hidden': 'true' }), name, el('b', {}, String(n))))),
    some.length ? el('ul', { class: 'rows' }, some.slice(0, most).map((work) => row(work))) : el('p', { class: 'fine-line' }, 'Nothing like that.'), some.length > most && el('button', { class: 'btn more', type: 'button', onclick: () => { wide.add('all'); draw() } }, `Show all ${some.length}`)]
}

// ---------------------------------------------------------------- Goals
/** How fast it goes and where that ends. With nothing finished yet there is no speed, and no date is made up. */
function speed({ velocity }) {
  if (!velocity) return null
  if (!velocity.weeksSampled) return el('p', { class: 'speed' }, 'Nothing finished under it yet, so there is no speed to go by.')
  return el('p', { class: 'speed' }, el('b', {}, `${velocity.closedPerWeek} units/wk`), velocity.remainingUnits > 0 ? [' · at this speed ', el('b', {}, `${velocity.forecastDays}d`), ` for the ${velocity.remainingUnits} units still open`] : ' · nothing open under it')
}
function goals() {
  return [el('div', { class: 'hero' }, el('h1', {}, 'Where it all goes'), el('p', {}, 'Every goal, near to far. The time to each is guessed again when a better model comes out, and the old guess stays, so you can watch it shrink. A job counts as one unit, a goal as eight, an idea as half.')),
    ...shown().map((one) => el('section', {}, el('h2', {}, one.name), one.goals.length ? one.goals.map((goal) => {
      const now = goal.guesses.at(-1), change = goal.compression, bar = [['done', goal.done], ['moving', goal.moving], ['review', goal.review ?? 0], ['you', goal.you], ['blocked', goal.blocked ?? 0], ['lost', goal.lost]]
      return el('div', { class: 'goal' }, el('h3', {}, goal.title), goal.of > 0 && el('div', { class: 'bar', role: 'img', 'aria-label': `${goal.done} of ${goal.of} done` }, bar.filter(([, n]) => n > 0).map(([id, n]) => { const part = el('i', { color: id }); part.style.width = `${(100 * n) / goal.of}%`; return part })), el('p', { class: 'facts' }, [DISTANCE[goal.distance], `${goal.done} of ${goal.of} done`, goal.lost && `${goal.lost} lost`, goal.you && `${goal.you} wait on you`, goal.review && `${goal.review} to check`, goal.blocked && `${goal.blocked} blocked`].filter(Boolean).join(' · ')), speed(goal),
        change && el('p', { class: `delta ${change.pct < 0 ? 'less' : change.pct > 0 ? 'more-days' : ''}` }, change.text), now && el('div', { class: 'guess' }, goal.guesses.slice(-4).map((had) => el('div', { class: had === now ? null : 'old' }, el('b', {}, long(had.days)), `${had.at.slice(0, 10)}, ${had.by}`))), now?.faster && el('p', { class: 'faster' }, `What would cut it most: ${now.faster}`))
    }) : el('p', {}, 'No goals yet. They go in house.json.')))]
}

// ---------------------------------------------------------------- one piece
const WHY = (work) => { const parts = partsOf(work), most = Math.max(14, ...parts.map(([, n]) => n)); return work.scoreParts && el('section', { class: 'sum' }, el('h2', {}, 'Why it stands where it does', el('small', {}, `★${work.score}`)), el('dl', { class: 'bars' }, parts.map(([id, n]) => { const part = el('i', { class: `part-${id}` }); part.style.width = `${(100 * n) / most}%`; return [el('dt', {}, PARTS[id]), el('dd', { class: n ? null : 'none' }, el('span', {}, part), el('b', {}, String(n)))] }))) }

/** The piece, what it waits for above it and what it frees below, each under its distance. An arrow goes from what must be done first. */
function chain(work) {
  const full = (one) => whole(`${work.house}/${one.id}`), above = (work.needs ?? []).map(full).filter(Boolean), under = (work.frees ?? []).map(full).filter(Boolean)
  if (!above.length && !under.length) return null
  const small = main.clientWidth < 700, W = small ? 340 : 760, col = W / 5, w = small ? 56 : 92, h = small ? 36 : 34, gap = h + 30, side = (col - w) / 2, most = 3
  const x = (one) => (Object.keys(DISTANCE).indexOf(one.distance) + 0.5) * col, stacks = (some) => { const cols = {}; for (const one of some) (cols[one.distance] ??= []).push(one); return Object.values(cols) }, deep = (some) => Math.max(0, ...stacks(some).map((one) => Math.min(most, one.length)))
  const middle = 48 + deep(above) * gap + h / 2, H = middle + h / 2 + deep(under) * gap + 22, lines = [], nodes = []
  const node = (one, y, chosen) => draws(chosen ? 'g' : 'a', { class: chosen ? 'node chosen' : 'node', color: one.state, ...(chosen ? {} : { href: href(one), tabindex: '-1' }) }, draws('title', {}, `${one.id}: ${one.title} (${STATE[one.state]})`), draws('rect', { x: x(one) - w / 2, y: y - h / 2, width: w, height: h, rx: 9 }), draws('circle', { cx: x(one) - w / 2 + (small ? 9 : 14), cy: y, r: small ? 3 : 4 }), draws('text', { x: x(one) + (small ? 5 : 7), y: y + 4 }, one.id))
  const place = (some, way) => { for (const stack of stacks(some)) { stack.slice(0, most).forEach((one, n) => {
    const y = middle + way * (n + 1) * gap, ox = x(one), cx = x(work), s = cx > ox ? 1 : cx < ox ? -1 : 1, same = cx === ox, edge = middle + way * (h / 2), far = ox + s * (w / 2 + side * 1.3)
    // The first one goes straight. One behind it leaves by its side, round the one in front.
    const first = n === 0 ? [[ox, y - way * (h / 2)], [ox, (y + edge) / 2], [cx, (y + edge) / 2], [cx, edge]] : [[ox + s * (w / 2), y], [far, y], same ? [far, edge + way * 22] : [cx, edge + way * 40], [cx + (same ? s * w * 0.3 : 0), edge]]
    const [a, b, c, d] = way < 0 ? first : [...first].reverse()
    lines.push(draws('path', { d: `M${a} C${b} ${c} ${d}`, 'marker-end': 'url(#tip)' })); nodes.push(node(one, y))
  }); if (stack.length > most) nodes.push(draws('text', { class: 'more-of', x: x(stack[0]), y: middle + way * (most * gap + h / 2 + 8) + (way > 0 ? 6 : 0) }, `+${stack.length - most}`)) } }
  place(above, -1); place(under, 1)
  return el('figure', { class: 'chain' }, draws('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${work.id} waits for ${above.map((one) => one.id).join(', ') || 'nothing'} and frees ${under.map((one) => one.id).join(', ') || 'nothing'}` },
    draws('defs', {}, draws('marker', { id: 'tip', viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 7, markerHeight: 7, orient: 'auto' }, draws('path', { d: 'M0 0L8 4L0 8z' }))),
    Object.keys(DISTANCE).map((id, n) => [draws('rect', { class: n % 2 ? 'lane' : 'lane odd', x: n * col, y: 0, width: col, height: H }), draws('text', { class: 'lane-name', x: (n + 0.5) * col, y: 18 }, SHORT[id])]), lines, nodes, node(work, middle, true)),
  el('figcaption', { class: 'facts' }, 'Arrows go from what has to be done first.'))
}
function needsList(work) {
  // The board knows the state best: an edge carries the one from before it was known what is blocked.
  const now = (one) => ({ ...one, state: whole(`${work.house}/${one.id}`)?.state ?? one.state })
  const link = (one) => el('span', {}, whole(`${work.house}/${one.id}`) ? el('a', { href: `#/${work.house}/${one.id}` }, `${one.id} ${one.title}`) : `${one.id} ${one.title}`, el('small', {}, STATE[one.state], one.why && `, ${one.why}`))
  const each = (name, some, more) => el('div', {}, el('h3', {}, name), some.length ? el('ul', {}, some.map(now).map((one) => el('li', {}, el('i', { color: one.state, 'aria-hidden': 'true' }), link(one), more?.(one)))) : el('p', { class: 'facts' }, 'Nothing.'))
  const others = board.houses.find((one) => one.id === work.house).work.filter((one) => live(one) && one.id !== work.id && !(work.needs ?? []).some((had) => had.id === one.id)), box = `need:${key(work)}`
  /** A number, or words that name one piece only. */
  const meant = (text) => { const id = /^(?:t-?)?(\d+)\b/i.exec(text)?.[1]; if (id) return `T-${id}`; const some = others.filter((one) => text.toLowerCase().split(/\s+/).every((word) => one.title.toLowerCase().includes(word))); return some.length === 1 ? some[0].id : null }
  return el('section', { class: 'deps' }, el('h2', {}, 'What it hangs on'), chain(work), el('div', { class: 'both' },
    each('Waits for', work.needs ?? [], (one) => el('button', { class: 'btn', type: 'button', 'data-k': `unneed:${one.id}`, 'aria-label': `Stop waiting for ${one.id}`, onclick: () => change(work, 'unneed', { needs: one.id }, `It no longer waits for ${one.id}.`) }, 'Unblock')), each('Frees', work.frees ?? [])),
  live(work) && form(box, { class: 'inline', onsubmit: (text, clear) => { if (!text) return; const id = meant(text); if (!id) return say('Say which one: its number, or words only one title has.'); change(work, 'need', { needs: id }, `It waits for ${id} now.`, clear) } },
    el('label', {}, el('span', {}, 'Add what it waits for'), typed(box, { type: 'text', list: 'others', placeholder: 'T-12, or words in its title', autocomplete: 'off' })), el('datalist', { id: 'others' }, [...others].sort(byScore).slice(0, 200).map((one) => el('option', { value: `${one.id} ${one.title}` }))), el('button', { class: 'btn', type: 'submit' }, 'Add')))
}
function piece(at, id) {
  const work = whole(`${at}/${id}`)
  if (!work) return [el('a', { class: 'back', href: '#/' }, '← Today'), el('div', { class: 'hero' }, el('h1', {}, `There is no ${id} here.`))]
  const aims = board.houses.find((one) => one.id === at).goals, goal = aims.some((one) => String(one.n) === String(work.goal)) ? String(work.goal) : ''
  const fact = (name, ...value) => value[0] && [el('dt', {}, name), el('dd', {}, ...value)], field = (name, ...inside) => el('label', {}, el('span', {}, name), ...inside)
  const pick = (name, verb, now, some, told, none) => field(name, el('select', { 'data-k': `pick:${verb}`, onchange: (event) => change(work, verb, { [verb === 'move' ? 'distance' : verb]: event.target.value }, told) }, none != null && el('option', { value: '', selected: !now, disabled: verb === 'priority' }, none), Object.entries(some).map(([value, title]) => el('option', { value, selected: now === value }, title))))
  const dated = (name, box, now, set, unset) => form(box, { class: 'dated', onsubmit: (text, clear) => (text ? set(text, clear) : say('Pick a day first.')) }, field(name, typed(box, { type: 'date', value: now?.slice(0, 10) ?? '', max: '2199-12-31' })), el('button', { class: 'btn', type: 'submit' }, 'Set'), now && unset && el('button', { class: 'btn', type: 'button', onclick: unset }, 'Clear'))
  const dueBox = `due:${key(work)}`, wakeBox = `wake:${key(work)}`, over = [...OVER, 'later'].includes(work.state)
  return [el('article', { class: 'one' }, el('a', { class: 'back', href: '#/' }, '← Today'), el('h1', {}, work.title), stand(work), shownProof(work),
    work.claim && el('div', { class: 'held' }, el('p', {}, 'Held by ', el('b', {}, work.claim.who), ` until ${clock(work.claim.until)}`), act('release', work)), quote(work),
    el('div', { class: 'acts' }, over ? act('reopen', work, { look: 'btn main' }) : [act('copy', work, { look: work.state === 'review' ? 'btn' : 'btn main' }), work.state !== 'review' && act('done', work, { name: 'It is done' }), act('later', work), act('drop', work, { name: 'Let it go' }), act('merge', work)]), !over && picker(work),
    el('div', { class: 'set' }, pick('Priority', 'priority', work.priority, PRIORITY, 'Priority set.', work.priority ? null : 'Not set'), pick('How far off', 'move', work.distance, DISTANCE, 'Moved.'), aims.length > 0 && pick('Goal', 'goal', goal, Object.fromEntries(aims.map((one) => [String(one.n), one.title])), 'Goal set.', 'None'),
      dated('Due', dueBox, work.due, (due, clear) => change(work, 'due', { due }, `Due ${day(due)}.`, clear), () => change(work, 'due', { due: '' }, 'No date any more.', () => drafts.delete(dueBox))), live(work) && dated('Put off until', wakeBox, work.state === 'later' ? work.said_until : null, (until, clear) => { if (until < inDays(1)) return say('Pick a day after today.'); clear(); wake(work, until) })),
    el('dl', {}, fact('What only you can do', work.state === 'you' && work.yours), fact('Still missing', work.left), fact('Done when', work.about), fact('With', work.who), fact('What shows it', work.shows), fact('Proof', work.proof && work.state !== 'review' && away(work.proof)),
      fact('Where it stands', ...work.places.map((one) => el('div', {}, away(one.url, one.title), ` · ${one.state === 'left' ? 'left unfinished' : one.state}${one.moved ? ` · ${since(one.moved)}` : ''}`))), fact('Looked for', work.checked && live(work) && `Every later answer and merged change, ${since(work.checked)}. None shows it finished.`), fact('Name', `${work.id}, ${work.of}`))), needsList(work), WHY(work)]
}

// ---------------------------------------------------------------- the palette and the box for new work
const mac = /mac|iphone|ipad/i.test(navigator.platform)
/** How well words fit a text: whole words first, then the letters in order. Null when they do not. */
function fits(asked, text) {
  const hay = text.toLowerCase(); let much = 0
  for (const word of asked.toLowerCase().split(/\s+/).filter(Boolean)) {
    const at = hay.indexOf(word)
    if (at >= 0) { much += 20 + (at === 0 || /[^\p{L}\p{N}]/u.test(hay[at - 1]) ? 8 : 0) - Math.min(8, at / 12); continue }
    if (word.length < 3) return null
    let from = -1, start = -1
    for (const letter of word) { from = hay.indexOf(letter, from + 1); if (from < 0) return null; if (start < 0) start = from }
    if (from - start > word.length * 3) return null
    much += 6 - (from - start) / word.length
  }
  return much
}
const choose = (id) => { house = id; try { id ? localStorage.setItem('house', id) : localStorage.removeItem('house') } catch { /* a private window */ } deck.at = null; draw() }
let found = [], on = 0
function look() {
  const text = ask.value.trim(), here = current(), can = ACTIONS.filter((one) => (one.on === 'page' ? one.when() : here && (one.on === 'work' || place().page === 'triage') && one.when(here)))
  const orders = [...can.map((one) => ({ name: one.name(here), side: one.on === 'work' ? here.id : one.on === 'deck' ? 'Triage' : '', first: one.on === 'work' ? 3 : 1, run: () => one.run(one.on === 'page' ? undefined : whole(key(here)) ?? here) })), ...(board.houses.length > 1 ? [{ id: null, name: 'all houses' }, ...board.houses] : []).filter((one) => one.id !== house).map((one) => ({ name: `Show ${one.name}`, side: 'House', first: 0, run: () => choose(one.id) }))]
  const works = board.houses.flatMap(worksOf).map((work) => ({ name: work.title, side: [work.id, board.houses.length > 1 && work.of, STATE[work.state]].filter(Boolean).join(' · '), color: work.state, hay: `${work.id} ${work.title} ${work.project ?? ''} ${work.who ?? ''}`, first: live(work) ? 1 : -4, much: work.score ?? 0, run: () => { location.hash = href(work) } }))
  if (text) {
    const rate = (one) => { const much = fits(text, one.hay ?? one.name); return much == null ? [] : [{ ...one, rank: much + one.first }] }, sort = (a, z) => z.rank - a.rank || (z.much ?? 0) - (a.much ?? 0)
    found = [...[...orders.flatMap(rate)].sort(sort).slice(0, 6), ...[...works.flatMap(rate)].sort(sort).slice(0, 10)].sort(sort)
    found.push({ name: `Write down “${text}”`, side: 'New work', run: () => addOpen(text) })
  } else found = [...orders, ...works.filter((one) => one.first > 0).sort((a, z) => z.much - a.much).slice(0, 5)]
  on = Math.min(on, found.length - 1)
  answers.replaceChildren(...found.map((one, n) => el('li', { role: 'option', id: `answer-${n}`, 'aria-selected': String(n === on), onpointermove: () => mark(n), onclick: () => choice(n) }, one.color && el('i', { color: one.color, 'aria-hidden': 'true' }), el('span', {}, one.name), one.side && el('small', {}, one.side))))
  mark(on)
}
function mark(n) {
  on = n
  ;[...answers.children].forEach((one, at) => one.setAttribute('aria-selected', String(at === n)))
  ask.setAttribute('aria-activedescendant', `answer-${n}`)
}
const choice = (n) => { const one = found[n]; palette.close(); one?.run() }
const paletteOpen = () => { if (!board) return; adder.close(); ask.value = ''; on = 0; palette.showModal(); look(); ask.focus() }
ask.addEventListener('input', () => { on = 0; look() })
ask.addEventListener('keydown', (event) => {
  if (event.isComposing) return
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); if (found.length) { mark((on + (event.key === 'ArrowDown' ? 1 : -1) + found.length) % found.length); answers.children[on].scrollIntoView({ block: 'nearest' }) } }
  else if (event.key === 'Enter' && !event.repeat) { event.preventDefault(); choice(on) }
})

function addOpen(title = '') {
  if (!board) return
  const pick = (name, id, some, now) => el('label', {}, el('span', {}, name), el('select', { name: id }, Object.entries(some).map(([value, words]) => el('option', { value, selected: value === now }, words))))
  adder.replaceChildren(el('form', { onsubmit: async (event) => {
    event.preventDefault()
    const given = Object.fromEntries(new FormData(event.currentTarget)), at = given.house ?? house ?? board.houses[0].id
    if (!given.title.trim()) return
    await send(at, undefined, 'add', { title: given.title, distance: given.distance, ...(given.priority ? { priority: given.priority } : {}) }, (got) => `${got.id} is written down.`, () => adder.close())
  } }, el('h2', { id: 'adder-name' }, 'Write down new work'), el('label', {}, el('span', {}, 'What will be true when it is done'), el('input', { name: 'title', type: 'text', required: true, maxlength: 200, value: title, autocomplete: 'off' })),
  el('div', { class: 'set' }, board.houses.length > 1 && pick('House', 'house', Object.fromEntries(board.houses.map((one) => [one.id, one.name])), house ?? board.houses[0].id), pick('How far off', 'distance', DISTANCE, 'month'), pick('Priority', 'priority', { '': 'Not set', ...PRIORITY }, '')),
  el('div', { class: 'acts' }, el('button', { class: 'btn main', type: 'submit' }, 'Write it down'), el('button', { class: 'btn', type: 'button', onclick: () => adder.close() }, 'Not now'))))
  adder.showModal(); adder.querySelector('input').focus()
}
for (const box of [palette, adder]) box.addEventListener('pointerdown', (event) => { if (event.target === box) box.close() })

// ---------------------------------------------------------------- drawing and reading
const writes = (at) => Boolean(at?.closest?.('input, textarea, select, [contenteditable=true]'))
let waiting = false, pressing = false
/** `fresh`: news from outside. It waits while somebody is typing or in the middle of a press, so nothing moves under their hand. */
function draw(fresh = false) {
  if (!board) return
  if (fresh && (pressing || (main.contains(document.activeElement) && writes(document.activeElement)))) { waiting = true; return }
  waiting = false
  const here = place(), names = [{ id: null, name: 'All' }, ...board.houses], had = document.activeElement, held = main.contains(had) && had !== main ? had.dataset.k ?? had.getAttribute('href') : null
  houses.replaceChildren(...(board.houses.length > 1 ? names.map((one) => el('button', { type: 'button', 'aria-pressed': String(house === one.id), onclick: () => choose(one.id) }, one.name)) : []))
  houses.hidden = board.houses.length < 2
  for (const link of document.querySelectorAll('.places a')) { if (link.getAttribute('href') === { today: '#/', triage: '#/triage', all: '#/all', goals: '#/goals' }[here.page]) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current') }
  const page = here.page === 'piece' ? piece(here.house, here.id) : here.page === 'triage' ? triage(fresh) : here.page === 'all' ? everything() : here.page === 'goals' ? goals() : today()
  main.replaceChildren(...page.flat(9).filter(Boolean))
  const due = queue().length; by('due').hidden = !due; by('due').textContent = due > 99 ? '99+' : String(due)
  if (held) [...main.querySelectorAll('[data-k], a[href]')].find((one) => (one.dataset.k ?? one.getAttribute('href')) === held)?.focus({ preventScroll: true })
}
let asked = 0, got = 0, readAt = 0
async function read(fresh = false) {
  const n = ++asked
  try {
    const res = await fetch('/api/board'); if (!res.ok) throw new Error(await res.text())
    const next = await res.json()
    // An answer that was overtaken by a later one is old news.
    if (n < got) return
    got = n; readAt = Date.now(); board = next; by('away').hidden = true
    if (house && !board.houses.some((one) => one.id === house)) house = null
    draw(fresh)
  } catch (error) { if (!board) main.replaceChildren(el('p', { class: 'fault', role: 'alert' }, `Task OS did not answer. ${error.message}`)); else by('away').hidden = false }
}
let checking = false
async function tick() {
  if (document.hidden || checking || busy) return
  checking = true
  try {
    const res = await fetch('/api/stamp'); if (!res.ok) throw new Error(String(res.status))
    const { stamp } = await res.json(); by('away').hidden = true
    if (!board || stamp !== board.stamp || Date.now() - readAt >= BOARD_MS) await read(true)
  } catch { by('away').hidden = !board } finally { checking = false }
}

let from = location.hash
addEventListener('hashchange', () => { if (location.hash !== '#/all' && from === '#/all' && words) { words = ''; find.value = '' } from = location.hash; asking = null; tip = null; draw(); scrollTo(0, 0); main.focus({ preventScroll: true }) })
find.addEventListener('input', () => { words = find.value.trim(); if (words && location.hash !== '#/all') location.hash = '#/all'; else draw() })
by('chord').textContent = mac ? '⌘K' : 'Ctrl K'
by('keys').addEventListener('click', paletteOpen)
addEventListener('keydown', (event) => {
  if (event.isComposing) return
  const pressed = event.key?.toLowerCase() ?? ''
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && pressed === 'k') { event.preventDefault(); if (!event.repeat) palette.open ? palette.close() : paletteOpen(); return }
  if (event.repeat || event.metaKey || event.ctrlKey || event.altKey || writes(event.target) || palette.open || adder.open || !board) return
  if (pressed === 'escape' && (asking || tip)) { asking = null; tip = null; return draw() }
  const work = current()
  if (place().page !== 'triage' || busy || Date.now() < deck.hold) return
  // While it asks when to bring a piece back, the figures answer that.
  if (work && asking === key(work) && /^[1-5]$/.test(pressed)) return main.querySelectorAll('.when button')[Number(pressed) - 1]?.click()
  const one = ACTIONS.find((each) => each.key === pressed)
  if (!one || (one.id !== 'undo' && !work) || !one.when(work)) return
  event.preventDefault(); one.run(work)
})
addEventListener('pointerdown', () => { pressing = true }, true)
for (const end of ['pointerup', 'pointercancel']) addEventListener(end, () => setTimeout(() => { pressing = false; if (waiting) draw(true) }), true)
main.addEventListener('focusout', () => setTimeout(() => { if (waiting) draw(true) }, 300))
document.addEventListener('click', (event) => { if (tip && !event.target.closest?.('.score')) tipShow(null) })
matchMedia('(max-width: 760px)').addEventListener('change', () => draw(true))
addEventListener('visibilitychange', tick)
setInterval(tick, STAMP_MS)
read()
