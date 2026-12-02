import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { useParams, useNavigate, useLocation } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'
import { getSheetPdfUrl, flagSheet } from '../../api/answerSheets'
import {
  getEvaluation, submitEvaluation, saveDraft, verifyHighScore,
  correctCriticalMarks, getPdfStatus, getQCPaperDetail, submitQCCorrection,
} from '../../api/evaluations'
import { getCriticalAssessmentStatus } from '../../api/moderation'
import { getMarkingSchemes } from '../../api/markingSchemes'
import { API_BASE_URL } from '../../api/config'
import { formatBadgeLabel, getPartStableId, computeEvaluationScore } from '../../utils/scoring'
import { nextMarkValue, previousMarkValue, clickMarkValue } from '../../utils/marking'
import { isMinimumReached } from '../../utils/minimum'
import { createMinimumNotice, advanceMinimumNotice } from '../../utils/minimumNotice'
import PDFViewer from '../../components/PDFViewer'
import QuestionMarkRow from '../../components/QuestionMarkRow'
import LoadingSpinner from '../../components/LoadingSpinner'

const FLAG_REASONS = [
  { value: 'Blurry',        label: 'Blurry' },
  { value: 'Malpractice',   label: 'Malpractice' },
  { value: 'Missing Pages', label: 'Missing Pages' },
  { value: 'Other',         label: 'Other' },
]

const MINIMUM_REACHED_MESSAGE =
  'Minimum reached for all sections. You can continue marking any extra answers.'
const MINIMUM_NOTICE_MS = 6000

function populatePlacementsFromSaved(evalDataOrPositions, schemeObj) {
  if (!schemeObj?.sections) return {}

  const markPositions = Array.isArray(evalDataOrPositions)
    ? evalDataOrPositions
    : (evalDataOrPositions?.mark_positions || [])
  const sectionResults = Array.isArray(evalDataOrPositions)
    ? []
    : (evalDataOrPositions?.section_results || [])

  const tempQuestions = []
  schemeObj.sections.forEach((q, qIdx) => {
    q.sub_questions?.forEach((sq, sqIdx) => {
      sq.parts?.forEach((p, pIdx) => {
        const stableId = getPartStableId(qIdx, sqIdx, pIdx, p)
        const badgeLabel = formatBadgeLabel(q.name, sq.name, p.name)
        tempQuestions.push({
          qIdx,
          sqIdx,
          pIdx,
          stableId,
          legacyKey: `${q.name}_${sq.name}_${p.name}`,
          badgeLabel,
          label: `${q.name} · ${sq.name} · ${p.name}`,
          qName: q.name,
          sqName: sq.name,
          pName: p.name,
        })
      })
    })
  })

  // 1. Read authoritative marks from section_results (saved marks in DB)
  const marksMap = {}
  sectionResults.forEach((q, qIdx) => {
    q.sub_questions?.forEach((sq, sqIdx) => {
      sq.parts?.forEach((p, pIdx) => {
        const val = p.marks_obtained
        if (val !== null && val !== undefined) {
          const stableId = p.part_id || getPartStableId(qIdx, sqIdx, pIdx, p)
          marksMap[stableId] = val
          marksMap[`${q.name}_${sq.name}_${p.name}`] = val
          const match = tempQuestions.find(t => t.qName === q.name && t.sqName === sq.name && t.pName === p.name)
          if (match) marksMap[match.stableId] = val
        }
      })
    })
  })

  // 2. Read badge geometry from mark_positions
  const badgeMap = {}
  markPositions.forEach((pos) => {
    let matchedId = null
    // 1. Direct match on part_id or question_id with stableId
    if (pos.part_id && tempQuestions.some(t => t.stableId === pos.part_id)) {
      matchedId = pos.part_id
    } else if (tempQuestions.some(t => t.stableId === pos.question_id)) {
      matchedId = pos.question_id
    } else {
      // 2. Strict single match for legacy identifiers
      const matches = tempQuestions.filter(t => t.legacyKey === pos.question_id || t.badgeLabel === pos.question_id || t.label === pos.question_id)
      if (matches.length === 1) {
        matchedId = matches[0].stableId
      } else {
        matchedId = null // Ambiguous: do not guess!
      }
    }

    if (matchedId) {
      badgeMap[matchedId] = pos
    }
  })

  // 3. Populate placements for all parts that have either a mark or a badge
  const populated = {}
  tempQuestions.forEach((t) => {
    const markVal = marksMap[t.stableId] ?? marksMap[t.legacyKey]
    const badge = badgeMap[t.stableId]

    if (markVal !== undefined || badge !== undefined) {
      const finalVal = markVal !== undefined ? markVal : badge?.value
      if (finalVal !== null && finalVal !== undefined) {
        populated[t.stableId] = {
          value:    finalVal,
          page:     badge?.page ?? 1,
          xPercent: badge ? badge.x_percent : null,
          yPercent: badge ? badge.y_percent : null,
          label:    badge?.label || t.badgeLabel,
          isExtra:  Boolean(badge?.is_extra),
        }
      }
    }
  })

  return populated
}

