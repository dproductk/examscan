import test from 'node:test'
import assert from 'node:assert/strict'
import { nextMarkValue, previousMarkValue, clickMarkValue } from '../marking.js'

test('clickMarkValue: first click places 0, later clicks add 0.5', () => {
  assert.equal(clickMarkValue(null, 4, 0.5), 0)
  assert.equal(clickMarkValue(undefined, 4, 0.5), 0)
  assert.equal(clickMarkValue('', 4, 0.5), 0)
  assert.equal(clickMarkValue(NaN, 4, 0.5), 0)
  assert.equal(clickMarkValue(0, 4, 0.5), 0.5)
  assert.equal(clickMarkValue(0.5, 4, 0.5), 1)
  assert.equal(clickMarkValue(3.5, 4, 0.5), 4)
  assert.equal(clickMarkValue(4, 4, 0.5), 4)
  assert.equal(clickMarkValue(null, 0, 0.5), 0)
})

test('nextMarkValue: first click on an unmarked part starts at one step', () => {
  assert.equal(nextMarkValue(null, 4, 1), 1)
  assert.equal(nextMarkValue(undefined, 4, 1), 1)
  assert.equal(nextMarkValue(null, 4, 0.5), 0.5)
})

test('nextMarkValue: adds one and never exceeds max', () => {
  assert.equal(nextMarkValue(1, 4, 1), 2)
  assert.equal(nextMarkValue(3, 4, 1), 4)
  assert.equal(nextMarkValue(4, 4, 1), 4)
  assert.equal(nextMarkValue(3.5, 4, 1), 4)
})

test('nextMarkValue: supports half-mark stepping', () => {
  assert.equal(nextMarkValue(0, 4, 0.5), 0.5)
  assert.equal(nextMarkValue(0.5, 4, 0.5), 1)
  assert.equal(nextMarkValue(1, 4, 0.5), 1.5)
  assert.equal(nextMarkValue(3.5, 4, 0.5), 4)
  assert.equal(nextMarkValue(4, 4, 0.5), 4)
  assert.equal(nextMarkValue(null, 0.5, 0.5), 0.5)
})

test('nextMarkValue: zero-max parts can never be awarded marks', () => {
  assert.equal(nextMarkValue(null, 0, 1), 0)
  assert.equal(nextMarkValue(2, 0, 1), 0)
  assert.equal(nextMarkValue(null, 0.5, 1), 0.5)
})

test('nextMarkValue: clamps bad data instead of overflowing', () => {
  assert.equal(nextMarkValue(-3, 4, 1), 1)
  assert.equal(nextMarkValue(99, 4, 1), 4)
  assert.equal(nextMarkValue('2', '4', 1), 3)
  assert.equal(nextMarkValue(2, 4, 0), 2)
  assert.equal(nextMarkValue(2, 4, -1), 2)
  assert.equal(nextMarkValue(NaN, 4, 1), 1)
})

test('previousMarkValue: subtracts one and never goes below zero', () => {
  assert.equal(previousMarkValue(2, 1), 1)
  assert.equal(previousMarkValue(1, 1), 0)
  assert.equal(previousMarkValue(0, 1), 0)
  assert.equal(previousMarkValue(0.5, 0.5), 0)
  assert.equal(previousMarkValue(null, 1), 0)
})

test('previousMarkValue: supports half-mark stepping and guards bad input', () => {
  assert.equal(previousMarkValue(1.5, 0.5), 1)
  assert.equal(previousMarkValue(1, 0.5), 0.5)
  assert.equal(previousMarkValue(2, 0), 2)
  assert.equal(previousMarkValue('2', 1), 1)
})
