/**
 * Client-side scoring and label formatting utility.
 * Mirrors the authoritative backend logic in backend/utils/scoring.py.
 */

export function getPartStableId(qIdx, sqIdx, pIdx, part) {
  if (part?.part_id) return String(part.part_id)
  if (part?.id) return String(part.id)
  return `part_q${qIdx}_sq${sqIdx}_p${pIdx}`
}

export function formatBadgeLabel(qName = '', sqName = '', pName = '') {
  const qStr = String(qName || '').trim()
  let sqStr = String(sqName || '').trim()
  const pStr = String(pName || '').trim()

  const wrap = (str) => {
    if (!str) return ''
    if (str.startsWith('(') && str.endsWith(')')) return str
    return `(${str})`
  }

  // If sqName already starts with qName (e.g. Q1 and Q1A), strip prefix for clean nesting
  if (sqStr && qStr && sqStr.toLowerCase().startsWith(qStr.toLowerCase()) && sqStr.length > qStr.length) {
    sqStr = sqStr.slice(qStr.length).trim()
  }

  if (!sqStr && !pStr) return qStr
  if (!pStr) return `${qStr}${wrap(sqStr)}`
  return `${qStr}${wrap(sqStr)}${wrap(pStr)}`
}

/**
 * Computes live totals and identifies extra answers based on best-N choice rules.
 *
 * @param {Array} schemeSections - Array of sections from scheme
 * @param {Object} placements - Map of { [stableId]: { value, page, ... } | null }
 * @returns {Object} { totalMarks, rawTotal, countedPartIds, excludedPartIds }
 */
export function computeEvaluationScore(schemeSections = [], placements = {}) {
  if (!schemeSections || schemeSections.length === 0) {
    return {
      totalMarks: 0,
      total_marks: 0,
      rawTotal: 0,
      raw_total: 0,
      countedPartIds: new Set(),
      counted_part_ids: new Set(),
      excludedPartIds: new Set(),
      excluded_part_ids: new Set(),
    }
  }

  const countedPartIds = new Set()
  const excludedPartIds = new Set()
  let rawTotal = 0

  schemeSections.forEach((q, qIdx) => {
    const qRule = q.rule || 'all'
    const qRuleCount = typeof q.rule_count === 'number' ? q.rule_count : parseInt(q.rule_count, 10) || null

    const sqCandidates = []

    ;(q.sub_questions || []).forEach((sq, sqIdx) => {
      const sqRule = sq.rule || 'all'
      const sqRuleCount = typeof sq.rule_count === 'number' ? sq.rule_count : parseInt(sq.rule_count, 10) || null

      const attemptedParts = []

      ;(sq.parts || []).forEach((p, pIdx) => {
        const stableId = getPartStableId(qIdx, sqIdx, pIdx, p)
        const placement = placements ? placements[stableId] : undefined

        let val = null
        if (placement !== null && placement !== undefined) {
          if (typeof placement === 'number') {
            val = placement
          } else if (typeof placement.value === 'number') {
            val = placement.value
          }
        } else if (typeof p?.marks_obtained === 'number') {
          val = p.marks_obtained
        }

        if (val !== null && typeof val === 'number') {
          attemptedParts.push({
            partId: stableId,
            marks: val,
            schemeIndex: pIdx,
          })
        }
      })

      const countedSqPartIds = new Set()
      const excludedSqPartIds = new Set()
      let sqSubtotal = 0

      if (sqRule === 'any' && sqRuleCount && sqRuleCount > 0) {
        // Sort attempted parts: highest score first; on tie, earlier schemeIndex wins
        attemptedParts.sort((a, b) => {
          if (b.marks !== a.marks) return b.marks - a.marks
          return a.schemeIndex - b.schemeIndex
        })

        const counted = attemptedParts.slice(0, sqRuleCount)
        const excluded = attemptedParts.slice(sqRuleCount)

        sqSubtotal = counted.reduce((sum, item) => sum + item.marks, 0)
        counted.forEach((item) => countedSqPartIds.add(item.partId))
        excluded.forEach((item) => excludedSqPartIds.add(item.partId))
      } else {
        sqSubtotal = attemptedParts.reduce((sum, item) => sum + item.marks, 0)
        attemptedParts.forEach((item) => countedSqPartIds.add(item.partId))
      }

      sqCandidates.push({
        sqIdx,
        subtotal: sqSubtotal,
        countedPartIds: countedSqPartIds,
        excludedPartIds: excludedSqPartIds,
        attemptedPartIds: new Set(attemptedParts.map((item) => item.partId)),
      })
    })

    // Question / section level choice rule
    if (qRule === 'any' && qRuleCount && qRuleCount > 0) {
      sqCandidates.sort((a, b) => {
        if (b.subtotal !== a.subtotal) return b.subtotal - a.subtotal
        return a.sqIdx - b.sqIdx
      })

      const countedSqs = sqCandidates.slice(0, qRuleCount)
      const excludedSqs = sqCandidates.slice(qRuleCount)

      const qSubtotal = countedSqs.reduce((sum, item) => sum + item.subtotal, 0)
      countedSqs.forEach((item) => {
        item.countedPartIds.forEach((id) => countedPartIds.add(id))
        item.excludedPartIds.forEach((id) => excludedPartIds.add(id))
      })

      // Parts in excluded subquestions become extra answers
      excludedSqs.forEach((item) => {
        item.attemptedPartIds.forEach((id) => excludedPartIds.add(id))
      })

      rawTotal += qSubtotal
    } else {
      const qSubtotal = sqCandidates.reduce((sum, item) => sum + item.subtotal, 0)
      sqCandidates.forEach((item) => {
        item.countedPartIds.forEach((id) => countedPartIds.add(id))
        item.excludedPartIds.forEach((id) => excludedPartIds.add(id))
      })
      rawTotal += qSubtotal
    }
  })

  const finalTotal = Math.ceil(rawTotal)

  return {
    totalMarks: finalTotal,
    total_marks: finalTotal,
    rawTotal,
    raw_total: rawTotal,
    countedPartIds,
    counted_part_ids: countedPartIds,
    excludedPartIds,
    excluded_part_ids: excludedPartIds,
  }
}
