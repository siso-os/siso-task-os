import test from 'node:test'
import assert from 'node:assert/strict'
import { standing } from '../src/state.mjs'

const now = Date.parse('2026-12-24T12:00:00Z'), ago = (days) => new Date(now - days * 864e5).toISOString(), work = (more = {}) => ({ distance: 'month', made_at: ago(90), asked_at: ago(90), ...more }), at = (state, days = 1, facts = {}) => ({ state, moved_at: ago(days), facts })
const is = (given, places, options) => standing(given, places, { now, ...options }).state

test('asked in a chat that ended, and nothing carries it: lost after a day, not within the hour', () => { assert.equal(is(work(), [at('left', 0.1)]), 'new'); assert.equal(is(work(), [at('left', 1.1)]), 'lost') })
test('an open issue carries it, so it is not lost, and goes quiet when nobody touches it', () => { assert.equal(is(work(), [at('left', 40), at('open', 1)]), 'moving'); assert.equal(is(work(), [at('left', 40), at('open', 30)]), 'quiet') })
test('an owner carries it', () => { assert.equal(is(work({ said_who: 'Proof' }), [at('left', 2)]), 'moving'); assert.equal(is(work({ said_who: 'Proof' }), [at('left', 20)]), 'quiet') })
test('a far goal may lie still far longer than a job for today', () => { assert.equal(is(work({ distance: 'hundred' }), [at('open', 200)]), 'moving'); assert.equal(is(work({ distance: 'now' }), [at('open', 5)]), 'quiet') })
test('a running chat is moving, however old the rest is', () => assert.equal(is(work(), [at('left', 80), at('running', 0)]), 'moving'))
test('a question in a chat waits for the person, above all else', () => assert.equal(is(work(), [at('running', 0), at('needs-you', 0)]), 'you'))
test('what cannot go on without the person says so, but a dream for ten years does not nag', () => { assert.equal(is(work({ needs_person: true }), [at('left', 1)]), 'you'); assert.equal(is(work({ needs_person: true, distance: 'ten' }), [at('left', 1)]), 'lost') })
test('once it has been checked, only what the check says waits on the person', () => { assert.equal(is(work({ needs_person: true, checked_at: ago(0) }), [at('left', 2)]), 'lost'); assert.equal(is(work({ yours: 'Sign in', checked_at: ago(0) }), [at('left', 2)]), 'you') })
test('done needs every place closed, or proof, or a person', () => { assert.equal(is(work(), [at('closed'), at('open')]), 'moving'); assert.equal(is(work(), [at('closed'), at('merged')]), 'done'); assert.equal(is(work({ ended_at: ago(1), proof: 'x' }), [at('left')]), 'done'); assert.equal(is(work({ said_state: 'done' }), [at('open')]), 'done') })
test('a step on the plan that nobody started is next, not lost', () => assert.equal(is(work(), [at('open', 60, { started: false })]), 'next'))
test('something with no place and no date never throws', () => assert.equal(is({ distance: 'month', made_at: ago(1) }, []), 'lost'))
