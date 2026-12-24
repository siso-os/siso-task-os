// Task OS's five pictures, for the page maker in packages/labs-frame. The work in them is made up; the last one runs the tool's real rule.
import { standing } from './state.mjs';

const LOST = '#ff2d55', MOVING = '#ff7a2e', DONE = '#2fd673', QUIET = '#8d94a3', YOU = '#ffc24a', FRESH = '#f3f4f8';
const noise = (n) => { const v = Math.sin(n * 91.7 + 4.3) * 43758.5453; return v - Math.floor(v); };
const ASKS = {
  lost: ['Sort the boats by price', 'Cancel a booking by phone', 'New photos of each boat', 'Fix the fuel pump reader', 'Winter storage online', 'Regulars get their boat'],
  moving: ['Weather warning', 'Deposit paid back', 'Timetable in three languages'],
  done: ['Booking page', 'Opening hours', 'Map of the harbour', 'Phone number on the door'],
};
const LOOK = {
  asked: { color: QUIET, h: 0.34, glow: 0.12 },
  done: { color: DONE, h: 0.26, glow: 0.3 },
  moving: { color: MOVING, h: 0.6, glow: 0.7 },
  lost: { color: LOST, h: 2.1, glow: 0.5 },
};

export const front = {
  size: [13, 4.6, 9.4],
  camera(aspect, wide) {
    if (aspect < 1.05) return { yaw: 0.6, pitch: 0.52, zoom: 1.06, x: 0.02, y: -0.08 };
    if (wide > 430 && aspect < 1.45) return { yaw: 0.56, pitch: 0.42, zoom: 0.96, x: 0.04, y: -0.14 }; // the sharing card: clear of the number
    return { yaw: 0.56, pitch: 0.42, zoom: 1.14, x: 0.16, y: -0.04 };
  },
  start(s) {
    const COLS = 13, ROWS = 9, say = s.say(), all = [];
    for (let i = 0; i < COLS * ROWS; i++) {
      const x = (i % COLS) - (COLS - 1) / 2, z = Math.floor(i / COLS) - (ROWS - 1) / 2, roll = noise(i * 3 + 1), kind = roll < 0.2 ? 'lost' : roll < 0.42 ? 'moving' : 'done', names = ASKS[kind];
      all.push({ x, z, kind, now: 'asked', name: names[Math.floor(noise(i * 7) * names.length)], b: s.box({ x, z, w: 0.8, d: 0.8, ...LOOK.asked, about: i }) });
    }
    const lost = all.filter((one) => one.kind === 'lost'), bar = s.box({ x: -8, w: 0.07, h: 2.6, d: ROWS + 0.6, color: '#ffe3e8', glow: 0.5, fade: 0, pick: false }), tag = s.label('', { cls: 'is-lit' }).show(false);
    const show = (one, kind, more) => { one.now = kind; one.b.to(LOOK[kind], { speed: kind === 'lost' ? 3.6 : 6, ...more }); };
    let phase = 'asked', at = -8, rest = 1.2, found = 0;
    const tell = () => { if (phase === 'given') say('0 lost', 'Each one has an agent now.'); else if (phase === 'asked') say(`${all.length} asks`, 'Which ones did nobody finish?'); else say(`${found} lost`, 'Asked for in a chat, and never finished.'); };
    const keys = () => { look.disabled = phase === 'read'; give.disabled = phase !== 'found'; };
    function read() { for (const one of all) show(one, 'asked', { speed: 8 }); found = 0; at = -8; phase = 'read'; tell(); keys(); }
    function hand() { lost.forEach((one, n) => show(one, 'moving', { delay: n * 0.05, speed: 4 })); phase = 'given'; rest = 5; tell(); keys(); }
    const look = s.button('Find what got lost', () => { if (s.calm) end(); else read(); }, { main: true }), give = s.button('Give them to an agent', hand);
    const end = () => { for (const one of all) show(one, one.kind); found = lost.length; phase = 'found'; rest = 8; tell(); keys(); };
    if (s.calm) end(); else { tell(); keys(); }
    return {
      frame(time, dt) {
        if (!dt) return;
        if (phase === 'read') {
          at += dt * 5.2;
          bar.set({ x: at, fade: Math.abs(at) > 7 ? 0 : 0.55 });
          for (const one of all) if (one.now === 'asked' && one.x < at) { show(one, one.kind); if (one.kind === 'lost') found++; }
          tell();
          if (at > 7.4) { bar.set({ fade: 0 }); phase = 'found'; rest = 8; keys(); }
        } else if ((rest -= dt) < 0) { if (phase === 'found') hand(); else read(); }
      },
      hover(b) {
        const one = b && all[b.about];
        if (one) tag.text(one.now === 'asked' ? one.name : `${one.name}: ${one.now}`).move({ x: one.x, y: b.at('h') + 0.5, z: one.z });
        tag.show(!!one);
      },
    };
  },
};

