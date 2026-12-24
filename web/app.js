// The page. Everything on it comes from /api/board; every change is one verb sent to /api/do, and the board is read again.
const DISTANCE = { now: 'Now', month: 'This month', year: 'This year', ten: 'Ten years', hundred: 'A hundred years' }
const STATE = { you: 'Waits on you', lost: 'Lost', new: 'Just asked', quiet: 'Gone quiet', moving: 'Moving', next: 'Next', later: 'Later', done: 'Done', dropped: 'Let go' }
const main = document.getElementById('main'), find = document.getElementById('find'), houses = document.getElementById('houses'), toast = document.getElementById('toast')
let board = null, far = null, state = null, words = '', wide = new Set()
let house = (() => { try { return localStorage.getItem('house') } catch { return null } })()

/** Words from a chat or a client are only ever text here, never markup. */
function el(tag, given = {}, ...inside) {
  const at = document.createElement(tag)
  for (const [key, value] of Object.entries(given)) { if (value == null || value === false) continue; if (key.startsWith('on')) at.addEventListener(key.slice(2), value); else if (key === 'color') at.style.setProperty('--c', `var(--${value})`); else at.setAttribute(key, value === true ? '' : value) }
  at.append(...inside.flat().filter((one) => one != null && one !== false)); return at
}
const safe = (url) => (/^https?:\/\//.test(url ?? '') ? url : null)
const ago = (days) => (days < 0.05 ? 'just now' : days < 1 ? `${Math.max(1, Math.round(days * 24))} h ago` : days < 60 ? `${Math.round(days)} ${Math.round(days) === 1 ? 'day' : 'days'} ago` : `${Math.round(days / 30)} months ago`)
const many = (n, one, more = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : more}`
const long = (days) => (days < 60 ? many(Math.round(days), 'day') : days < 700 ? many(Math.round(days / 30), 'month') : many(Math.round(days / 365), 'year'))
const shown = () => board.houses.filter((one) => !house || one.id === house)
const all = () => shown().flatMap((one) => one.work.map((work) => ({ ...work, house: one.id, of: one.name })))
const RANK = { now: 0, month: 1, year: 2, ten: 3, hundred: 4 }
/** What a person asked for in the most chats comes first: asking again is the plainest sign that it matters. */
const order = (a, z) => (z.state === 'lost' && a.state === 'lost' ? z.times - a.times : 0) || RANK[a.distance] - RANK[z.distance] || (z.asked ?? '').localeCompare(a.asked ?? '')
const say = (text) => { toast.textContent = text; toast.classList.add('on'); clearTimeout(say.at); say.at = setTimeout(() => toast.classList.remove('on'), 2600) }

async function change(work, verb, more, told) {
  const got = await fetch('/api/do', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ house: work.house, id: work.id, verb, ...more }) }).then((res) => res.json()).catch(() => ({ error: 'No answer. Is Task OS running?' }))
  say(got.error ?? told); if (!got.error) await read()
}
const brief = (work) => [`Finish this for me: ${work.title}`, work.quote && `What I said: “${work.quote}”`, work.left && `Still missing: ${work.left}`, work.about && `It is done when: ${work.about}`, ...work.places.filter((one) => safe(one.url)).map((one) => `Where it stands: ${one.url}`), `It is ${work.id} in Task OS. First run: task-os take ${work.id} --who "<this chat>" --house ${work.house}. When it is done and you have seen it work: task-os done ${work.id} --proof <link> --house ${work.house}`].filter(Boolean).join('\n')
const copy = (work) => navigator.clipboard.writeText(brief(work)).then(() => say('Copied. Paste it into a new chat.'), () => say('This browser would not copy it.'))

function row(work) {
  const yours = work.state === 'you' && work.yours, under = yours ? `For: ${work.title}` : work.shows ? work.shows.slice(0, 180) : work.left || (work.quote && `“${work.quote}”`)
  const where = [work.id, shown().length > 1 && work.of, STATE[work.state], work.times > 1 && `asked in ${work.times} chats`, work.who && `with ${work.who}`, ago(work.days)].filter(Boolean).join(' · ')
  return el('li', { class: 'row' }, el('i', { color: work.state, 'aria-hidden': 'true' }), el('div', {}, el('a', { class: 'title', href: `#/${work.house}/${work.id}` }, yours || work.title), under && el('p', { class: 'said' }, under), el('p', { class: 'facts' }, where)),
    (work.shows || ['lost', 'you', 'new', 'quiet'].includes(work.state)) && el('div', { class: 'acts' }, work.shows ? el('button', { class: 'btn', onclick: () => change(work, 'open', {}, 'Open again.') }, 'Not done') : work.state === 'you' ? el('button', { class: 'btn', onclick: () => change(work, 'done', {}, 'Done. It is off your list.') }, 'Done') : el('button', { class: 'btn', onclick: () => copy(work) }, 'Copy for an agent')))
}
function list(name, line, works, most = 8, lit = false) {
  if (!works.length) return null
  const open = wide.has(name), some = open ? works : works.slice(0, most)
  return el('section', {}, el('h2', {}, name, el('small', {}, String(works.length))), line && el('p', {}, line), el('ul', { class: lit ? 'rows lit-box' : 'rows' }, some.map(row)), works.length > most && el('button', { class: 'btn more', onclick: () => { open ? wide.delete(name) : wide.add(name); draw() } }, open ? 'Show fewer' : `Show all ${works.length}`))
}
function distances(works) {
  const live = works.filter((one) => !['done', 'dropped'].includes(one.state)), sort = ['lost', 'you', 'new', 'moving', 'next', 'quiet', 'later'], told = el('div', { class: 'under' })
  const aims = Object.fromEntries(Object.keys(DISTANCE).map((id) => [id, ['ten', 'hundred'].includes(id) ? shown().flatMap((one) => one.goals.filter((goal) => goal.distance === id).map((goal) => goal.title)) : []]))
  const key = () => told.replaceChildren(...sort.filter((one) => live.some((work) => work.state === one)).map((one) => el('span', {}, el('i', { color: one }), STATE[one])))
  key()
  return [el('div', { class: 'far', role: 'group', 'aria-label': 'How far off', style: live.length < 60 ? '--dot: 22px; --dot-phone: 16px' : live.length < 250 ? '--dot: 14px; --dot-phone: 9px' : null }, Object.entries(DISTANCE).map(([id, name]) => {
    const here = live.filter((one) => one.distance === id).sort((a, z) => sort.indexOf(a.state) - sort.indexOf(z.state)), lost = here.filter((one) => one.state === 'lost').length
    return el('button', { 'aria-pressed': String(far === id), 'aria-label': `${name}: ${here.length} open, ${lost} lost`, onclick: () => { far = far === id ? null : id; draw() }, onpointerover: (event) => { const work = here[[...event.currentTarget.querySelectorAll('i')].indexOf(event.target)]; event.currentTarget.querySelector('.lit')?.classList.remove('lit'); if (!work) return key(); event.target.classList.add('lit'); told.replaceChildren(el('span', {}, el('i', { color: work.state }), el('b', {}, work.title))) }, onpointerleave: (event) => { event.currentTarget.querySelector('.lit')?.classList.remove('lit'); key() } },
      aims[id].length > 0 && el('span', { class: 'aims' }, aims[id].map((title) => el('span', {}, title))), el('span', { class: 'dots', 'aria-hidden': 'true' }, here.map((one) => el('i', { color: one.state }))), el('span', { class: 'name' }, name), el('span', { class: 'many' }, [here.length ? `${here.length} open` : null, lost ? `${lost} lost` : null, aims[id].length && !here.length ? many(aims[id].length, 'goal') : null].filter(Boolean).join(', ') || 'Nothing yet'))
  })), told]
}
/** The app of a house, signed in: the way in is made now, works once, and is never shown. */
async function enter(one, button) {
  button.disabled = true
  try { const res = await fetch('/api/app', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ house: one.id }) }), got = await res.json(); if (!res.ok) throw new Error(got.error); location.href = got.url } catch (error) { say(error.message) } finally { button.disabled = false }
}
const faults = () => shown().flatMap((one) => (one.last?.faults ?? []).map((fault) => `${one.name}: ${fault}`))
const last = () => shown().map((one) => one.last?.at).filter(Boolean).sort()[0]