function EvaluationScreen() {
  const { id } = useParams()
  const { user, accessToken, logout } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()

  const { pendingQueue = [], role: evalRole = 'assessor', assessmentType } = location.state || {}

  const [scheme,         setScheme]         = useState(null)
  const [existingResult, setExistingResult] = useState(null)
  const [loading,        setLoading]        = useState(true)
  const [submitting,     setSubmitting]     = useState(false)
  const [message,        setMessage]        = useState({ type: '', text: '' })
  const [isSubmitted, setIsSubmitted] = useState(!!location.state?.isCompleted)
  const [markedPdfUrl, setMarkedPdfUrl] = useState(null)

  // Flag state
  const [showFlagMenu, setShowFlagMenu] = useState(false)
  const [flagReason,   setFlagReason]   = useState('')
  const [flagging,     setFlagging]     = useState(false)

  // ── Click-to-mark state ───────────────────────────────────────────────────
  const [activeQuestionId, setActiveQuestionId] = useState(null)
  const [placements, setPlacements] = useState({})
  // { [stableId]: { value, page, xPercent, yPercent, label, isExtra } | null }
  const [blankPages, setBlankPages] = useState([])
  const [showNoQHint, setShowNoQHint] = useState(false)
  const [lastSaved, setLastSaved] = useState(null)
  const [loadedPaperId, setLoadedPaperId] = useState(null)
  const [markingMethod, setMarkingMethod] = useState('increment') // 'increment' | 'quickmark'
  const [quickMarkState, setQuickMarkState] = useState(null)

  // Critical assessment state
  const [assessorSectionResults, setAssessorSectionResults] = useState(null)
  const [assessorMarksMap, setAssessorMarksMap] = useState({})  // { questionKey: marksValue }
  const [assessorTotal, setAssessorTotal] = useState(null)
  const [changedQuestions, setChangedQuestions] = useState({})
  const [correctionInfo, setCorrectionInfo] = useState(null) // { changed_questions } from verification
  const [qcFlags, setQcFlags] = useState([])

  // Track visible PDF page
  const visiblePageRef = useRef(1)
  const handleVisiblePageChange = useCallback((page) => {
    visiblePageRef.current = page
  }, [])

  // PDF generation poll — cleared on unmount / re-evaluate
  const pdfPollRef = useRef(null)
  const stopPdfPoll = useCallback(() => {
    if (pdfPollRef.current) {
      clearInterval(pdfPollRef.current)
      pdfPollRef.current = null
    }
  }, [])

  // Clear poll on unmount
  useEffect(() => stopPdfPoll, [stopPdfPoll])

  // One-time "minimum reached" notice, scoped to the current paper.
  const minimumNoticeRef = useRef(createMinimumNotice(null))
  const minimumNoticeTimer = useRef(null)
  const loadGenerationRef = useRef(0)

  // Flatten all question parts from the marking scheme with collision-proof stable IDs
  const allQuestions = useMemo(() => {
    if (!scheme?.sections) return []
    const qs = []
    scheme.sections.forEach((q, qIdx) => {
      q.sub_questions?.forEach((sq, sqIdx) => {
        sq.parts?.forEach((p, pIdx) => {
          const stableId = getPartStableId(qIdx, sqIdx, pIdx, p)
          const badgeLabel = formatBadgeLabel(q.name, sq.name, p.name)
          qs.push({
            key: stableId,
            stableId,
            legacyKey: `${q.name}_${sq.name}_${p.name}`,
            label: `${q.name} · ${sq.name} · ${p.name}`,
            badgeLabel,
            shortLabel: badgeLabel,
            maxMarks: p.max_marks,
            sectionName: q.name,
            sqName: sq.name,
            partName: p.name,
            qRule: q.rule,
            qRuleCount: q.rule_count,
            sqRule: sq.rule,
            sqRuleCount: sq.rule_count,
            qIdx,
            sqIdx,
            pIdx,
          })
        })
      })
    })
    return qs
  }, [scheme])

  // Live scoring using authoritative client-side logic mirroring backend
  const scoringResult = useMemo(() => {
    return computeEvaluationScore(scheme?.sections || [], placements)
  }, [scheme, placements])

  const totalQuestions = allQuestions.length
  const markedCount = Object.values(placements).filter(p => p !== null && p !== undefined && p.value !== null && p.value !== undefined).length
  const unattemptedCount = totalQuestions - markedCount
  const totalMarks = scoringResult.totalMarks
  const excludedPartIds = scoringResult.excludedPartIds

  // Group questions by section for rendering
  const sectionGroups = useMemo(() => {
    if (!scheme?.sections) return []
    return scheme.sections.map(q => ({
      name: q.name,
      rule: q.rule,
      ruleCount: q.rule_count,
      questions: allQuestions.filter(aq => aq.sectionName === q.name),
    }))
  }, [scheme, allQuestions])

  // ── Load data ─────────────────────────────────────────────────────────────
  useEffect(() => {
    // Reset state immediately on ID change so old data doesn't bleed into the next paper
    setExistingResult(null)
    setMarkedPdfUrl(null)
    setPlacements({})
    setBlankPages([])
    setActiveQuestionId(null)
    setIsSubmitted(!!location.state?.isCompleted)
    setMessage({ type: '', text: '' })
    setLoading(true)
    setLoadedPaperId(null)

    const loadGeneration = ++loadGenerationRef.current

    // Each paper gets its own one-time minimum notice.
    minimumNoticeRef.current = createMinimumNotice(id)
    if (minimumNoticeTimer.current) {
      clearTimeout(minimumNoticeTimer.current)
      minimumNoticeTimer.current = null
    }

    const fetchData = async () => {
      try {
        let subjectCode = location.state?.subjectCode

        if (!subjectCode) {
          const { getAnswerSheets } = await import('../../api/answerSheets')
          const sheetsRes = await getAnswerSheets()
          const allSheets = sheetsRes.data.results || sheetsRes.data || []
          const currentSheet = allSheets.find((s) => s.id === parseInt(id))
          if (currentSheet) subjectCode = currentSheet.subject_code
        }

        let activeScheme = null
        if (subjectCode) {
          const schemesRes = await getMarkingSchemes({ subject_code: subjectCode })
          const schemes = schemesRes.data.results || schemesRes.data || []
          if (schemes.length > 0) {
            activeScheme = schemes[0]
            setScheme(activeScheme)
          } else {
            setMessage({ type: 'error', text: `No marking scheme found for subject ${subjectCode}.` })
          }
        } else {
          setMessage({ type: 'error', text: `Could not identify subject for sheet #${id}. Return to Dashboard and try again.` })
        }

        // Try to fetch existing evaluation (may have draft badge positions)
        let existingEval = null
        try {
          const evalRes = await getEvaluation(id, evalRole)
          existingEval  = evalRes.data
          setExistingResult(existingEval)

          // Lock the form if the evaluation is final or a marked PDF already exists
          if (existingEval.is_final || existingEval.marked_pdf_path) {
            setIsSubmitted(true)
          }

          // If a marked PDF exists, build its URL so we show it instead of original
          if (existingEval.marked_pdf_path) {
            setMarkedPdfUrl(`${API_BASE_URL}/api/evaluations/${existingEval.id}/marked-pdf/`)
          }

          // ── Pre-populate placements & blank pages from saved evaluation ──
          if (activeScheme) {
            const populated = populatePlacementsFromSaved(existingEval, activeScheme)
            setPlacements(populated)
          }
          setBlankPages(Array.isArray(existingEval.blank_pages) ? existingEval.blank_pages : [])
        } catch {
          // No existing evaluation — fine
        }

        // High-score verify mode: load assessor's data
        if (assessmentType === 'high_score' && evalRole === 'moderator') {
          try {
            const assessorRes = await getEvaluation(id, 'assessor')
            const assessorData = assessorRes.data
            setAssessorSectionResults(assessorData.section_results)
            setAssessorTotal(assessorData.total_marks)

            // Build flat map of assessor marks keyed by stableId, legacyKey, and label
            const marksMap = {}
            if (assessorData.section_results && activeScheme?.sections) {
              activeScheme.sections.forEach((q, qIdx) => {
                q.sub_questions?.forEach((sq, sqIdx) => {
                  sq.parts?.forEach((p, pIdx) => {
                    const stableId = getPartStableId(qIdx, sqIdx, pIdx, p)
                    const legacyKey = `${q.name}_${sq.name}_${p.name}`
                    const dotKey = `${q.name} · ${sq.name} · ${p.name}`

                    // Look up in assessor's section_results
                    let val = undefined
                    const aQ = assessorData.section_results.find(x => x.name === q.name)
                    const aSq = aQ?.sub_questions?.find(x => x.name === sq.name)
                    const aP = aSq?.parts?.find(x => x.name === p.name || (p.part_id && x.part_id === p.part_id))
                    if (aP && aP.marks_obtained !== undefined && aP.marks_obtained !== null) {
                      val = aP.marks_obtained
                    }

                    if (val !== undefined) {
                      marksMap[stableId] = val
                      marksMap[legacyKey] = val
                      marksMap[dotKey] = val
                    }
                  })
                })
              })
            }
            setAssessorMarksMap(marksMap)

            // Load assessor's annotated PDF
            if (assessorData.marked_pdf_path) {
              setMarkedPdfUrl(`${API_BASE_URL}/api/evaluations/${assessorData.id}/marked-pdf/`)
            }
            // Pre-populate or merge assessor badge positions into placements
            if (activeScheme) {
              const assessorPlacements = populatePlacementsFromSaved(assessorData, activeScheme)
              if (!existingEval) {
                // No moderator eval yet — use assessor's marks and positions
                setPlacements(assessorPlacements)
                setBlankPages(Array.isArray(assessorData.blank_pages) ? assessorData.blank_pages : [])
              } else {
                // Moderator eval exists — keep moderator's marks but fill in
                // any missing badge positions from the assessor's stickers.
                // Preserve moderator's blank_pages if present, otherwise fall back to assessor's.
                if (!existingEval.blank_pages || existingEval.blank_pages.length === 0) {
                  setBlankPages(Array.isArray(assessorData.blank_pages) ? assessorData.blank_pages : [])
                }
                setPlacements(prev => {
                  const merged = { ...prev }
                  for (const [key, aPlace] of Object.entries(assessorPlacements)) {
                    if (merged[key] && (merged[key].xPercent === null || merged[key].xPercent === undefined)) {
                      // Moderator has the mark value but no position — use assessor's position
                      merged[key] = {
                        ...merged[key],
                        page:     aPlace.page ?? merged[key].page,
                        xPercent: aPlace.xPercent,
                        yPercent: aPlace.yPercent,
                      }
                    } else if (!merged[key] && aPlace) {
                      // Moderator didn't have this part at all — bring it in from assessor
                      merged[key] = aPlace
                    }
                  }
                  return merged
                })
              }
            }
          } catch { /* no assessor eval */ }
        }

        // QC Correction mode: load QC paper detail & active flags
        if (assessmentType === 'qc') {
          const qcRes = await getQCPaperDetail(id)
          const qcData = qcRes.data
          const qcEval = qcData.evaluation
          const flagsList = qcData.flags || []
          setExistingResult(qcEval)
          setQcFlags(flagsList)
          if (activeScheme) {
            setPlacements(populatePlacementsFromSaved(qcEval, activeScheme))
          }
          setBlankPages(Array.isArray(qcEval.blank_pages) ? qcEval.blank_pages : [])
          const hasActiveFlags = flagsList.some(f => f.status === 'flagged')
          setIsSubmitted(!hasActiveFlags)
          if (qcEval.marked_pdf_path) {
            setMarkedPdfUrl(`${API_BASE_URL}/api/evaluations/${qcEval.id}/marked-pdf/`)
          }
        }

        // Correction mode: load verification info
        if (assessmentType === 'correction' && evalRole === 'assessor') {
          try {
            const sheet = (await import('../../api/answerSheets')).then(m => m.getAnswerSheets())
            // Get critical status to find changed_questions
            const sheetsRes = await (await import('../../api/answerSheets')).getAnswerSheets()
            const allSheets = sheetsRes.data.results || sheetsRes.data || []
            const currentSheet = allSheets.find(s => s.id === parseInt(id))
            if (currentSheet) {
              const critRes = await getCriticalAssessmentStatus(currentSheet.bundle)
              const paper = critRes.data?.papers?.find(p => p.paper_id === parseInt(id))
              if (paper?.verification?.changed_questions) {
                setCorrectionInfo(paper.verification)
              }
            }
          } catch { /* correction info not available */ }
        }
      } catch {
        setMessage({ type: 'error', text: 'Failed to load evaluation data.' })
      } finally {
        if (loadGenerationRef.current === loadGeneration) {
          setLoadedPaperId(id)
        }
        setLoading(false)
      }
    }

    fetchData()
  }, [id, location.state])

  // ── Minimum-reached notice ────────────────────────────────────────────────
  // Show once when the assessor's marking first lifts every scheme group to
  // its required minimum. A saved paper that is already complete is treated as
  // already notified, so loading/autosave/edits/mode switches cannot re-show it.
  useEffect(() => {
    // Wait for this paper's saved placements; avoid arming on the reset render.
    if (loading || loadedPaperId !== id) return
    if (!scheme || isSubmitted || assessmentType || evalRole !== 'assessor') return

    const notice = minimumNoticeRef.current
    if (notice.paperId !== id || notice.notified) return

    const met = isMinimumReached(scheme.sections, placements)

    if (advanceMinimumNotice(notice, met)) {
      setMessage({ type: 'success', text: MINIMUM_REACHED_MESSAGE })

      if (minimumNoticeTimer.current) clearTimeout(minimumNoticeTimer.current)
      minimumNoticeTimer.current = window.setTimeout(() => {
        setMessage(prev => (
          prev.text === MINIMUM_REACHED_MESSAGE ? { type: '', text: '' } : prev
        ))
        minimumNoticeTimer.current = null
      }, MINIMUM_NOTICE_MS)
    }
  }, [loading, loadedPaperId, scheme, placements, isSubmitted, assessmentType, evalRole, id])

  // Clear the auto-hide timer if the screen unmounts.
  useEffect(() => () => {
    if (minimumNoticeTimer.current) {
      clearTimeout(minimumNoticeTimer.current)
      minimumNoticeTimer.current = null
    }
  }, [])

  // ── Click-to-mark handlers ─────────────────────────────────────────────

  // Set first question active once scheme loads
  useEffect(() => {
    if (allQuestions.length > 0 && !activeQuestionId && !isSubmitted) {
      setActiveQuestionId(allQuestions[0].key)
    }
  }, [allQuestions, activeQuestionId, isSubmitted])

  // Row +/- controls: fine adjustment in half-mark steps.
  const handleIncrement = useCallback((qKey) => {
    const q = allQuestions.find(q => q.key === qKey)
    if (!q) return
    setPlacements(prev => {
      const cur = prev[qKey]
      const fallbackPage = blankPages.includes(visiblePageRef.current) ? null : visiblePageRef.current
      const page = cur?.page ?? fallbackPage
      const hasSpot = page !== null && page !== undefined
      return {
        ...prev,
        [qKey]: {
          ...(cur || {}),
          value: nextMarkValue(cur?.value, q.maxMarks, 0.5),
          page,
          xPercent: cur?.xPercent ?? (hasSpot ? 5 : null),
          yPercent: cur?.yPercent ?? (hasSpot ? 10 : null),
          label: q.badgeLabel || cur?.label,
        },
      }
    })
  }, [allQuestions, blankPages])

  const handleDecrement = useCallback((qKey) => {
    setPlacements(prev => {
      const cur = prev[qKey]
      if (!cur) return prev
      const value = previousMarkValue(cur.value, 0.5)
      if (value === cur.value) return prev
      return { ...prev, [qKey]: { ...cur, value } }
    })
  }, [])

  const activeQcFlagIds = useMemo(
    () => new Set((qcFlags || []).filter(f => f.status === 'flagged').map(f => f.question_id)),
    [qcFlags]
  )

  const qcFlagsByQuestion = useMemo(() => {
    const map = {}
    for (const f of qcFlags || []) {
      if (!map[f.question_id] || f.status === 'flagged') {
        map[f.question_id] = f
      }
    }
    return map
  }, [qcFlags])

  // Mirrors the row-level lock in correction & QC modes so sticker clicks cannot
  // bypass a read-only row.
  const isQuestionLockedForCorrection = useCallback((qKey) => {
    if (assessmentType === 'qc') {
      return !activeQcFlagIds.has(qKey)
    }
    if (assessmentType !== 'correction' || !correctionInfo?.changed_questions) return false
    const q = allQuestions.find(x => x.key === qKey)
    if (!q) return true
    const changed = correctionInfo.changed_questions
    return !(
      changed[q.key] ||
      changed[q.label] ||
      changed[q.legacyKey] ||
      changed[`${q.sectionName}.${q.sqName}.${q.partName}`]
    )
  }, [assessmentType, activeQcFlagIds, correctionInfo, allQuestions])

  // Sticker click (and right-click): half-mark steps for the Increment method.
  const handleStickerIncrement = useCallback((qKey) => {
    if (isQuestionLockedForCorrection(qKey)) return
    const q = allQuestions.find(q => q.key === qKey)
    if (!q) return
    setPlacements(prev => {
      const cur = prev[qKey]
      if (!cur) return prev
      const value = nextMarkValue(cur.value, q.maxMarks, 0.5)
      if (value === cur.value) return prev
      return { ...prev, [qKey]: { ...cur, value, label: q.badgeLabel || cur.label } }
    })
  }, [allQuestions, isQuestionLockedForCorrection])

  const handleStickerDecrement = useCallback((qKey) => {
    if (isQuestionLockedForCorrection(qKey)) return
    setPlacements(prev => {
      const cur = prev[qKey]
      if (!cur) return prev
      const value = previousMarkValue(cur.value, 0.5)
      if (value === cur.value) return prev
      return { ...prev, [qKey]: { ...cur, value } }
    })
  }, [isQuestionLockedForCorrection])

  const handleClear = useCallback((qKey) => {
    if (isQuestionLockedForCorrection(qKey)) return
    setPlacements(prev => {
      const next = { ...prev }
      delete next[qKey]
      return next
    })
    setQuickMarkState(null)
  }, [isQuestionLockedForCorrection])

  const handleManualInput = useCallback((qKey, value) => {
    const q = allQuestions.find(q => q.key === qKey)
    setPlacements(prev => {
      const cur = prev[qKey]
      const fallbackPage = blankPages.includes(visiblePageRef.current) ? null : visiblePageRef.current
      const page = cur?.page ?? fallbackPage
      const hasSpot = page !== null && page !== undefined
      return {
        ...prev,
        [qKey]: {
          value,
          page,
          xPercent: cur?.xPercent ?? (hasSpot ? 5 : null),
          yPercent: cur?.yPercent ?? (hasSpot ? 10 : null),
          label: q?.badgeLabel || cur?.label,
        }
      }
    })
  }, [allQuestions, blankPages])

  const handleQuestionClick = useCallback((qKey, source) => {
    if (source === 'tab') {
      const idx = allQuestions.findIndex(q => q.key === qKey)
      const next = allQuestions[idx + 1]
      if (next) setActiveQuestionId(next.key)
    } else {
      setActiveQuestionId(qKey)
    }
  }, [allQuestions])

  // PDF click — open the Quick Mark grid, or add/move a sticker (Increment).
  const handlePdfClick = useCallback((pageNumber, xPct, yPct, mouseEvent) => {
    if (blankPages.includes(pageNumber)) {
      setMessage({ type: 'error', text: `Page ${pageNumber} is marked blank — unmark it before placing marks.` })
      return
    }
    if (!activeQuestionId) {
      setShowNoQHint(true)
      setTimeout(() => setShowNoQHint(false), 1500)
      return
    }
    const qInfo = allQuestions.find(q => q.key === activeQuestionId)
    const existing = placements[activeQuestionId]

    if (markingMethod === 'quickmark') {
      const viewerEl = document.getElementById('pdf-viewer')
      const rect = viewerEl ? viewerEl.getBoundingClientRect() : { left: 0, top: 0 }

      setQuickMarkState({
        questionId: activeQuestionId,
        maxMarks: qInfo ? qInfo.maxMarks : 5,
        currentValue: existing?.value ?? null,
        questionLabel: qInfo?.badgeLabel || activeQuestionId,
        anchor: {
          x: (mouseEvent?.clientX || 150) - rect.left,
          y: (mouseEvent?.clientY || 150) - rect.top,
        },
        onSelect: (val) => {
          setPlacements(prev => ({
            ...prev,
            [activeQuestionId]: {
              ...(prev[activeQuestionId] || { page: pageNumber, xPercent: xPct, yPercent: yPct, label: qInfo?.badgeLabel }),
              value: val,
              page: pageNumber,
              xPercent: xPct,
              yPercent: yPct,
              label: qInfo?.badgeLabel,
            }
          }))
          setQuickMarkState(prev => prev ? { ...prev, currentValue: val } : null)
        },
        onClose: () => setQuickMarkState(null),
      })
      return
    }

    // Increment method: the first click places 0; every further click adds
    // 0.5 (capped at max_marks) and places/moves the sticker. Drag a sticker
    // to reposition it without changing its mark.
    if (!qInfo) return
    if (isQuestionLockedForCorrection(activeQuestionId)) return
    setPlacements(prev => {
      const current = prev[activeQuestionId]
      return {
        ...prev,
        [activeQuestionId]: {
          ...(current || {}),
          value: clickMarkValue(current?.value, qInfo.maxMarks, 0.5),
          page: pageNumber,
          xPercent: xPct,
          yPercent: yPct,
          label: qInfo.badgeLabel || current?.label,
        },
      }
    })
  }, [activeQuestionId, allQuestions, blankPages, markingMethod, placements, isQuestionLockedForCorrection])

  // Sticker click — open the score pad (Quick Mark) or add half a mark
  // (Increment method). Click bubbling is stopped inside PlacedSticker so the
  // page does not also receive this click.
  const handleStickerClick = useCallback((qKey, mouseEvent) => {
    if (isQuestionLockedForCorrection(qKey)) return
    setActiveQuestionId(qKey)
    if (markingMethod === 'quickmark') {
      const qInfo = allQuestions.find(q => q.key === qKey)
      const existing = placements[qKey]
      const viewerEl = document.getElementById('pdf-viewer')
      const rect = viewerEl ? viewerEl.getBoundingClientRect() : { left: 0, top: 0 }

      setQuickMarkState({
        questionId: qKey,
        maxMarks: qInfo ? qInfo.maxMarks : 5,
        currentValue: existing?.value ?? null,
        questionLabel: qInfo?.badgeLabel || qKey,
        anchor: {
          x: (mouseEvent?.clientX || 150) - rect.left,
          y: (mouseEvent?.clientY || 150) - rect.top,
        },
        onSelect: (val) => {
          setPlacements(prev => ({
            ...prev,
            [qKey]: {
              ...prev[qKey],
              value: val,
            }
          }))
          setQuickMarkState(prev => prev ? { ...prev, currentValue: val } : null)
        },
        onClose: () => setQuickMarkState(null),
      })
      return
    }

    // Increment method: clicking a sticker adds 0.5.
    handleStickerIncrement(qKey)
  }, [allQuestions, markingMethod, placements, handleStickerIncrement])

  // Sticker move (drag)
  const handleStickerMove = useCallback((qKey, newX, newY) => {
    if (isQuestionLockedForCorrection(qKey)) return
    setPlacements(prev => ({
      ...prev,
      [qKey]: { ...prev[qKey], xPercent: newX, yPercent: newY }
    }))
  }, [isQuestionLockedForCorrection])

  // Toggle page-level blank tag (does not affect marks/scoring)
  const handleToggleBlankPage = useCallback((pageNum) => {
    if (!blankPages.includes(pageNum)) {
      const hasStickerOnPage = Object.values(placements).some(
        (p) => p && p.page === pageNum && p.xPercent !== null && p.xPercent !== undefined
      )
      if (hasStickerOnPage) {
        setMessage({ type: 'error', text: `Remove mark badges from page ${pageNum} before marking it blank.` })
        return
      }
      setQuickMarkState(null)
    }
    setBlankPages(prev => {
      const next = new Set(prev)
      if (next.has(pageNum)) {
        next.delete(pageNum)
      } else {
        next.add(pageNum)
      }
      return Array.from(next).sort((a, b) => a - b)
    })
  }, [blankPages, placements])

  // Tab key navigation
  useEffect(() => {
    const handleGlobalTab = (e) => {
      if (e.key === 'Tab' && !e.target.matches('input')) {
        e.preventDefault()
        const idx = allQuestions.findIndex(q => q.key === activeQuestionId)
        const next = allQuestions[idx + 1]
        if (next) setActiveQuestionId(next.key)
      }
    }
    window.addEventListener('keydown', handleGlobalTab)
    return () => window.removeEventListener('keydown', handleGlobalTab)
  }, [activeQuestionId, allQuestions])

  /** Convert placements → API payload */
  const buildMarkPositionsPayload = useCallback((pos) => {
    return Object.entries(pos)
      .filter(([, p]) =>
        p !== null && p !== undefined &&
        p.value !== null && p.value !== undefined &&
        p.page !== null && p.page !== undefined &&
        !blankPages.includes(p.page) &&
        p.xPercent !== null && p.xPercent !== undefined &&
        p.yPercent !== null && p.yPercent !== undefined
      )
      .map(([question_id, p]) => {
        const qInfo = allQuestions.find(q => q.key === question_id)
        const isExtra = excludedPartIds.has(question_id)
        return {
          part_id: question_id,
          question_id,
          label: p.label || qInfo?.badgeLabel || question_id,
          value: p.value,
          page: p.page,
          x_percent: p.xPercent,
          y_percent: p.yPercent,
          is_extra: isExtra,
        }
      })
  }, [allQuestions, blankPages, excludedPartIds])

  /** Build section_results from placements for submit/draft */
  const buildSectionResults = useCallback(() => {
    if (!scheme?.sections) return []
    return scheme.sections.map((q, qIdx) => ({
      name: q.name,
      rule: q.rule,
      rule_count: q.rule_count,
      sub_questions: (q.sub_questions || []).map((sq, sqIdx) => ({
        name: sq.name,
        rule: sq.rule,
        rule_count: sq.rule_count,
        parts: (sq.parts || []).map((p, pIdx) => {
          const stableId = getPartStableId(qIdx, sqIdx, pIdx, p)
          const pl = placements[stableId]
          return {
            part_id: stableId,
            name: p.name,
            label: formatBadgeLabel(q.name, sq.name, p.name),
            max_marks: p.max_marks,
            marks_obtained: (pl !== null && pl !== undefined && typeof pl.value === 'number') ? pl.value : null,
          }
        })
      }))
    }))
  }, [scheme, placements])

  // ── Auto-save draft ───────────────────────────────────────────────────────
  const draftSaving = useRef(false)

  const triggerDraftSave = useCallback(async () => {
    if (draftSaving.current) return
    const sr = buildSectionResults()
    if (!sr || sr.length === 0) return
    draftSaving.current = true
    try {
      await saveDraft({
        answer_sheet: parseInt(id),
        section_results: sr,
        mark_positions: buildMarkPositionsPayload(placements),
        blank_pages: blankPages,
        role: evalRole,
      })
      setLastSaved(new Date())
    } catch {
      // Silent fail
    } finally {
      draftSaving.current = false
    }
  }, [id, buildSectionResults, buildMarkPositionsPayload, placements, blankPages, evalRole])

  useEffect(() => {
    const interval = setInterval(() => {
      if (!isSubmitted) triggerDraftSave()
    }, 30000)
    return () => clearInterval(interval)
  }, [triggerDraftSave, isSubmitted])

  // Save on tab/window close
  useEffect(() => {
    const handleUnload = () => {
      const token = sessionStorage.getItem('access_token')
      const base = API_BASE_URL
      const body = JSON.stringify({
        answer_sheet: parseInt(id),
        section_results: buildSectionResults(),
        mark_positions: buildMarkPositionsPayload(placements),
        blank_pages: blankPages,
        role: evalRole,
      })
      navigator.sendBeacon &&
        navigator.sendBeacon(
          `${base}/api/evaluations/draft/`,
          new Blob([body], { type: 'application/json' })
        )
    }
    window.addEventListener('beforeunload', handleUnload)
    return () => window.removeEventListener('beforeunload', handleUnload)
  }, [id, placements, blankPages, evalRole, buildSectionResults, buildMarkPositionsPayload])

  // ── Submit ────────────────────────────────────────────────────────────────
  const handleSubmit = async () => {
    setSubmitting(true)
    setMessage({ type: '', text: '' })
    const sectionResults = buildSectionResults()

    try {
      let res

      if (assessmentType === 'high_score' && evalRole === 'moderator') {
        // High-score verification submit
        res = await verifyHighScore(parseInt(id), {
          section_results: sectionResults,
          mark_positions: buildMarkPositionsPayload(placements),
          blank_pages: blankPages,
        })
        setMessage({ type: 'success', text: `✓ Verification submitted! Total: ${res.data.total_marks}` })
        setTimeout(() => navigate('/teacher/dashboard'), 1500)
        return
      }

      if (assessmentType === 'correction' && evalRole === 'assessor') {
        // Correction submit
        res = await correctCriticalMarks(parseInt(id), {
          section_results: sectionResults,
          mark_positions: buildMarkPositionsPayload(placements),
          blank_pages: blankPages,
        })
        setMessage({ type: 'success', text: `✓ Correction submitted! Total: ${res.data.total_marks}` })
        setTimeout(() => navigate('/teacher/dashboard'), 1500)
        return
      }

      if (assessmentType === 'qc') {
        res = await submitQCCorrection(parseInt(id), {
          section_results: sectionResults,
          mark_positions: buildMarkPositionsPayload(placements),
        })
        const updatedEval = res.data.evaluation
        setExistingResult(updatedEval)
        setQcFlags(res.data.flags || [])
        setIsSubmitted(true)
        setQuickMarkState(null)
        setMessage({ type: 'success', text: `✓ QC Correction submitted! Total: ${updatedEval.total_marks} marks.` })
        if (updatedEval.id && updatedEval.pdf_status === 'pending') {
          stopPdfPoll()
          pdfPollRef.current = setInterval(async () => {
            try {
              const { data } = await getPdfStatus(updatedEval.id)
              if (data.pdf_status === 'completed' && data.marked_pdf_path) {
                setMarkedPdfUrl(`${API_BASE_URL}/api/evaluations/${updatedEval.id}/marked-pdf/`)
                stopPdfPoll()
              } else if (data.pdf_status === 'failed' || data.pdf_status === 'skipped') {
                stopPdfPoll()
              }
            } catch {
              stopPdfPoll()
            }
          }, 3000)
        }
        return
      }

      // Normal evaluation flow
      const payload = {
        answer_sheet:           parseInt(id),
        section_results:        sectionResults,
        pdf_version_at_grading: 1,
        mark_positions:         buildMarkPositionsPayload(placements),
        blank_pages:            blankPages,
        role:                   evalRole,
      }

      res = await submitEvaluation(payload)
      const result = res.data
      
      const answerSheetId = parseInt(id)
      const remainingQueue = pendingQueue.filter(qId => qId !== answerSheetId)

      if (remainingQueue.length > 0) {
        const nextId = remainingQueue[0]
        navigate(`/teacher/evaluate/${nextId}`, {
          state: { ...location.state, pendingQueue: remainingQueue }
        })
      } else if (pendingQueue.includes(answerSheetId)) {
        navigate('/teacher/dashboard', { state: { bundleCompleted: true } })
      } else {
        setExistingResult(result)
        setIsSubmitted(true)
        setMessage({ type: 'success', text: `✓ Evaluation submitted! Total: ${totalMarks} marks.` })
        // Start polling for the annotated PDF (blank page stamps + badges)
        if (result.id && result.pdf_status === 'pending') {
          stopPdfPoll()
          pdfPollRef.current = setInterval(async () => {
            try {
              const { data } = await getPdfStatus(result.id)
              if (data.pdf_status === 'completed' && data.marked_pdf_path) {
                setMarkedPdfUrl(`${API_BASE_URL}/api/evaluations/${result.id}/marked-pdf/`)
                stopPdfPoll()
              } else if (data.pdf_status === 'failed' || data.pdf_status === 'skipped') {
                stopPdfPoll()
              }
            } catch {
              stopPdfPoll()
            }
          }, 3000)
        } else if (result.id && result.marked_pdf_path) {
          setMarkedPdfUrl(`${API_BASE_URL}/api/evaluations/${result.id}/marked-pdf/`)
        }
      }
    } catch (err) {
      const errData = err.response?.data
      if (errData && typeof errData === 'object' && !Array.isArray(errData) && !errData.error) {
        const messages = Object.entries(errData)
          .map(([field, msgs]) => `${field}: ${Array.isArray(msgs) ? msgs.join(', ') : msgs}`)
          .join('; ')
        setMessage({ type: 'error', text: messages })
      } else {
        setMessage({ type: 'error', text: errData?.error || err.message || 'Submission failed.' })
      }
    } finally {
      setSubmitting(false)
    }
  }

  // ── Re-Evaluate ───────────────────────────────────────────────────────────
  // Unlocks the form so the teacher can correct marks and re-submit
  const handleReEvaluate = useCallback(() => {
    setIsSubmitted(false)
    setMarkedPdfUrl(null)   // revert to original PDF while re-evaluating
    setMessage({ type: '', text: '' })
    stopPdfPoll()
  }, [stopPdfPoll])

  // ── Flag ──────────────────────────────────────────────────────────────────
  const handleFlag = async () => {
    if (!flagReason) return
    setFlagging(true)
    try {
      await flagSheet(id, { flag_reason: flagReason })
      setMessage({ type: 'success', text: 'Sheet flagged for review.' })
      setShowFlagMenu(false)
    } catch (err) {
      setMessage({ type: 'error', text: err.response?.data?.error || 'Failed to flag sheet.' })
    } finally {
      setFlagging(false)
    }
  }

  if (loading) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <LoadingSpinner message="Loading evaluation..." />
      </div>
    )
  }

  // High-score moderation must show the assessor's baked/annotated PDF.
  // For a normal saved evaluation, keep the original PDF and render the same
  // frontend stickers in read-only mode so the badge style does not change
  // after saving. Fall back to the annotated PDF only if positions are missing.
  const hasRenderablePlacements = Object.values(placements).some(
    (p) => p
      && p.page !== null && p.page !== undefined
      && p.xPercent !== null && p.xPercent !== undefined
      && p.yPercent !== null && p.yPercent !== undefined
  )
  // Render the original PDF with read-only frontend stickers + blank page overlays
  // so badges keep their exact question numbers and styling after submission.
  // Fall back to the baked annotated PDF only when positions are missing.
  const useAnnotatedPdf = Boolean(markedPdfUrl) && !hasRenderablePlacements && (
    assessmentType === 'high_score' || isSubmitted
  )
  const pdfUrl = useAnnotatedPdf ? markedPdfUrl : getSheetPdfUrl(id)

  return (
    <>
      {/* Top bar */}
      <div style={{
        height:          '64px',
        background:      'var(--bg-secondary)',
        borderBottom:    '1px solid var(--border-color)',
        display:         'flex',
        alignItems:      'center',
        justifyContent:  'space-between',
        padding:         '0 var(--space-xl)',
        position:        'sticky',
        top:             0,
        zIndex:          100,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => navigate('/teacher/dashboard')}
            style={{ padding: 0 }}
          >
            ← Back
          </button>
          <span className="logo" style={{ fontSize: '1.25rem', fontWeight: 800 }}>
            {assessmentType === 'high_score' ? '⚡ High-Score Verification'
              : assessmentType === 'correction' ? '🔧 Critical Correction'
              : assessmentType === 'qc' ? '🔎 QC Correction'
              : evalRole === 'moderator' ? '🔍 Moderation Mode' : 'Evaluation Mode'}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
          <span style={{ fontSize: '0.85rem', fontWeight: 500 }}>{user?.fullName}</span>
          <button
            className="btn btn-danger btn-sm"
            onClick={() => setShowFlagMenu(!showFlagMenu)}
            id="flag-toggle-btn"
          >
            🚩 Flag Issue
          </button>
        </div>
      </div>

      {/* Flag dropdown */}
      {showFlagMenu && (
        <div style={{
          position: 'fixed', top: '64px', right: '1rem', zIndex: 200,
          background: 'var(--bg-card)', border: '1px solid var(--border-color)',
          borderRadius: 'var(--radius-md)', padding: '1rem', width: '260px',
          boxShadow: 'var(--shadow-lg)',
        }}>
          <select
            className="form-select"
            value={flagReason}
            onChange={(e) => setFlagReason(e.target.value)}
            style={{ marginBottom: '0.5rem' }}
          >
            <option value="">Select reason...</option>
            {FLAG_REASONS.map((r) => (
              <option key={r.value} value={r.value}>{r.label}</option>
            ))}
          </select>
          <button
            className="btn btn-danger btn-sm"
            style={{ width: '100%' }}
            onClick={handleFlag}
            disabled={!flagReason || flagging}
          >
            {flagging ? 'Flagging...' : 'Submit Flag'}
          </button>
        </div>
      )}

      {/* Amendment banner */}
      {existingResult?.was_amended && (
        <div
          id="amendment-banner"
          style={{
            background:  'linear-gradient(90deg, rgba(245,158,11,0.12), rgba(245,158,11,0.04))',
            border:      '1px solid rgba(245,158,11,0.3)',
            borderRadius: 0,
            padding:     '0.75rem var(--space-xl)',
            display:     'flex',
            alignItems:  'center',
            gap:         '0.75rem',
            fontSize:    'var(--font-size-sm)',
            color:       '#92400E',
          }}
        >
          <span style={{ fontSize: '1.2rem' }}>⚠️</span>
          <span>
            <strong>Marks amended by Exam Department</strong>
            {existingResult.amended_at && (
              <> on {new Date(existingResult.amended_at).toLocaleDateString('en-IN', {
                day: 'numeric', month: 'short', year: 'numeric',
                hour: '2-digit', minute: '2-digit',
              })}</>
            )}
            . The marks shown below reflect the updated values.
          </span>
        </div>
      )}

      {/* Toast message */}
      {message.text && (
        <div
          className={`toast ${message.type === 'error' ? 'toast-error' : 'toast-success'}`}
          style={{
            position: 'fixed', top: '72px', left: '50%', transform: 'translateX(-50%)', zIndex: 300,
            ...(message.text === MINIMUM_REACHED_MESSAGE ? { pointerEvents: 'none' } : {}),
          }}
        >
          {message.text}
        </div>
      )}

      {/* Split layout */}
      <div className="split-layout">
        {/* Left: PDF Viewer with sticker overlays */}
        <div className="panel-left">
          <PDFViewer
            url={pdfUrl}
            token={accessToken}
            placements={useAnnotatedPdf ? {} : placements}
            activeQuestionId={activeQuestionId}
            allQuestions={allQuestions}
            onPdfClick={isSubmitted ? undefined : handlePdfClick}
            onStickerMove={handleStickerMove}
            onStickerRemove={handleClear}
            onStickerClick={handleStickerClick}
            onStickerIncrement={handleStickerIncrement}
            onStickerDecrement={handleStickerDecrement}
            onVisiblePageChange={handleVisiblePageChange}
            showNoQHint={showNoQHint}
            readOnly={isSubmitted}
            isQuickMark={markingMethod === 'quickmark'}
            excludedPartIds={isSubmitted ? (new Set(existingResult?.excluded_part_ids || Array.from(excludedPartIds))) : new Set()}
            isSubmitted={isSubmitted}
            blankPages={blankPages}
            onToggleBlankPage={(isSubmitted || assessmentType === 'qc') ? undefined : handleToggleBlankPage}
            onBlankPageBlocked={(pg) => setMessage({ type: 'error', text: `Page ${pg} is marked blank — unmark it before placing marks.` })}
            quickMarkState={quickMarkState ? {
              ...quickMarkState,
              currentValue: placements[quickMarkState.questionId]?.value ?? quickMarkState.currentValue ?? null,
            } : null}
          />
        </div>

        {/* Right: Click-to-mark panel */}
        <div className="panel-right" style={{ display: 'flex', flexDirection: 'column', padding: 0 }}>
          {/* Sticky header */}
          <div style={{
            padding: '14px 16px',
            borderBottom: '1px solid var(--border-color)',
            background: 'var(--bg-secondary)',
            position: 'sticky', top: 0, zIndex: 10,
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: '16px', fontWeight: 700, color: 'var(--text-primary)' }}>Marking scheme</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                {assessmentType === 'high_score' && assessorTotal !== null && (
                  <span style={{
                    fontSize: '12px', fontWeight: 600,
                    color: '#6366F1', background: '#EEF2FF',
                    padding: '2px 8px', borderRadius: '4px',
                  }}>
                    Assessor: {assessorTotal}
                  </span>
                )}
                <span style={{ fontSize: '14px', fontWeight: 600, color: '#1D9E75' }}>{markedCount} / {totalQuestions}</span>
              </div>
            </div>

            {/* Marking method selector */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: '10px' }}>
              <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-secondary)' }}>Marking method:</span>
              <div className="mod-tabs" style={{ padding: '2px' }}>
                <button
                  type="button"
                  className={`mod-tab ${markingMethod === 'increment' ? 'mod-tab-active' : ''}`}
                  onClick={() => { setMarkingMethod('increment'); setQuickMarkState(null) }}
                  style={{ padding: '3px 10px', fontSize: '12px', borderRadius: '4px' }}
                  id="method-increment-btn"
                  title="First click places 0; each further click adds 0.5. Right-click a sticker to subtract 0.5."
                >
                  Increment
                </button>
                <button
                  type="button"
                  className={`mod-tab ${markingMethod === 'quickmark' ? 'mod-tab-active' : ''}`}
                  onClick={() => setMarkingMethod('quickmark')}
                  style={{ padding: '3px 10px', fontSize: '12px', borderRadius: '4px' }}
                  id="method-quickmark-btn"
                >
                  Quick Mark
                </button>
              </div>
            </div>

            {lastSaved && (
              <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '3px' }}>
                · Auto-saved {Math.round((Date.now() - lastSaved.getTime()) / 1000)}s ago
              </div>
            )}
            {pendingQueue.length > 0 && (
              <div style={{ fontSize: '13px', color: 'var(--text-secondary)', marginTop: '3px' }}>
                Sheet {pendingQueue.indexOf(parseInt(id)) + 1} of {pendingQueue.length}
              </div>
            )}
          </div>

          {/* Hint bar */}
          <div style={{
            display: 'flex', justifyContent: 'space-between', alignItems: 'center',
            padding: '8px 16px',
            background: activeQuestionId ? '#E1F5EE' : '#FFF8E1',
            borderBottom: `1px solid ${activeQuestionId ? '#5DCAA5' : '#FFE082'}`,
            fontSize: '13px',
            color: activeQuestionId ? '#085041' : '#F57F17',
          }}>
            <span>
              {activeQuestionId
                ? `${allQuestions.find(q => q.key === activeQuestionId)?.label || activeQuestionId} — ${
                    markingMethod === 'quickmark'
                      ? 'click PDF to open the score pad'
                      : 'click PDF to place 0 · click again to add 0.5 · drag to move'
                  }`
                : 'Select a question to begin marking'
              }
            </span>
          </div>

          {/* Scrollable question list */}
          <div style={{ flex: 1, overflowY: 'auto' }}>
            {scheme ? sectionGroups.map(section => {
              const sectionTotal = section.questions.reduce((sum, q) => {
                const isPartExtra = isSubmitted && (existingResult?.excluded_part_ids ? existingResult.excluded_part_ids.includes(q.key) : excludedPartIds.has(q.key))
                if (isPartExtra) return sum
                const p = placements[q.key]
                return sum + ((p !== null && p !== undefined && typeof p.value === 'number') ? p.value : 0)
              }, 0)
              const sectionMax = section.questions.reduce((sum, q) => sum + q.maxMarks, 0)

              return (
                <div key={section.name}>
                  {/* Section header */}
                  <div style={{
                    padding: '10px 16px',
                    background: 'var(--bg-primary)',
                    borderBottom: '1px solid var(--border-color)',
                    display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                  }}>
                    <span style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                      {section.name}
                      {section.rule === 'any' && <span style={{ fontWeight: 400, marginLeft: '6px', fontSize: '12px' }}>Any {section.ruleCount}</span>}
                    </span>
                    <span style={{ fontSize: '13px', fontWeight: 600, color: '#1D9E75' }}>
                      {sectionTotal} / {sectionMax}
                    </span>
                  </div>

                  {/* QC Flag Banner */}
          {assessmentType === 'qc' && qcFlags.length > 0 && (
            <div style={{
              padding: '10px 16px',
              background: activeQcFlagIds.size > 0 ? '#FFFBEB' : '#F0FDF4',
              borderBottom: `1px solid ${activeQcFlagIds.size > 0 ? '#FCD34D' : '#86EFAC'}`,
              fontSize: '12.5px',
              color: activeQcFlagIds.size > 0 ? '#92400E' : '#166534',
            }}>
              <div style={{ fontWeight: 700, marginBottom: '4px' }}>
                {activeQcFlagIds.size > 0
                  ? `🔎 QC Correction: ${activeQcFlagIds.size} flagged question(s) unlocked`
                  : '✓ All QC corrections submitted (locked)'}
              </div>
              {qcFlags.map((f) => (
                <div key={f.id} style={{ marginTop: '2px' }}>
                  • <strong>{f.display_label}</strong>
                  {f.message ? `: "${f.message}"` : ' (no message)'}
                  {f.status === 'correction_submitted' ? ` — Corrected (${f.marks_before ?? '—'} → ${f.marks_after ?? '—'})` : ''}
                </div>
              ))}
            </div>
          )}

          {/* Question rows */}
                  {section.questions.map(q => {
                    // Correction mode: lock questions where assessor & moderator agree
                    const changedEntry = correctionInfo?.changed_questions && (
                      correctionInfo.changed_questions[q.key] ||
                      correctionInfo.changed_questions[q.label] ||
                      correctionInfo.changed_questions[q.legacyKey] ||
                      correctionInfo.changed_questions[`${q.sectionName}.${q.sqName}.${q.partName}`]
                    )
                    const isCorrectionLocked = assessmentType === 'correction' && correctionInfo?.changed_questions && !changedEntry
                    const isQcLocked = assessmentType === 'qc' && !activeQcFlagIds.has(q.key)
                    const qcFlagEntry = assessmentType === 'qc' ? qcFlagsByQuestion[q.key] : null
                    const qcHint = qcFlagEntry
                      ? (qcFlagEntry.message ? `QC: ${qcFlagEntry.message}` : `QC: ${qcFlagEntry.status_display}`)
                      : null
                    const modHint = changedEntry
                      ? `Moderator gave: ${changedEntry.moderator_marks}`
                      : null

                    // High-score mode: show assessor's mark as reference
                    const assessorMark = assessmentType === 'high_score'
                      ? (assessorMarksMap[q.key] ?? assessorMarksMap[q.legacyKey] ?? assessorMarksMap[q.label])
                      : undefined
                    const assessorHint = assessorMark !== undefined && assessorMark !== null
                      ? `Assessor: ${assessorMark}`
                      : (assessmentType === 'high_score' ? 'Assessor: —' : null)
                    const isHighlighted = assessmentType === 'high_score' && assessorSectionResults
                      && placements[q.key] !== undefined
                    const effectiveDisabled = isSubmitted || isCorrectionLocked || isQcLocked
                    const isExtra = Boolean(isSubmitted && (existingResult?.excluded_part_ids ? existingResult.excluded_part_ids.includes(q.key) : excludedPartIds.has(q.key)))

                    return (
                      <QuestionMarkRow
                        key={q.key}
                        questionId={q.key}
                        label={q.badgeLabel || q.label}
                        maxMarks={q.maxMarks}
                        placement={placements[q.key] ?? null}
                        isActive={activeQuestionId === q.key}
                        isExtra={isExtra}
                        onClick={effectiveDisabled ? undefined : (src) => handleQuestionClick(q.key, src)}
                        onIncrement={effectiveDisabled ? undefined : () => handleIncrement(q.key)}
                        onDecrement={effectiveDisabled ? undefined : () => handleDecrement(q.key)}
                        onClear={effectiveDisabled ? undefined : () => handleClear(q.key)}
                        onManualInput={effectiveDisabled ? undefined : (v) => handleManualInput(q.key, v)}
                        disabled={effectiveDisabled}
                        moderatorHint={qcHint || modHint || assessorHint}
                        highlighted={Boolean(modHint || (qcFlagEntry && qcFlagEntry.status === 'flagged'))}
                      />
                    )
                  })}
                </div>
              )
            }) : (
              <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '3rem' }}>
                No marking scheme found. Contact the exam department.
              </div>
            )}
          </div>

          {/* Sticky footer */}
          {scheme && (
            <div style={{ padding: '12px 16px', borderTop: '1px solid var(--border-color)', background: 'var(--bg-secondary)' }}>
              {isSubmitted && (existingResult?.excluded_part_ids?.length > 0 || excludedPartIds.size > 0) && (
                <div style={{
                  padding: '6px 10px',
                  background: '#FEF3C7',
                  border: '1px solid #FDE68A',
                  borderRadius: 'var(--radius-md)',
                  fontSize: '12px',
                  color: '#92400E',
                  fontWeight: 600,
                  marginBottom: '8px',
                  textAlign: 'center',
                }}>
                  * Extra answer, excluded from total.
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', color: 'var(--text-muted)', marginBottom: '8px' }}>
                <span>{markedCount} marked</span>
                <span>{unattemptedCount} unattempted</span>
                <span>Total: {totalMarks}</span>
              </div>

              {unattemptedCount > 0 && (
                <div style={{
                  padding: '8px 12px', background: 'var(--bg-primary)',
                  border: '1px solid var(--border-color)', borderRadius: 'var(--radius-md)',
                  fontSize: '13px', color: 'var(--text-secondary)', textAlign: 'center', marginBottom: '8px',
                }}>
                  {unattemptedCount} unattempted — will show as — in results
                </div>
              )}

              {isSubmitted ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <div style={{
                    width: '100%', padding: '12px', textAlign: 'center',
                    background: 'linear-gradient(135deg, #22c55e, #16a34a)', color: '#fff',
                    fontWeight: 700, fontSize: '15px', borderRadius: 'var(--radius-md)',
                  }}>✓ Submitted</div>
                  {assessmentType !== 'qc' && (
                    <button className="btn btn-secondary" style={{ width: '100%' }} onClick={handleReEvaluate}>
                      🔄 Re-Evaluate
                    </button>
                  )}
                </div>
              ) : (
                <button
                  onClick={handleSubmit}
                  disabled={(markedCount === 0 && blankPages.length === 0) || submitting}
                  style={{
                    width: '100%', padding: '12px',
                    background: (markedCount > 0 || blankPages.length > 0)
                      ? (assessmentType === 'high_score' || assessmentType === 'correction' || assessmentType === 'qc' ? '#D97706' : '#1D9E75')
                      : 'var(--bg-primary)',
                    color: (markedCount > 0 || blankPages.length > 0) ? '#fff' : 'var(--text-muted)',
                    border: 'none', borderRadius: 'var(--radius-md)',
                    fontSize: '15px', fontWeight: '600',
                    cursor: (markedCount > 0 || blankPages.length > 0) ? 'pointer' : 'not-allowed',
                  }}
                >
                  {submitting ? 'Submitting...'
                    : assessmentType === 'high_score' ? 'Submit Verification'
                    : (assessmentType === 'correction' || assessmentType === 'qc') ? 'Submit Correction'
                    : pendingQueue.filter(qid => qid !== parseInt(id)).length === 0 && pendingQueue.length > 0
                      ? 'Submit & Finish'
                      : pendingQueue.length > 0 ? 'Submit & Next →' : 'Submit Evaluation'}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  )
}

export default EvaluationScreen
