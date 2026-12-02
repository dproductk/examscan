import { useState, useEffect, useMemo } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'
import { getQCPaperDetail, createQCFlags } from '../../api/evaluations'
import { getSheetPdfUrl } from '../../api/answerSheets'
import { formatBadgeLabel } from '../../utils/scoring'
import axiosInstance from '../../api/axiosInstance'
import PDFViewer from '../../components/PDFViewer'
import LoadingSpinner from '../../components/LoadingSpinner'

export default function QCReviewScreen() {
  const { sheetId } = useParams()
  const navigate = useNavigate()
  const { user, accessToken } = useAuth()

  const [detail, setDetail] = useState(null)
  const [loading, setLoading] = useState(true)
  const [rightTab, setRightTab] = useState('flag') // 'flag' | 'history'
  const [selectedFlags, setSelectedFlags] = useState({})
  const [submitting, setSubmitting] = useState(false)
  const [toast, setToast] = useState({ type: '', text: '' })

  const showToast = (type, text) => {
    setToast({ type, text })
    setTimeout(() => setToast({ type: '', text: '' }), 4500)
  }

  const fetchDetail = async () => {
    setLoading(true)
    try {
      const res = await getQCPaperDetail(sheetId)
      setDetail(res.data)
    } catch {
      showToast('error', 'Failed to load paper details.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchDetail()
  }, [sheetId])

  const activeFlagIds = useMemo(() => {
    if (!detail?.flags) return new Set()
    return new Set(detail.flags.filter((f) => f.status === 'flagged').map((f) => f.question_id))
  }, [detail])

  const groupedParts = useMemo(() => {
    const groups = []
    const bySection = {}
    for (const part of detail?.parts || []) {
      const sec = part.section_name || 'Questions'
      if (!bySection[sec]) {
        bySection[sec] = { sectionName: sec, parts: [] }
        groups.push(bySection[sec])
      }
      bySection[sec].parts.push({
        ...part,
        cleanLabel: formatBadgeLabel(part.section_name, part.sq_name, part.part_name) || part.display_label,
      })
    }
    return groups
  }, [detail])

  const viewerPlacements = useMemo(() => {
    if (!detail?.evaluation) return {}
    const map = {}
    const partsByKey = {}
    for (const part of detail.parts || []) {
      const cleanLabel = formatBadgeLabel(part.section_name, part.sq_name, part.part_name) || part.display_label
      const legacyKey = `${part.section_name}_${part.sq_name}_${part.part_name}`
      const enriched = { ...part, cleanLabel }
      partsByKey[part.question_id] = enriched
      partsByKey[legacyKey] = enriched
    }
    for (const pos of detail.evaluation.mark_positions || []) {
      const pid = pos.part_id || pos.question_id
      if (!pid) continue
      const part = partsByKey[pid] || partsByKey[pos.question_id]
      const resolvedKey = part?.question_id || pid
      map[resolvedKey] = {
        value: part ? part.marks_obtained : pos.value,
        page: pos.page,
        xPercent: pos.x_percent,
        yPercent: pos.y_percent,
        label: part?.cleanLabel || pos.label || pid,
        isExtra: Boolean(pos.is_extra || part?.is_extra),
      }
    }
    return map
  }, [detail])

  const togglePartSelection = (qid) => {
    if (activeFlagIds.has(qid)) return
    setSelectedFlags((prev) => {
      const next = { ...prev }
      if (qid in next) {
        delete next[qid]
      } else {
        next[qid] = ''
      }
      return next
    })
  }

  const updatePartMessage = (qid, msg) => {
    setSelectedFlags((prev) => ({ ...prev, [qid]: msg }))
  }

  const selectedEntries = useMemo(() => {
    if (!detail?.parts) return []
    return detail.parts
      .filter((p) => p.question_id in selectedFlags)
      .map((p) => ({
        ...p,
        cleanLabel: formatBadgeLabel(p.section_name, p.sq_name, p.part_name) || p.display_label,
      }))
  }, [detail, selectedFlags])

  const handleSubmitFlags = async () => {
    if (selectedEntries.length === 0) return
    setSubmitting(true)
    try {
      const payload = {
        flags: selectedEntries.map((p) => ({
          question_id: p.question_id,
          message: selectedFlags[p.question_id] || '',
        })),
      }
      await createQCFlags(sheetId, payload)
      showToast('success', `Flagged ${selectedEntries.length} question(s) for correction.`)
      setSelectedFlags({})
      await fetchDetail()
    } catch (err) {
      showToast('error', err.response?.data?.error || 'Failed to create QC flags.')
    } finally {
      setSubmitting(false)
    }
  }

  const handleDownloadVersionPdf = async (evaluationId, versionNum) => {
    try {
      const res = await axiosInstance.get(
        `/api/evaluations/${evaluationId}/marked-pdf/`,
        { params: { version: versionNum }, responseType: 'blob' }
      )
      const url = window.URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }))
      window.open(url, '_blank', 'noopener,noreferrer')
    } catch {
      showToast('error', `Marked PDF for v${versionNum} is not available.`)
    }
  }

  if (loading || !detail) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <LoadingSpinner message="Loading paper for QC..." />
      </div>
    )
  }

  const markedCount = (detail.parts || []).filter((p) => p.marks_obtained !== null && p.marks_obtained !== undefined).length
  const unattemptedCount = (detail.parts || []).length - markedCount

  return (
    <>
      {/* Top bar — matches EvaluationScreen */}
      <div style={{
        height: '64px',
        background: 'var(--bg-secondary)',
        borderBottom: '1px solid var(--border-color)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '0 var(--space-xl)',
        position: 'sticky',
        top: 0,
        zIndex: 100,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => navigate('/exam/qc')}
            style={{ padding: 0 }}
          >
            ← Back
          </button>
          <span className="logo" style={{ fontSize: '1.2rem', fontWeight: 800 }}>
            🔎 Quality Check Review
          </span>
          <span style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>
            Bundle #{detail.sheet.bundle_number} · {detail.sheet.subject_code} · <code>{detail.sheet.token}</code>
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem' }}>
          <span style={{
            fontSize: '0.82rem',
            padding: '3px 10px',
            borderRadius: '999px',
            background: '#EEF2FF',
            color: '#4338CA',
            fontWeight: 600,
          }}>
            Assessor: {detail.evaluation.teacher_name} · v{detail.evaluation.version}
          </span>
          <span style={{ fontSize: '0.85rem', fontWeight: 500 }}>{user?.fullName}</span>
        </div>
      </div>

      {/* Toast */}
      {toast.text && (
        <div
          className={`toast ${toast.type === 'error' ? 'toast-error' : 'toast-success'}`}
          style={{ position: 'fixed', top: '72px', left: '50%', transform: 'translateX(-50%)', zIndex: 300 }}
        >
          {toast.text}
        </div>
      )}

      {/* Full-viewport split layout — identical to EvaluationScreen */}
      <div className="split-layout">
        {/* Left: Full-height PDF Viewer */}
        <div className="panel-left">
          <PDFViewer
            url={getSheetPdfUrl(detail.sheet.id)}
            token={accessToken}
            placements={viewerPlacements}
            readOnly={true}
            readOnlyHint="read-only QC preview"
            isSubmitted={true}
            blankPages={detail.evaluation.blank_pages || []}
            excludedPartIds={new Set(detail.evaluation.excluded_part_ids || [])}
          />
        </div>

        {/* Right: Assessor-style marking scheme panel for QC flagging */}
        <div className="panel-right" style={{ display: 'flex', flexDirection: 'column', padding: 0 }}>
          {/* Sticky Header */}
          <div style={{
            padding: '14px 16px',
            borderBottom: '1px solid var(--border-color)',
            background: 'var(--bg-secondary)',
            position: 'sticky',
            top: 0,
            zIndex: 10,
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: '16px', fontWeight: 700, color: 'var(--text-primary)' }}>
                Marking scheme
              </span>
              <span style={{ fontSize: '15px', fontWeight: 700, color: '#1D9E75' }}>
                Total: {detail.evaluation.total_marks}
              </span>
            </div>

            {/* Sub-tabs */}
            <div style={{ display: 'flex', gap: '8px', marginTop: '10px' }}>
              <button
                type="button"
                onClick={() => setRightTab('flag')}
                style={{
                  flex: 1,
                  padding: '6px 10px',
                  borderRadius: '8px',
                  border: rightTab === 'flag' ? '1px solid #1D9E75' : '1px solid var(--border-color)',
                  background: rightTab === 'flag' ? '#ECFDF5' : 'var(--bg-primary)',
                  color: rightTab === 'flag' ? '#047857' : 'var(--text-secondary)',
                  fontSize: '12.5px',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                Select Questions ({(detail.parts || []).length})
              </button>
              <button
                type="button"
                onClick={() => setRightTab('history')}
                style={{
                  flex: 1,
                  padding: '6px 10px',
                  borderRadius: '8px',
                  border: rightTab === 'history' ? '1px solid #1D9E75' : '1px solid var(--border-color)',
                  background: rightTab === 'history' ? '#ECFDF5' : 'var(--bg-primary)',
                  color: rightTab === 'history' ? '#047857' : 'var(--text-secondary)',
                  fontSize: '12.5px',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                History & Versions ({(detail.flags || []).length})
              </button>
            </div>
          </div>

          {rightTab === 'flag' ? (
            <>
              {/* Scrollable Question Rows */}
              <div style={{ flex: 1, overflowY: 'auto' }}>
                {groupedParts.map((group) => (
                  <div key={group.sectionName} style={{ borderBottom: '1px solid var(--border-color)' }}>
                    <div style={{
                      padding: '8px 16px',
                      background: 'var(--bg-primary)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      fontSize: '12px',
                      fontWeight: 700,
                      color: 'var(--text-muted)',
                      textTransform: 'uppercase',
                      letterSpacing: '0.03em',
                    }}>
                      <span>{group.sectionName}</span>
                      <span>{group.parts.length} parts</span>
                    </div>

                    {group.parts.map((part) => {
                      const isAlreadyFlagged = activeFlagIds.has(part.question_id)
                      const isChecked = part.question_id in selectedFlags
                      const hasMark = part.marks_obtained !== null && part.marks_obtained !== undefined

                      return (
                        <div
                          key={part.question_id}
                          style={{
                            padding: '10px 16px',
                            borderTop: '1px solid var(--border-color)',
                            background: isAlreadyFlagged
                              ? 'rgba(239, 68, 68, 0.05)'
                              : isChecked
                                ? 'rgba(245, 158, 11, 0.08)'
                                : 'transparent',
                            transition: 'background 0.12s ease',
                          }}
                        >
                          <label style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            cursor: isAlreadyFlagged ? 'not-allowed' : 'pointer',
                            gap: '8px',
                          }}>
                            <span style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                              <input
                                type="checkbox"
                                checked={isChecked || isAlreadyFlagged}
                                disabled={isAlreadyFlagged}
                                onChange={() => togglePartSelection(part.question_id)}
                              />
                              <span style={{
                                width: '7px',
                                height: '7px',
                                borderRadius: '50%',
                                background: part.is_extra ? '#F59E0B' : hasMark ? '#1D9E75' : '#CBD5E1',
                                flexShrink: 0,
                              }} />
                              <span style={{ fontWeight: 600, fontSize: '13.5px', color: 'var(--text-primary)' }}>
                                {part.cleanLabel}
                              </span>
                              {part.is_extra && (
                                <span style={{ fontSize: '11px', color: '#D97706', fontWeight: 700 }}>*Extra</span>
                              )}
                              {isAlreadyFlagged && (
                                <span style={{ fontSize: '11px', padding: '1px 6px', borderRadius: '999px', background: '#FEE2E2', color: '#991B1B', fontWeight: 600 }}>
                                  Flagged
                                </span>
                              )}
                            </span>

                            <span style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                              <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>/ {part.max_marks}</span>
                              <span style={{
                                minWidth: '38px',
                                textAlign: 'center',
                                padding: '3px 8px',
                                borderRadius: '6px',
                                fontSize: '13px',
                                fontWeight: 700,
                                background: hasMark ? '#ECFDF5' : 'var(--bg-primary)',
                                color: hasMark ? '#047857' : 'var(--text-muted)',
                                border: '1px solid var(--border-color)',
                              }}>
                                {hasMark ? part.marks_obtained : '—'}
                              </span>
                            </span>
                          </label>

                          {isChecked && (
                            <div style={{ marginTop: '8px', paddingLeft: '22px' }}>
                              <input
                                type="text"
                                className="form-input"
                                placeholder="Optional message for assessor..."
                                value={selectedFlags[part.question_id] || ''}
                                onChange={(e) => updatePartMessage(part.question_id, e.target.value)}
                                style={{ fontSize: '12.5px', padding: '6px 10px' }}
                              />
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                ))}
              </div>

              {/* Sticky Footer — matches EvaluationScreen */}
              <div style={{
                padding: '12px 16px',
                borderTop: '1px solid var(--border-color)',
                background: 'var(--bg-secondary)',
                position: 'sticky',
                bottom: 0,
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', color: 'var(--text-muted)', marginBottom: '8px' }}>
                  <span>{markedCount} marked</span>
                  <span>{unattemptedCount} unattempted</span>
                  <span>Total: {detail.evaluation.total_marks}</span>
                </div>

                {selectedEntries.length > 0 && (
                  <div style={{
                    padding: '8px 10px',
                    background: '#FFFBEB',
                    border: '1px solid #FCD34D',
                    borderRadius: 'var(--radius-md)',
                    fontSize: '12.5px',
                    color: '#92400E',
                    marginBottom: '8px',
                  }}>
                    <strong>Marks assessor will be able to edit:</strong>{' '}
                    {selectedEntries.map((p) => p.cleanLabel).join(', ')}
                  </div>
                )}

                <button
                  onClick={handleSubmitFlags}
                  disabled={selectedEntries.length === 0 || submitting}
                  style={{
                    width: '100%',
                    padding: '12px',
                    background: selectedEntries.length > 0 ? '#D97706' : 'var(--bg-primary)',
                    color: selectedEntries.length > 0 ? '#fff' : 'var(--text-muted)',
                    border: 'none',
                    borderRadius: 'var(--radius-md)',
                    fontSize: '15px',
                    fontWeight: 600,
                    cursor: selectedEntries.length > 0 ? 'pointer' : 'not-allowed',
                  }}
                >
                  {submitting
                    ? 'Flagging...'
                    : selectedEntries.length > 0
                      ? `Flag ${selectedEntries.length} Question(s) for Correction`
                      : 'Select Question(s) to Flag'}
                </button>
              </div>
            </>
          ) : (
            <div style={{ flex: 1, overflowY: 'auto', padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div>
                <h3 style={{ fontSize: '14px', fontWeight: 700, marginBottom: '8px' }}>
                  QC Flag History ({(detail.flags || []).length})
                </h3>
                {(!detail.flags || detail.flags.length === 0) ? (
                  <p style={{ fontSize: '13px', color: 'var(--text-muted)', margin: 0 }}>No QC flags raised on this paper yet.</p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {detail.flags.map((f) => (
                      <div key={f.id} style={{ padding: '10px', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'var(--bg-secondary)', fontSize: '12.5px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                          <strong>{f.display_label}</strong>
                          <span className={`badge ${f.status === 'flagged' ? 'badge-flagged' : 'badge-completed'}`}>
                            {f.status_display}
                          </span>
                        </div>
                        {f.message && (
                          <div style={{ marginBottom: '4px' }}>Message: <em>"{f.message}"</em></div>
                        )}
                        <div style={{ color: 'var(--text-muted)', display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
                          <span>v{f.evaluation_version}{f.correction_version ? ` → v${f.correction_version}` : ''}</span>
                          <span>Marks: {f.marks_before ?? '—'}{f.status === 'correction_submitted' ? ` → ${f.marks_after ?? '—'}` : ''}</span>
                          <span>By: {f.flagged_by_name}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {detail.versions && detail.versions.length > 0 && (
                <div>
                  <h3 style={{ fontSize: '14px', fontWeight: 700, marginBottom: '8px' }}>
                    Preserved Versions ({detail.versions.length})
                  </h3>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {detail.versions.map((v) => (
                      <div key={v.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 10px', borderRadius: '8px', border: '1px solid var(--border-color)', fontSize: '12.5px' }}>
                        <div>
                          <strong>v{v.version_number}</strong> · {v.total_marks} marks
                          <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                            {v.reason} · {new Date(v.created_at).toLocaleString()}
                          </div>
                        </div>
                        {v.marked_pdf_path && (
                          <button
                            className="btn btn-secondary btn-sm"
                            onClick={() => handleDownloadVersionPdf(detail.evaluation.id, v.version_number)}
                          >
                            View PDF
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  )
}
