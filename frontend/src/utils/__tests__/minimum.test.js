import test from 'node:test'
import assert from 'node:assert/strict'
import { isMinimumReached } from '../minimum.js'

const part = (id) => ({ part_id: id })
const sub = (name, rule, ruleCount, parts) => ({ name, rule, rule_count: ruleCount, parts })
const section = (name, rule, ruleCount, subQuestions) => ({
  name,
  rule,
  rule_count: ruleCount,
  sub_questions: subQuestions,
})
const marked = (value = 0) => ({ value })

test('all rule: every part must be marked', () => {
  const scheme = [
    section('Q1', 'all', null, [
      sub('a', 'all', null, [part('a1'), part('a2')]),
    ]),
  ]

  assert.equal(isMinimumReached(scheme, {}), false)
  assert.equal(isMinimumReached(scheme, { a1: marked() }), false)
  assert.equal(isMinimumReached(scheme, { a1: marked(), a2: marked() }), true)
})

test('explicit zero counts as marked; blank and null do not', () => {
  const scheme = [
    section('Q1', 'all', null, [
      sub('a', 'all', null, [part('a1'), part('a2')]),
    ]),
  ]

  assert.equal(isMinimumReached(scheme, { a1: marked(0), a2: marked(0) }), true)
  assert.equal(isMinimumReached(scheme, { a1: 0, a2: 0 }), true)
  assert.equal(isMinimumReached(scheme, { a1: marked('0'), a2: marked('2') }), true)
  assert.equal(isMinimumReached(scheme, { a1: { value: null }, a2: marked() }), false)
  assert.equal(isMinimumReached(scheme, { a1: {}, a2: marked() }), false)
  assert.equal(isMinimumReached(scheme, { a1: { value: '' }, a2: marked() }), false)
})

test('attempt any N parts: N distinct marked parts are required', () => {
  const scheme = [
    section('Q1', 'all', null, [
      sub('a', 'any', 2, [part('a1'), part('a2'), part('a3')]),
    ]),
  ]

  assert.equal(isMinimumReached(scheme, { a1: marked() }), false)
  assert.equal(isMinimumReached(scheme, { a1: marked(), a2: marked() }), true)
  assert.equal(
    isMinimumReached(scheme, { a1: marked(), a2: marked(), a3: marked() }),
    true
  )
})

test('attempt any N sub-questions: third sub-question may stay blank', () => {
  const scheme = [
    section('Q1', 'any', 2, [
      sub('a', 'all', null, [part('a1')]),
      sub('b', 'all', null, [part('b1')]),
      sub('c', 'all', null, [part('c1')]),
    ]),
  ]

  assert.equal(isMinimumReached(scheme, { a1: marked() }), false)
  assert.equal(isMinimumReached(scheme, { a1: marked(), b1: marked() }), true)
  assert.equal(
    isMinimumReached(scheme, { a1: marked(), b1: marked(), c1: marked() }),
    true
  )
})

test('unselected sub-question may be partially marked in an any section', () => {
  const scheme = [
    section('Q1', 'any', 2, [
      sub('a', 'all', null, [part('a1')]),
      sub('b', 'all', null, [part('b1')]),
      sub('c', 'all', null, [part('c1'), part('c2')]),
    ]),
  ]

  assert.equal(isMinimumReached(scheme, { a1: marked(), b1: marked() }), true)
  assert.equal(
    isMinimumReached(scheme, { a1: marked(), b1: marked(), c1: marked() }),
    true,
    'the optional third sub-question does not need all of its parts'
  )
})

test('all rule at section level requires every sub-question', () => {
  const scheme = [
    section('Q1', 'all', null, [
      sub('a', 'all', null, [part('a1')]),
      sub('b', 'all', null, [part('b1'), part('b2')]),
    ]),
  ]

  assert.equal(isMinimumReached(scheme, { a1: marked(), b1: marked() }), false)
  assert.equal(
    isMinimumReached(scheme, { a1: marked(), b1: marked(), b2: marked() }),
    true
  )
})

test('nested any rule inside an all section must be satisfied', () => {
  const scheme = [
    section('Q1', 'all', null, [
      sub('a', 'any', 2, [part('a1'), part('a2'), part('a3')]),
    ]),
  ]

  assert.equal(isMinimumReached(scheme, { a1: marked() }), false)
  assert.equal(isMinimumReached(scheme, { a1: marked(), a2: marked() }), true)
})

test('every section must reach its minimum', () => {
  const scheme = [
    section('Q1', 'all', null, [sub('a', 'all', null, [part('a1')])]),
    section('Q2', 'all', null, [sub('b', 'all', null, [part('b1')])]),
  ]

  assert.equal(isMinimumReached(scheme, { a1: marked() }), false)
  assert.equal(isMinimumReached(scheme, { a1: marked(), b1: marked() }), true)
})

test('attempt any with a missing/zero count falls back to all', () => {
  const scheme = [
    section('Q1', 'all', null, [
      sub('a', 'any', 0, [part('a1'), part('a2')]),
    ]),
  ]

  assert.equal(isMinimumReached(scheme, { a1: marked() }), false)
  assert.equal(isMinimumReached(scheme, { a1: marked(), a2: marked() }), true)
})

test('empty/invalid schemes never report the minimum reached', () => {
  assert.equal(isMinimumReached([], {}), false)
  assert.equal(isMinimumReached([section('Q1', 'all', null, [])], {}), false)
  assert.equal(
    isMinimumReached(
      [section('Q1', 'all', null, [sub('a', 'all', null, [])])],
      {}
    ),
    false
  )
})
