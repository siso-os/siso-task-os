// Quay is made up: a small harbour where Mara and her agents rent out boats. The dates move with today, so it never looks old.
const ago = (days) => new Date(Date.now() - days * 864e5).toISOString()
const lost = (title, quote, left, days, more) => ({ title, quote, left, days, state: 'left', chat: `Chat ${days}`, ...more }), open = (title, days, more) => ({ title, days, state: 'open', ...more })
const all = [
  lost('Boats are sorted by price', 'can we get the boat list sorted by price please, people keep asking', 'The prices are in; the sort itself was never built.', 6, { distance: 'now', goal: 1 }),
  lost('A booking can be cancelled from the phone', 'let people cancel by themselves, I do not want to be called at night', 'Works on the desktop page only.', 9, { distance: 'now', goal: 1 }),
  lost('The harbour map shows which berths are free', 'the map should just show what is free right now', 'The map is drawn. Nothing feeds it yet.', 15, { distance: 'month', goal: 1 }),
  lost('Regulars get their usual boat offered first', 'regulars should not have to look for their boat every time', 'Never started; the chat moved on to the storm.', 21, { distance: 'month', goal: 1 }),
  lost('Winter storage can be booked online', 'and storage for the winter, same thing, online', 'Only the price list was written.', 27, { distance: 'month', goal: 1 }),
  lost('A second harbour tries Quay for a month', 'ask the people across the bay if they want to try it', 'The letter was written and not sent.', 33, { distance: 'year', goal: 2 }),
  lost('The card reader works at the fuel pump', 'the reader on the pump is still broken', 'The part is known; nobody ordered it.', 4, { distance: 'now', goal: 1, needs: true }),
  lost('The insurance covers night trips', 'check if we are insured after dark', 'The insurer wants a phone call from Mara.', 5, { distance: 'now', needs: true }),
  lost('A photo of each boat, taken this year', 'the photos are ancient, take new ones', 'Asked this morning.', 0.3, { distance: 'now', goal: 1 }),
  { title: 'Booking page loads in a second on a slow phone', days: 0.05, state: 'running', distance: 'now', goal: 1, who: 'Page agent' },
  open('Weather warning before a trip', 1, { distance: 'now', goal: 1, who: 'Weather agent' }), open('Deposit is paid back by itself after the trip', 2, { distance: 'month', goal: 1, who: 'Money agent' }), open('The timetable is in three languages', 3, { distance: 'month', goal: 1 }), open('One page a harbour can start from', 4, { distance: 'year', goal: 2, who: 'Harbour agent' }),
  open('Old bookings move out of the paper book', 40, { distance: 'month' }), open('Life jackets are counted every month', 24, { distance: 'month' }), open('Name the new ferry', 55, { distance: 'year' }), open('A yard that builds wooden boats again', 70, { distance: 'hundred', goal: 3 }), open('Quay runs in five harbours', 30, { distance: 'ten', goal: 2 }),
]
console.log(JSON.stringify(all.map(({ days, ...one }, n) => ({ id: n + 1, ...one, moved: ago(days), asked: ago(days + 0.1) }))))
