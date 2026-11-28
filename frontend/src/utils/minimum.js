/**
 * Minimum-marking check for the assessor marking screen.
 *
 * Scheme hierarchy:
 *   section (q) -> sub_questions (sq) -> parts (p)
 *
 * A part is marked when its placement has a value, including an explicit 0.
 * A missing placement, null/undefined value, or blank string is unmarked.
 *
 * A group is satisfied by:
 *   - rule "any" with rule_count N: at least N distinct satisfied children
 *   - anything else ("all"): every child satisfied
 *
 * A section's children are sub-questions. A sub-question counts only when its
 * own part rule is satisfied, so an unselected sub-question in an
 * "attempt any N" section is allowed to stay blank.
 */
import { getPartStableId } from './scoring.js'

function toFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

function isPartMarked(placement) {
  if (placement === null || placement === undefined) return false
  if (typeof placement === 'number') return Number.isFinite(placement)
  if (typeof placement !== 'object') return false

  const value = placement.value
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'string') {
    if (value.trim() === '') return false
    return Number.isFinite(Number(value))
  }
  return false
}

function isGroupSatisfied(rule, ruleCount, childSatisfied) {
  const normalizedRule = String(rule || 'all').toLowerCase()
  const count = toFiniteNumber(ruleCount)

  if (normalizedRule === 'any' && count !== null && count > 0) {
    return childSatisfied.filter(Boolean).length >= count
  }

  return childSatisfied.length > 0 && childSatisfied.every(Boolean)
}

/**
 * True only when every section and every required sub-question has reached
 * its scheme minimum.
 *
 * @param {Array} schemeSections - scheme.sections
 * @param {Object} placements - { [stablePartId]: { value, ... } }
 * @returns {boolean}
 */
export function isMinimumReached(schemeSections = [], placements = {}) {
  if (!Array.isArray(schemeSections) || schemeSections.length === 0) return false
  const placementMap = placements && typeof placements === 'object' ? placements : {}

  return schemeSections.every((section, qIdx) => {
    const subQuestions = Array.isArray(section?.sub_questions) ? section.sub_questions : []

    const subQuestionSatisfied = subQuestions.map((subQuestion, sqIdx) => {
      const parts = Array.isArray(subQuestion?.parts) ? subQuestion.parts : []

      const partSatisfied = parts.map((part, pIdx) => {
        const stableId = getPartStableId(qIdx, sqIdx, pIdx, part)
        return isPartMarked(placementMap[stableId])
      })

      return isGroupSatisfied(subQuestion?.rule, subQuestion?.rule_count, partSatisfied)
    })

    return isGroupSatisfied(section?.rule, section?.rule_count, subQuestionSatisfied)
  })
}