export const one = {
  size: [8.4, 3, 5],
  camera: { yaw: 0.3, pitch: 0.46, zoom: 1.02, y: -0.02 },
  start(s) {
    const from = ['Chats', 'GitHub', 'Plans', 'Help desk'].map((name, i) => { const x = (i - 1.5) * 2.1, b = s.box({ x, z: -1.7, w: 1.2, h: [1.9, 1.5, 1.1, 0.8][i], d: 1.2, color: [MOVING, FRESH, YOU, DONE][i], glow: 0.35 }); s.label(name, { on: b }); return { x, h: [1.9, 1.5, 1.1, 0.8][i], color: [MOVING, FRESH, YOU, DONE][i] }; });
    const slab = s.box({ x: 0, z: 1.7, w: 6.4, h: 0.22, d: 1.5, color: LOST, glow: 0.6 });
    s.label('One list', { x: 0, y: -0.35, z: 2.7, cls: 'is-lit' });
    void slab;
    const bits = Array.from({ length: 20 }, (_, i) => ({ from: from[i % 4], to: ((i * 7) % 20) * 0.29 - 2.75, start: i / 20, b: s.box({ w: 0.24, h: 0.24, d: 0.24, color: from[i % 4].color, glow: 1, pick: false }) }));
    return {
      frame(time) {
        for (const bit of bits) {
          const t = s.calm ? bit.start : (time * 0.22 + bit.start) % 1, k = Math.min(1, t * 1.5), ease = k * k * (3 - 2 * k);
          bit.b.set({ x: bit.from.x + (bit.to - bit.from.x) * ease, z: -1.7 + 3.4 * ease, y: bit.from.h * (1 - ease) + 0.24 * ease + Math.sin(ease * Math.PI) * 1.1, fade: t < 0.05 ? t * 20 : t > 0.9 ? (1 - t) * 10 : 1 });
        }
      },
    };
  },
};

export const two = {
  size: [8.2, 2.9, 4.6],
  camera: { yaw: 0.34, pitch: 0.44, zoom: 1.04, y: -0.02 },
  start(s) {
    const PROOF = 5, ask = s.box({ x: 0, z: 1.5, w: 1.6, h: 1.1, d: 1.3, color: LOST, glow: 0.8 }), word = s.label('Lost?', { on: ask, cls: 'is-lit' });
    const row = Array.from({ length: 8 }, (_, i) => s.box({ x: (i - 3.5) * 1.02, z: -1.4, w: 0.8, h: 0.7 + noise(i + 2) * 0.9, d: 0.8, color: QUIET, glow: 0.12 })), proof = s.label('Merged on Tuesday', { on: row[PROOF], cls: 'is-lit' }).show(false);
    const light = s.box({ z: -1.4, w: 0.06, h: 2, d: 1.5, color: '#ffe3e8', glow: 1.3, fade: 0, pick: false });
    let was = null;
    return {
      frame(time) {
        const t = s.calm ? 6 : time % 9, x = -4.6 + t * 1.75, seen = x > (PROOF - 3.5) * 1.02;
        light.set({ x, fade: seen || Math.abs(x) > 4.4 ? 0 : 0.9 });
        row.forEach((b, i) => { if (i !== PROOF || !seen) b.set({ glow: 0.12 + Math.max(0, 1 - Math.abs(x - (i - 3.5) * 1.02) / 0.8) * (seen ? 0 : 0.8) }); });
        if (seen === was) return;
        was = seen;
        row[PROOF].to({ color: seen ? DONE : QUIET, glow: seen ? 1.1 : 0.12 }, { speed: 7 });
        ask.to({ color: seen ? DONE : LOST, glow: 0.85, h: seen ? 0.7 : 1.1 }, { delay: seen ? 0.35 : 0, speed: 5 });
        proof.show(seen);
        word.text(seen ? 'Done, with the proof' : 'Lost?');
      },
    };
  },
};

