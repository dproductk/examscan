import test from 'node:test'
import assert from 'node:assert/strict'
import { createMinimumNotice, advanceMinimumNotice } from '../minimumNotice.js'

test('does not notify until the minimum is first reached', () => {
  const notice = createMinimumNotice('paper-1')

  assert.equal(advanceMinimumNotice(notice, false), false)
  assert.equal(advanceMinimumNotice(notice, false), false)
  assert.equal(advanceMinimumNotice(notice, true), true)
})

test('notifies only once, even after dropping and re-reaching the minimum', () => {
  const notice = createMinimumNotice('paper-1')

  assert.equal(advanceMinimumNotice(notice, false), false)
  assert.equal(advanceMinimumNotice(notice, true), true)
  assert.equal(advanceMinimumNotice(notice, true), false)
  assert.equal(advanceMinimumNotice(notice, false), false)
  assert.equal(advanceMinimumNotice(notice, true), false)
})

test('opening an already-complete paper is treated as already notified', () => {
  const notice = createMinimumNotice('paper-2')

  assert.equal(advanceMinimumNotice(notice, true), false)
  assert.equal(notice.notified, true)

  // Editing a score down and back up must not fire a late notice.
  assert.equal(advanceMinimumNotice(notice, false), false)
  assert.equal(advanceMinimumNotice(notice, true), false)
})

test('a different paper gets its own notice', () => {
  const first = createMinimumNotice('paper-a')
  const second = createMinimumNotice('paper-b')

  assert.equal(advanceMinimumNotice(first, false), false)
  assert.equal(advanceMinimumNotice(second, false), false)

  assert.equal(advanceMinimumNotice(first, true), true)
  assert.equal(advanceMinimumNotice(second, true), true)
})

test('a missing notice is safe', () => {
  assert.equal(advanceMinimumNotice(null, true), false)
  assert.equal(advanceMinimumNotice(undefined, false), false)
})
