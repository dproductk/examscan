/**
 * One-time "minimum reached" notification state machine.
 *
 * The object is mutated in place so it can live in a React ref. Each paper
 * gets a fresh object, which is what makes the notice once-per-paper.
 */
export function createMinimumNotice(paperId) {
  return {
    paperId,
    armed: false,
    notified: false,
    wasMet: false,
  }
}

/**
 * Feed the current minimum-met boolean into the state machine.
 *
 * Returns true exactly once, on the first false -> true transition. A paper
 * that is already complete when first observed is treated as already notified,
 * so opening a saved paper never fires the notice.
 */
export function advanceMinimumNotice(notice, met) {
  if (!notice || notice.notified) return false

  const isMet = !!met

  if (!notice.armed) {
    notice.armed = true
    notice.wasMet = isMet
    if (isMet) notice.notified = true
    return false
  }

  const shouldNotify = isMet && !notice.wasMet && !notice.notified
  if (shouldNotify) notice.notified = true
  notice.wasMet = isMet
  return shouldNotify
}