export const three = {
  size: [9.4, 3, 5.4],
  camera: { yaw: 0.42, pitch: 0.42, zoom: 1.04, y: -0.02 },
  start(s) {
    const steps = ['Now', 'This month', 'This year', 'Ten years', 'A hundred years'].map((name, i) => { const at = { x: (i - 2) * 1.95, z: 0.9 - i * 0.45 }, b = s.box({ ...at, w: 1.6, h: 0.2 + i * 0.26, d: 1.6, color: [LOST, MOVING, YOU, FRESH, QUIET][i], glow: 0.3 }); return { ...at, h: 0.2 + i * 0.26, tag: s.label(name, { x: at.x, y: -0.1, z: at.z + 1.5, cls: 'is-dim' }), b }; });
    void steps;
    const spot = (far) => { const i = Math.min(3, Math.floor(far)), k = far - i, a = steps[i], b = steps[i + 1]; return { x: a.x + (b.x - a.x) * k, z: a.z + (b.z - a.z) * k, y: a.h + (b.h - a.h) * k + 0.06 }; };
    const guesses = [['9 years', 3], ['5 years', 2.62], ['2 years', 2.2]], size = { w: 0.72, h: 0.72, d: 0.72 }, old = guesses.slice(0, 2).map(([, far]) => s.box({ ...spot(far), ...size, color: LOST, ghost: 1, fade: 0, pick: false })), goal = s.box({ ...spot(3), ...size, color: LOST, glow: 1.1 }), tag = s.label('9 years', { on: goal, cls: 'is-lit' });
    let was = -1;
    return {
      frame(time) {
        const n = s.calm ? 2 : Math.min(2, Math.floor((time % 9) / 2.6));
        if (n === was) return;
        was = n;
        goal.to(spot(guesses[n][1]), { speed: 3.4 });
        old.forEach((b, i) => b.to({ fade: i < n ? 1 : 0 }, { delay: 0.3, speed: 4 }));
        tag.text(guesses[n][0]);
      },
    };
  },
};

// Six made-up pieces of work. What each is called, and why, is asked of the tool itself: src/state.mjs, the same file the tool runs.
const NOW = Date.parse('2026-12-24T12:00:00Z'), ago = (days) => new Date(NOW - days * 864e5).toISOString();
const place = (state, days, facts = {}) => ({ state, moved_at: ago(days), facts });
const WORK = [
  ['Asked on Monday, chat over', { distance: 'now' }, [place('left', 3)]],
  ['Asked an hour ago', { distance: 'now' }, [place('left', 0.04)]],
  ['An issue, moved yesterday', { distance: 'month' }, [place('left', 9), place('open', 1)]],
  ['An issue nobody touched', { distance: 'month' }, [place('open', 24)]],
  ['It needs your sign-in', { distance: 'now', yours: 'Sign in', checked_at: ago(0) }, [place('left', 2)]],
  ['A ten-year plan, resting', { distance: 'ten' }, [place('open', 80)]],
];
const NAMES = { lost: ['Lost', LOST], new: ['Just asked', FRESH], moving: ['Moving', MOVING], quiet: ['Gone quiet', QUIET], you: ['Waits on you', YOU], done: ['Done', DONE] };

export const play = {
  size: [12.4, 3.4, 5.2],
  camera: (aspect, wide) => (aspect < 1.2 ? { yaw: 0.5, pitch: 0.5, zoom: 1.16, y: 0.06, size: [8.4, 3.4, 8] } : { yaw: 0.28, pitch: 0.36, zoom: wide < 1000 ? 1.12 : 1.22, y: 0.05 }),
  start(s) {
    const say = s.say(), narrow = document.documentElement.clientWidth < 700;
    const spots = WORK.map(([name, work, places], i) => {
      const at = narrow ? { x: ((i % 2) - 0.5) * 4, z: (Math.floor(i / 2) - 1) * 2.9 } : { x: (i - 2.5) * 2.1, z: Math.abs(i - 2.5) * 0.35 - 0.6 }, got = standing({ made_at: ago(90), asked_at: ago(90), ...work }, places, { now: NOW }), [word, color] = NAMES[got.state];
      s.box({ ...at, w: 1.6, h: 0.16, d: 1.6, color: QUIET, glow: 0.05, about: i });
      return { word, why: got.why, color, b: s.box({ ...at, y: 0.24, w: 1.1, h: 0.8, d: 1.1, color: QUIET, glow: 0.2, about: i }), tag: s.label(name, { x: at.x, y: 2.3, z: at.z, cls: 'is-dim' }).show(false) };
    });
    const pick = (i, loud = true) => {
      spots.forEach((one, k) => {
        const on = k === i;
        one.b.to(on ? { color: one.color, h: 1.7, glow: one.color === QUIET ? 0.3 : one.color === FRESH ? 0.6 : 0.8 } : { color: QUIET, h: 0.8, glow: 0.2 }, { speed: 6 });
        one.tag.el.className = on ? 'is-lit' : 'is-dim';
        one.tag.show(on);
        keys[k].setAttribute('aria-pressed', on);
      });
      say(spots[i].word, `${spots[i].why}.`, loud);
    };
    const keys = WORK.map(([name], i) => s.button(name, () => pick(i)));
    pick(0, false);
    return { tap(b) { pick(b.about); } };
  },
};