function today() {
  const works = all(), near = works.filter((one) => !far || one.distance === far), of = (one) => near.filter((work) => work.state === one).sort(order), lost = works.filter((one) => one.state === 'lost'), week = shown().reduce((sum, one) => sum + one.doneThisWeek, 0), at = last()
  if (!works.length) return [el('div', { class: 'hero' }, el('h1', {}, 'Nothing read yet.'), el('p', {}, 'Tell house.json where your work happens, then run task-os gather.'))]
  return [el('div', { class: 'hero' }, el('h1', { class: lost.length ? null : 'fine' }, el('em', {}, lost.length ? many(lost.length, 'thing') : 'Nothing'), lost.length ? ' you asked for got lost.' : ' got lost.'),
    el('p', {}, `${lost.length ? 'The chats they were asked in ended, and no issue, person or running chat carries them. ' : ''}${many(works.filter((one) => one.state === 'moving').length, 'thing')} moving, ${week} finished this week.${at ? ` Read ${ago((Date.now() - Date.parse(at)) / 864e5)}.` : ''}`)),
  shown().some((one) => one.app) && el('div', { class: 'apps' }, shown().filter((one) => one.app).map((one) => el('button', { class: 'btn', onclick: (event) => enter(one, event.currentTarget) }, `Open the ${one.name} app`))),
  faults().length > 0 && el('p', { class: 'fault', role: 'alert' }, `Not everything could be read. ${faults().join(' · ')}`), ...distances(works),
  list('Waits on you', 'Nobody else can do these.', of('you'), 6, true), list('Lost', 'Give one to an agent, or let it go.', of('lost'), 12), list('Just asked', 'In the last day. Nobody has them yet.', of('new'), 6), list('Moving', null, of('moving')), list('Next', 'On the plan, not started.', of('next'), 5), list('Gone quiet', 'On a list somewhere, and nobody has touched them.', of('quiet'), 5), list('Found finished', 'A later answer or a merged change shows these are done. If one is not, open it again.', near.filter((work) => work.shows && work.checked > new Date(Date.now() - 7 * 864e5).toISOString()), 5)]
}
function everything() {
  const works = all().filter((one) => (!far || one.distance === far) && words.toLowerCase().split(/\s+/).filter(Boolean).every((word) => `${one.id} ${one.title} ${one.quote ?? ''} ${one.who ?? ''} ${one.project ?? ''}`.toLowerCase().includes(word))), some = works.filter((one) => (state ? one.state === state : words ? true : !['done', 'dropped'].includes(one.state))).sort(order), most = wide.has('all') ? some.length : 60
  return [el('div', { class: 'hero' }, el('h1', {}, words ? `“${words}”` : 'Everything')), el('div', { class: 'pills', role: 'group', 'aria-label': 'State' }, Object.entries(STATE).map(([id, name]) => [id, name, works.filter((one) => one.state === id).length]).filter(([, , n]) => n).map(([id, name, n]) => el('button', { 'aria-pressed': String(state === id), onclick: () => { state = state === id ? null : id; draw() } }, name, el('b', {}, String(n))))),
    some.length ? el('ul', { class: 'rows' }, some.slice(0, most).map(row)) : el('p', { class: 'fine-line' }, 'Nothing like that.'), some.length > most && el('button', { class: 'btn more', onclick: () => { wide.add('all'); draw() } }, `Show all ${some.length}`)]
}
function goals() {
  return [el('div', { class: 'hero' }, el('h1', {}, 'Where it all goes'), el('p', {}, 'Every goal, near to far. The time to each is guessed again when a better model comes out, and the old guess stays, so you can watch it shrink.')),
    ...shown().flatMap((one) => [el('section', {}, el('h2', {}, one.name), one.goals.length ? one.goals.map((goal) => {
      const now = goal.guesses.at(-1), bar = [['done', goal.done], ['moving', goal.moving], ['you', goal.you], ['lost', goal.lost]]
      return el('div', { class: 'goal' }, el('h3', {}, goal.title), goal.of > 0 && el('div', { class: 'bar', role: 'img', 'aria-label': `${goal.done} of ${goal.of} done` }, bar.map(([id, n]) => { const part = el('i', { color: id }); part.style.width = `${(100 * n) / goal.of}%`; return part })), el('p', { class: 'facts' }, [DISTANCE[goal.distance], `${goal.done} of ${goal.of} done`, goal.lost && `${goal.lost} lost`, goal.you && `${goal.you} wait on you`].filter(Boolean).join(' · ')),
        now && el('div', { class: 'guess' }, goal.guesses.slice(-4).map((had) => el('div', { class: had === now ? null : 'old' }, el('b', {}, long(had.days)), `${had.at.slice(0, 10)}, ${had.by}`))), now?.faster && el('p', {}, `What would cut it most: ${now.faster}`))
    }) : el('p', {}, 'No goals yet. They go in house.json.'))])]
}
function open(at, id) {
  const work = board.houses.filter((one) => one.id === at).flatMap((one) => one.work.map((had) => ({ ...had, house: one.id, of: one.name, goals: one.goals }))).find((one) => one.id === id)
  if (!work) return [el('a', { class: 'back', href: '#/' }, '← Today'), el('div', { class: 'hero' }, el('h1', {}, `There is no ${id} here.`))]
  const over = ['done', 'dropped', 'later'].includes(work.state), goal = work.goals.find((one) => String(one.n) === String(work.goal)), pick = el('select', { 'aria-label': 'How far off', onchange: (event) => change(work, 'move', { distance: event.target.value }, 'Moved.') }, Object.entries(DISTANCE).map(([key, name]) => el('option', { value: key, selected: work.distance === key }, name)))
  const fact = (name, ...value) => value[0] && [el('dt', {}, name), el('dd', {}, ...value)]
  return [el('article', { class: 'one' }, el('a', { class: 'back', href: '#/' }, '← Today'), el('h1', {}, work.title), el('p', { class: 'stand' }, el('i', { color: work.state }), el('span', {}, el('b', {}, STATE[work.state]), `. ${work.why}.`)), work.quote && el('blockquote', {}, `“${work.quote}”`, el('footer', {}, `Asked ${work.asked ? new Date(work.asked).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : 'some time ago'}`)),
    el('div', { class: 'acts' }, over ? el('button', { class: 'btn main', onclick: () => change(work, 'open', {}, 'Open again.') }, 'Open it again') : [el('button', { class: 'btn main', onclick: () => copy(work) }, 'Copy for an agent'), el('button', { class: 'btn', onclick: () => change(work, 'done', {}, 'Done.') }, 'It is done'), el('button', { class: 'btn', onclick: () => change(work, 'later', {}, 'Put off. It will not nag.') }, 'Later'), el('button', { class: 'btn', onclick: () => change(work, 'drop', { why: 'let go on the page' }, 'Let go.') }, 'Let it go')]),
    el('dl', {}, fact('What only you can do', work.state === 'you' && work.yours), fact('Still missing', work.left), fact('Done when', work.about), fact('With', work.who), fact('How far off', pick), fact('Goal', goal?.title), fact('What shows it', work.shows), fact('Proof', work.proof && (safe(work.proof) ? el('a', { href: work.proof, target: '_blank', rel: 'noreferrer' }, work.proof) : work.proof)),
      fact('Where it stands', ...work.places.map((one) => el('div', {}, safe(one.url) ? el('a', { href: one.url, target: '_blank', rel: 'noreferrer' }, one.title) : one.title, ` · ${one.state === 'left' ? 'left unfinished' : one.state}${one.moved ? ` · ${ago((Date.now() - Date.parse(one.moved)) / 864e5)}` : ''}`))), fact('Looked for', work.checked && !['done', 'dropped'].includes(work.state) && `Every later answer and merged change, ${ago((Date.now() - Date.parse(work.checked)) / 864e5)}. None shows it finished.`), fact('Name', `${work.id}, ${work.of}`)))]
}
function draw() {
  if (!board) return
  const [, a, b] = location.hash.split('/'), names = [{ id: null, name: 'All' }, ...board.houses]
  houses.replaceChildren(...(board.houses.length > 1 ? names.map((one) => el('button', { 'aria-pressed': String(house === one.id), onclick: () => { house = one.id; try { one.id ? localStorage.setItem('house', one.id) : localStorage.removeItem('house') } catch { /* a private window */ } draw() } }, one.name)) : []))
  houses.hidden = board.houses.length < 2
  for (const link of document.querySelectorAll('.places a')) { if (link.getAttribute('href') === (b ? '' : `#/${a ?? ''}`)) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current') }
  main.replaceChildren(...(b ? open(a, b) : a === 'all' ? everything() : a === 'goals' ? goals() : today()).filter(Boolean))
}
async function read() {
  try { const res = await fetch('/api/board'); if (!res.ok) throw new Error(await res.text()); board = await res.json(); if (house && !board.houses.some((one) => one.id === house)) house = null; draw() } catch (error) { if (!board) main.replaceChildren(el('p', { class: 'fault', role: 'alert' }, `Task OS did not answer. ${error.message}`)); else say('No answer. Showing the last read.') }
}
let from = location.hash
addEventListener('hashchange', () => { if (location.hash !== '#/all' && from === '#/all' && words) { words = ''; find.value = '' } from = location.hash; draw(); scrollTo(0, 0); main.focus({ preventScroll: true }) })
find.addEventListener('input', () => { words = find.value.trim(); if (words && location.hash !== '#/all') location.hash = '#/all'; else draw() })
addEventListener('visibilitychange', () => { if (!document.hidden) read() })
setInterval(() => document.hidden || read(), 120_000)
read()
