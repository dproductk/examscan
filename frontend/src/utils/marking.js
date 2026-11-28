/**
 * Pure helpers for the click-to-increment marking method.
 *
 * Kept free of React/DOM so they can be unit-tested with node:test.
 * All values are clamped to [0, maxMarks] and rounded to 2 decimals so
 * repeated half-mark steps never accumulate floating-point noise.
 */

function toFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

function round2(value) {
  return Math.round(value * 100) / 100
}

/**
 * Value after adding `step`, clamped to [0, maxMarks].
 *
 * - null / undefined / invalid current value is treated as 0.
 * - maxMarks <= 0 always returns 0 (nothing can be awarded).
 * - An invalid or non-positive step leaves the value unchanged (clamped).
 *
 * @param {number|null|undefined} currentValue
 * @param {number} maxMarks
 * @param {number} step
 * @returns {number}
 */
export function nextMarkValue(currentValue, maxMarks, step = 1) {
  const max = toFiniteNumber(maxMarks)
  if (max === null || max <= 0) return 0

  const current = Math.min(Math.max(toFiniteNumber(currentValue) ?? 0, 0), max)
  const inc = toFiniteNumber(step)

  if (inc === null || inc <= 0) return current
  if (current >= max) return max

  return round2(Math.min(max, current + inc))
}

/**
 * Value after a click on the paper in Increment mode.
 *
 * The first placement always starts at 0 (so an attempted answer can be
 * marked zero). Every later click adds `step`, capped at maxMarks.
 *
 * @param {number|null|undefined} currentValue
 * @param {number} maxMarks
 * @param {number} step
 * @returns {number}
 */
export function clickMarkValue(currentValue, maxMarks, step = 0.5) {
  const hasCurrent =
    currentValue !== null &&
    currentValue !== undefined &&
    currentValue !== '' &&
    Number.isFinite(Number(currentValue))

  return hasCurrent ? nextMarkValue(currentValue, maxMarks, step) : 0
}

/**
 * Value after subtracting `step`, clamped to [0, maxMarks].
 *
 * @param {number|null|undefined} currentValue
 * @param {number} step
 * @returns {number}
 */
export function previousMarkValue(currentValue, step = 1) {
  const current = Math.max(toFiniteNumber(currentValue) ?? 0, 0)
  const dec = toFiniteNumber(step)

  if (dec === null || dec <= 0) return current
  return round2(Math.max(0, current - dec))
}
