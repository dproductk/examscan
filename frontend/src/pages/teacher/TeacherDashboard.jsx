import React, { useState, useEffect } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'
import { getAnswerSheets } from '../../api/answerSheets'
import { changePassword } from '../../api/auth'
import {
  getAssessmentBundles, getModerationBundles,
  getModerationStatus, requestComparison,
  triggerCriticalAssessment, getCriticalAssessmentStatus,
  requestCriticalComparison,
} from '../../api/moderation'
import { getMyQCPapers } from '../../api/evaluations'
import StatusBadge from '../../components/StatusBadge'
import LoadingSpinner from '../../components/LoadingSpinner'

const settingsMenuItemStyle = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  width: '100%',
  padding: '0.8rem 1rem',
  background: 'transparent',
  border: 'none',
  borderBottom: '1px solid var(--border-color)',
  color: 'var(--text-primary)',
  fontSize: '0.9rem',
  fontWeight: 500,
  cursor: 'pointer',
  textAlign: 'left',
}

function TeacherDashboard() {
  const { user, logout, markingMethod, updateMarkingMethod } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()

  const [activeTab, setActiveTab] = useState('assessment')
  const [assessmentBundles, setAssessmentBundles] = useState([])
  const [moderationBundles, setModerationBundles] = useState([])
  const [qcPapers, setQcPapers] = useState([])
  const [sheets, setSheets] = useState([])
  const [loading, setLoading] = useState(true)
  const [expandedBundle, setExpandedBundle] = useState(null)

  // Moderation state per bundle
  const [modStatuses, setModStatuses] = useState({})
  const [comparingBundle, setComparingBundle] = useState(null)
  const [comparisonResult, setComparisonResult] = useState(null)

  // Critical assessment state
  const [critStatuses, setCritStatuses] = useState({})
  const [triggeringCrit, setTriggeringCrit] = useState(null)
  const [critComparing, setCritComparing] = useState(null)
  const [critResult, setCritResult] = useState(null)
  const [expandedPaper, setExpandedPaper] = useState(null)

  const [showPasswordModal, setShowPasswordModal] = useState(
    location.state?.mustChangePassword || false
  )
  const [oldPwd, setOldPwd] = useState('')
  const [newPwd, setNewPwd] = useState('')
  const [pwdLoading, setPwdLoading] = useState(false)
  const [pwdMessage, setPwdMessage] = useState({ type: '', text: '' })
  const [toastMessage, setToastMessage] = useState({ type: '', text: '' })

  // Settings menu + marking technique
  const [showSettingsMenu, setShowSettingsMenu] = useState(false)
  const [showMarkingModal, setShowMarkingModal] = useState(false)
  const [selectedMethod, setSelectedMethod] = useState(markingMethod || 'increment')
  const [savingMethod, setSavingMethod] = useState(false)

  useEffect(() => { fetchData() }, [])

  useEffect(() => {
    if (location.state?.bundleCompleted) {
      setToastMessage({ type: 'success', text: 'Bundle fully evaluated!' })
      window.history.replaceState({}, document.title)
      setTimeout(() => setToastMessage({ type: '', text: '' }), 4000)
    }
  }, [location.state])

  const fetchData = async () => {
    setLoading(true)
    try {
      const [sheetsRes, assessRes, modRes, qcRes] = await Promise.all([
        getAnswerSheets(),
        getAssessmentBundles(),
        getModerationBundles(),
        getMyQCPapers().catch(() => ({ data: { results: [] } })),
      ])
      setSheets(sheetsRes.data.results || sheetsRes.data)
      
      const assessData = assessRes.data.results || assessRes.data || []
      const modData = modRes.data.results || modRes.data || []
      
      setAssessmentBundles(assessData)
      setModerationBundles(modData)
      setQcPapers(qcRes.data?.results || [])

      // Preload moderation statuses so card data is visible before expanding
      const bundlesToLoad = [...assessData.filter(b => b.moderation_assignment), ...modData]
      bundlesToLoad.forEach(b => loadModerationStatus(b.id))
      
    } catch { /* silent */ } finally { setLoading(false) }
  }

  const loadModerationStatus = async (bundleId) => {
    try {
      const res = await getModerationStatus(bundleId)
      setModStatuses(prev => ({ ...prev, [bundleId]: res.data }))
    } catch { /* no moderation for this bundle */ }
    // Also load critical assessment status
    try {
      const critRes = await getCriticalAssessmentStatus(bundleId)
      setCritStatuses(prev => ({ ...prev, [bundleId]: critRes.data }))
    } catch { /* not triggered yet */ }
  }

  const handleTriggerCritical = async (bundleId) => {
    setTriggeringCrit(bundleId)
    try {
      const res = await triggerCriticalAssessment(bundleId)
      setToastMessage({ type: 'success', text: `Critical Assessment: ${res.data.flagged_count} high-score paper(s) flagged.` })
      setTimeout(() => setToastMessage({ type: '', text: '' }), 5000)
      loadModerationStatus(bundleId)
    } catch (err) {
      const msg = err.response?.data?.error || 'Failed to trigger critical assessment.'
      if (err.response?.data?.flagged_count === 0) {
        setToastMessage({ type: 'success', text: 'No high-score papers found. Bundle is ready for submission.' })
      } else {
        setToastMessage({ type: 'error', text: msg })
      }
      setTimeout(() => setToastMessage({ type: '', text: '' }), 5000)
      loadModerationStatus(bundleId)
    } finally { setTriggeringCrit(null) }
  }

  const handleCriticalComparison = async (bundleId) => {
    setCritComparing(bundleId)
    setCritResult(null)
    try {
      const res = await requestCriticalComparison(bundleId)
      setCritResult(res.data)
      loadModerationStatus(bundleId)
      if (res.data.bundle_status === 'PASSED') {
        setToastMessage({ type: 'success', text: 'All high-score papers passed critical comparison!' })
        setTimeout(() => setToastMessage({ type: '', text: '' }), 5000)
      }
    } catch (err) {
      const data = err.response?.data
      if (data?.status === 'BLOCKED') {
        setCritResult(data)
      } else {
        setToastMessage({ type: 'error', text: data?.error || 'Critical comparison failed.' })
        setTimeout(() => setToastMessage({ type: '', text: '' }), 5000)
      }
    } finally { setCritComparing(null) }
  }

  const handlePasswordChange = async (e) => {
    e.preventDefault()
    setPwdLoading(true)
    setPwdMessage({ type: '', text: '' })
    try {
      await changePassword({ old_password: oldPwd, new_password: newPwd })
      setPwdMessage({ type: 'success', text: 'Password changed successfully!' })
      setTimeout(() => setShowPasswordModal(false), 1500)
    } catch (err) {
      setPwdMessage({
        type: 'error',
        text: err.response?.data?.old_password?.[0] || err.response?.data?.new_password?.[0] || 'Failed.',
      })
    } finally { setPwdLoading(false) }
  }

  const openMarkingSettings = () => {
    setSelectedMethod(markingMethod || 'increment')
    setShowSettingsMenu(false)
    setShowMarkingModal(true)
  }

  const handleSaveMarkingMethod = async () => {
    setSavingMethod(true)
    try {
      await updateMarkingMethod(selectedMethod)
      setShowMarkingModal(false)
      setToastMessage({ type: 'success', text: 'Marking technique saved. It will apply to every paper.' })
      setTimeout(() => setToastMessage({ type: '', text: '' }), 4000)
    } catch {
      setToastMessage({ type: 'error', text: 'Could not save the marking technique. Please try again.' })
      setTimeout(() => setToastMessage({ type: '', text: '' }), 5000)
    } finally { setSavingMethod(false) }
  }

  const handleLogout = () => {
    setShowSettingsMenu(false)
    logout()
    navigate('/')
  }

  const toggleBundle = (bundleId) => {
    if (expandedBundle === bundleId) {
      setExpandedBundle(null)
    } else {
      setExpandedBundle(bundleId)
      loadModerationStatus(bundleId)
    }
  }

  const handleRequestComparison = async (bundleId) => {
    setComparingBundle(bundleId)
    setComparisonResult(null)
    try {
      const res = await requestComparison(bundleId)
      setComparisonResult(res.data)
      loadModerationStatus(bundleId)
      if (res.data.bundle_status === 'PASSED') {
        setToastMessage({ type: 'success', text: 'All moderation papers passed! Remaining papers unlocked.' })
        setTimeout(() => setToastMessage({ type: '', text: '' }), 5000)
        fetchData()
      }
    } catch (err) {
      const data = err.response?.data
      if (data?.status === 'BLOCKED') {
        setComparisonResult(data)
      } else {
        setToastMessage({ type: 'error', text: data?.error || 'Comparison failed.' })
        setTimeout(() => setToastMessage({ type: '', text: '' }), 5000)
      }
    } finally { setComparingBundle(null) }
  }

  const handleEvaluateClick = (sheet, allSheets, subjectCode, role = 'assessor', isCompleted = false) => {
    // Build the pending queue, filtering out locked (non-sample) papers
    const bundleModStatus = modStatuses[sheet.bundle]
    const pendingIds = allSheets
      .filter(s => {
        if (s.status !== 'assigned' && s.status !== 'under_evaluation') return false
        // If moderation is active and not yet passed, only include sample papers
        if (role === 'assessor' && bundleModStatus && !bundleModStatus.assignment?.moderation_passed && bundleModStatus.bundle_status !== 'UNLOCKED') {
          const sampleIds = bundleModStatus.sample_sheet_ids || []
          if (!sampleIds.includes(s.id)) return false // locked paper
        }
        return true
      })
      .map(s => s.id)
    navigate(`/teacher/evaluate/${sheet.id}`, {
      state: { subjectCode, isCompleted, pendingQueue: pendingIds, role }
    })
  }

  const getPaperModerationState = (sheet, modStatus) => {
    if (!modStatus) return null
    const sampleIds = modStatus.sample_sheet_ids || []
    const isSample = sampleIds.includes(sheet.id)

    if (!isSample) {
      // Non-moderation paper
      if (modStatus.bundle_status === 'UNLOCKED' || modStatus.assignment?.moderation_passed) {
        return null // Normal paper, unlocked
      }
      return { state: 'LOCKED', label: 'Locked', icon: '🔒', cls: 'mod-state-locked' }
    }

    // Moderation paper
    const paperStatus = modStatus.papers?.find(p => p.paper_id === sheet.id)
    if (!paperStatus || paperStatus.status === 'PENDING') {
      // Check if moderator has evaluated
      if (modStatus.moderator_evaluated < modStatus.sample_count) {
        return { state: 'WAITING', label: 'Waiting for Moderator', icon: '🟡', cls: 'mod-state-waiting' }
      }
      return { state: 'AVAILABLE', label: 'Ready for Comparison', icon: '🔵', cls: 'mod-state-available' }
    }
    if (paperStatus.status === 'PASSED') {
      return { state: 'PASSED', label: 'Passed', icon: '🟢', cls: 'mod-state-passed' }
    }
    if (paperStatus.status === 'FAILED') {
      return { state: 'FAILED', label: 'Needs Correction', icon: '🔴', cls: 'mod-state-failed' }
    }
    return null
  }

  const getModerationBanner = (bundleId) => {
    const ms = modStatuses[bundleId]
    if (!ms) return null
    const { bundle_status, sample_count } = ms
    const failedCount = ms.papers?.filter(p => p.status === 'FAILED').length || 0

    if (bundle_status === 'UNLOCKED') {
      return (
        <div className="mod-banner mod-banner-success">
          🟢 Moderation passed. All {sample_count} sample papers verified. Remaining papers unlocked.
        </div>
      )
    }
    if (bundle_status === 'FAILED') {
      return (
        <div className="mod-banner mod-banner-error">
          🔴 {failedCount} paper{failedCount > 1 ? 's' : ''} require{failedCount === 1 ? 's' : ''} correction. Click a failed paper to see comparison details.
        </div>
      )
    }
    if (ms.moderator_evaluated < sample_count || ms.assessor_evaluated < sample_count) {
      const parts = []
      if (ms.assessor_evaluated < sample_count) {
        parts.push(`You have evaluated ${ms.assessor_evaluated}/${sample_count} sample papers`)
      }
      if (ms.moderator_evaluated < sample_count) {
        parts.push(`Moderator has evaluated ${ms.moderator_evaluated}/${sample_count}`)
      }
      return (
        <div className="mod-banner mod-banner-warning">
          🟡 {parts.join('. ')}. Complete all sample evaluations to enable comparison.
        </div>
      )
    }
    return (
      <div className="mod-banner mod-banner-success">
        ✅ All {sample_count} sample papers evaluated by both sides. Click "Request Comparison" to proceed.
      </div>
    )
  }

  const allBundles = activeTab === 'assessment' ? assessmentBundles : moderationBundles

  const stats = {
    total_bundles: assessmentBundles.length + moderationBundles.length,
    assigned: sheets.filter(s => s.status === 'assigned').length,
    completed: sheets.filter(s => s.status === 'completed').length,
    flagged: sheets.filter(s => s.status === 'flagged').length,
  }

  return (
    <>
      <div className="page-container fade-in">
        {toastMessage.text && (
          <div className={`toast toast-${toastMessage.type === 'error' ? 'error' : 'success'}`} style={{ marginBottom: '1.5rem' }}>
            {toastMessage.text}
          </div>
        )}
        <div className="page-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <h1>Dashboard</h1>
            <p>Your assigned marking bundles</p>
          </div>
          <div style={{ position: 'relative' }}>
            <button
              className="btn btn-secondary"
              onClick={() => setShowSettingsMenu((v) => !v)}
              aria-label="Settings"
              title="Settings"
              style={{ fontSize: '18px', lineHeight: 1, padding: '0.55rem 0.8rem' }}
            >
              ⚙️
            </button>

            {showSettingsMenu && (
              <>
                <div
                  style={{ position: 'fixed', inset: 0, zIndex: 90 }}
                  onClick={() => setShowSettingsMenu(false)}
                />
                <div
                  style={{
                    position: 'absolute',
                    right: 0,
                    top: 'calc(100% + 8px)',
                    zIndex: 100,
                    minWidth: '220px',
                    background: 'var(--bg-card)',
                    border: '1px solid var(--border-color)',
                    borderRadius: 'var(--radius-lg)',
                    boxShadow: '0 12px 32px rgba(0, 0, 0, 0.35)',
                    overflow: 'hidden',
                  }}
                >
                  <div style={{ padding: '0.65rem 1rem', fontSize: '0.72rem', fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--text-muted)', borderBottom: '1px solid var(--border-color)' }}>
                    Settings
                  </div>
                  <button
                    onClick={openMarkingSettings}
                    style={settingsMenuItemStyle}
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                      <span>✍️</span> Marking Technique
                    </span>
                    <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                      {markingMethod === 'quickmark' ? 'Quick Mark' : 'Increment'}
                    </span>
                  </button>
                  <button
                    onClick={() => { setShowSettingsMenu(false); setShowPasswordModal(true) }}
                    style={settingsMenuItemStyle}
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                      <span>🔒</span> Change Password
                    </span>
                  </button>
                  <button
                    onClick={handleLogout}
                    style={{ ...settingsMenuItemStyle, color: 'var(--color-danger)', borderBottom: 'none' }}
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                      <span>↩️</span> Sign Out
                    </span>
                  </button>
                </div>
              </>
            )}
          </div>
        </div>

        {/* Stats */}
        <div className="grid-4" style={{ marginBottom: '2rem' }}>
          <div className="card stat-card">
            <div className="stat-value" style={{ color: 'var(--color-primary-light)' }}>{stats.total_bundles}</div>
            <div className="stat-label">Total Bundles</div>
          </div>
          <div className="card stat-card">
            <div className="stat-value" style={{ color: 'var(--color-info)' }}>{stats.assigned}</div>
            <div className="stat-label">Sheets Pending</div>
          </div>
          <div className="card stat-card">
            <div className="stat-value" style={{ color: 'var(--color-success)' }}>{stats.completed}</div>
            <div className="stat-label">Sheets Completed</div>
          </div>
          <div className="card stat-card">
            <div className="stat-value" style={{ color: 'var(--color-danger)' }}>{stats.flagged}</div>
            <div className="stat-label">Sheets Flagged</div>
          </div>
        </div>

        {/* Tabs */}
        <div className="mod-tabs" style={{ marginBottom: '1rem' }}>
          <button
            className={`mod-tab ${activeTab === 'assessment' ? 'mod-tab-active' : ''}`}
            onClick={() => { setActiveTab('assessment'); setExpandedBundle(null) }}
          >
            📝 Assessment Bundles
            {assessmentBundles.length > 0 && <span className="mod-tab-count">{assessmentBundles.length}</span>}
          </button>
          <button
            className={`mod-tab ${activeTab === 'moderation' ? 'mod-tab-active' : ''}`}
            onClick={() => { setActiveTab('moderation'); setExpandedBundle(null) }}
          >
            🔍 Moderation Bundles
            {moderationBundles.length > 0 && <span className="mod-tab-count">{moderationBundles.length}</span>}
          </button>
          <button
            className={`mod-tab ${activeTab === 'qc' ? 'mod-tab-active' : ''}`}
            onClick={() => { setActiveTab('qc'); setExpandedBundle(null) }}
          >
            🔎 Quality Check (QC)
            {qcPapers.filter(p => p.active_flag_count > 0).length > 0 && (
              <span className="mod-tab-count" style={{ background: '#DC2626', color: '#fff' }}>
                {qcPapers.filter(p => p.active_flag_count > 0).length}
              </span>
            )}
          </button>
        </div>

        {loading ? (
          <LoadingSpinner message="Loading assigned bundles..." />
        ) : activeTab === 'qc' ? (
          <div className="table-container" style={{ borderRadius: '12px', border: '1px solid var(--border-color)' }}>
            {qcPapers.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '3rem 1.5rem', color: 'var(--text-muted)' }}>
                No Quality Check flags assigned to you.
              </div>
            ) : (() => {
              const qcBundles = Object.values(
                qcPapers.reduce((acc, paper) => {
                  if (!acc[paper.bundle_id]) {
                    acc[paper.bundle_id] = {
                      bundle_id: paper.bundle_id,
                      bundle_number: paper.bundle_number,
                      subject_name: paper.subject_name,
                      subject_code: paper.subject_code,
                      papers: [],
                      activeCount: 0,
                    }
                  }
                  acc[paper.bundle_id].papers.push(paper)
                  if (paper.active_flag_count > 0) acc[paper.bundle_id].activeCount += 1
                  return acc
                }, {})
              )
              return (
                <table>
                  <thead>
                    <tr>
                      <th>Bundle #</th>
                      <th>Subject</th>
                      <th>QC Papers</th>
                      <th>Status</th>
                      <th style={{ textAlign: 'right' }}>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {qcBundles.map((bundle) => {
                      const isExpanded = expandedBundle === `qc-${bundle.bundle_id}`
                      return (
                        <React.Fragment key={bundle.bundle_id}>
                          <tr
                            style={{ cursor: 'pointer' }}
                            onClick={() => setExpandedBundle(isExpanded ? null : `qc-${bundle.bundle_id}`)}
                          >
                            <td style={{ fontWeight: 700 }}>#{bundle.bundle_number}</td>
                            <td>
                              <div style={{ fontWeight: 500 }}>{bundle.subject_name}</div>
                              <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{bundle.subject_code}</div>
                            </td>
                            <td style={{ fontWeight: 600 }}>{bundle.papers.length} paper{bundle.papers.length === 1 ? '' : 's'}</td>
                            <td>
                              {bundle.activeCount > 0 ? (
                                <span className="badge badge-flagged">
                                  {bundle.activeCount} paper{bundle.activeCount === 1 ? '' : 's'} need correction
                                </span>
                              ) : (
                                <span className="badge badge-completed">All corrections submitted</span>
                              )}
                            </td>
                            <td style={{ textAlign: 'right' }}>
                              <button
                                className={`btn btn-sm ${isExpanded ? 'btn-primary' : 'btn-secondary'}`}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setExpandedBundle(isExpanded ? null : `qc-${bundle.bundle_id}`)
                                }}
                              >
                                {isExpanded ? 'Hide Papers ▴' : 'View Papers ▾'}
                              </button>
                            </td>
                          </tr>
                          {isExpanded && (
                            <tr>
                              <td colSpan={5} style={{ padding: '1rem 1.25rem', background: 'var(--bg-primary)' }}>
                                <table style={{ margin: 0, background: 'var(--background-secondary)', borderRadius: '8px', overflow: 'hidden' }}>
                                  <thead>
                                    <tr style={{ background: 'var(--border-color)' }}>
                                      <th style={{ padding: '0.65rem 1rem' }}>Paper Token</th>
                                      <th style={{ padding: '0.65rem 1rem' }}>Flagged Questions</th>
                                      <th style={{ padding: '0.65rem 1rem' }}>Total</th>
                                      <th style={{ padding: '0.65rem 1rem' }}>Status</th>
                                      <th style={{ padding: '0.65rem 1rem', textAlign: 'right' }}>Action</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {bundle.papers.map((paper) => (
                                      <tr key={paper.sheet_id}>
                                        <td style={{ padding: '0.65rem 1rem', fontWeight: 600 }}><code>{paper.token}</code></td>
                                        <td style={{ padding: '0.65rem 1rem' }}>
                                          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                            {(paper.flags || []).map((f) => (
                                              <div key={f.id} style={{ fontSize: '0.82rem' }}>
                                                <strong>{f.display_label}</strong>
                                                {f.message ? ` — "${f.message}"` : ''}
                                                <span style={{
                                                  marginLeft: '6px',
                                                  fontSize: '0.72rem',
                                                  padding: '1px 6px',
                                                  borderRadius: '999px',
                                                  background: f.status === 'flagged' ? '#FEE2E2' : '#DCFCE7',
                                                  color: f.status === 'flagged' ? '#991B1B' : '#166534',
                                                  fontWeight: 600,
                                                }}>
                                                  {f.status_display}
                                                </span>
                                              </div>
                                            ))}
                                          </div>
                                        </td>
                                        <td style={{ padding: '0.65rem 1rem', fontWeight: 600 }}>{paper.total_marks} (v{paper.version})</td>
                                        <td style={{ padding: '0.65rem 1rem' }}>
                                          {paper.active_flag_count > 0 ? (
                                            <span className="badge badge-flagged">Flagged for correction</span>
                                          ) : (
                                            <span className="badge badge-completed">Correction submitted</span>
                                          )}
                                        </td>
                                        <td style={{ padding: '0.65rem 1rem', textAlign: 'right' }}>
                                          <button
                                            className={`btn btn-sm ${paper.active_flag_count > 0 ? 'btn-primary' : 'btn-secondary'}`}
                                            onClick={() => navigate(`/teacher/evaluate/${paper.sheet_id}`, {
                                              state: {
                                                subjectCode: paper.subject_code,
                                                role: 'assessor',
                                                assessmentType: 'qc',
                                                isCompleted: paper.active_flag_count === 0,
                                              },
                                            })}
                                          >
                                            {paper.active_flag_count > 0 ? 'Correct Marks →' : 'View Paper'}
                                          </button>
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      )
                    })}
                  </tbody>
                </table>
              )
            })()}
          </div>
        ) : (
          <div className="table-container" style={{ borderRadius: '12px', border: '1px solid var(--border-color)' }}>
            <table>
              <thead>
                <tr>
                  <th>Bundle #</th>
                  <th>Subject</th>
                  <th>Total Sheets</th>
                  <th>Grading Progress</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {allBundles.map((bundle) => {
                  const bundleSheets = sheets.filter(s => s.bundle === bundle.id)
                  const modStatus = modStatuses[bundle.id]
                  
                  const bundleGraded = activeTab === 'moderation' 
                    ? (modStatus?.moderator_evaluated || 0) 
                    : bundleSheets.filter(s => s.status === 'completed').length
                    
                  const totalToGrade = activeTab === 'moderation'
                    ? (modStatus?.sample_count || 0)
                    : bundleSheets.length

                  return (
                    <React.Fragment key={bundle.id}>
                      <tr
                        style={{ cursor: 'pointer', backgroundColor: expandedBundle === bundle.id ? 'var(--background-secondary)' : 'transparent', borderBottom: expandedBundle === bundle.id ? 'none' : '1px solid var(--border-color)' }}
                        onClick={() => toggleBundle(bundle.id)}
                      >
                        <td style={{ fontWeight: 600 }}>#{bundle.bundle_number}</td>
                        <td>
                          <div>{bundle.subject_name || 'Subject'}</div>
                          <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{bundle.subject_code}</div>
                        </td>
                        <td>{activeTab === 'moderation' ? (modStatus?.sample_count || '—') : totalToGrade} sheets</td>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                            <div style={{ flex: 1, background: 'var(--border-color)', height: '6px', borderRadius: '3px', overflow: 'hidden' }}>
                              <div style={{ background: bundleGraded === totalToGrade ? 'var(--color-success)' : 'var(--color-primary)', height: '100%', width: `${totalToGrade > 0 ? (bundleGraded / totalToGrade) * 100 : 0}%` }}></div>
                            </div>
                            <span style={{ fontSize: '0.8rem', fontWeight: 500, color: 'var(--text-secondary)' }}>{bundleGraded}/{totalToGrade}</span>
                          </div>
                        </td>
                        <td>
                          <button className="btn btn-secondary btn-sm" onClick={(e) => { e.stopPropagation(); toggleBundle(bundle.id) }}>
                            {expandedBundle === bundle.id ? 'Close' : 'View Sheets'}
                          </button>
                        </td>
                      </tr>

                      {/* Expanded Sheets View */}
                      {expandedBundle === bundle.id && (
                        <tr>
                          <td colSpan="5" style={{ padding: 0 }}>
                            <div style={{ background: 'var(--background-primary)', borderBottom: '1px solid var(--border-color)', padding: '1.5rem', boxShadow: 'inset 0 4px 6px -4px rgba(0,0,0,0.1)' }}>

                              {/* Moderation banner (assessment tab only) */}
                              {activeTab === 'assessment' && bundle.moderation_assignment && getModerationBanner(bundle.id)}

                              {/* Critical Assessment section (assessment tab only) */}
                              {activeTab === 'assessment' && bundle.moderation_assignment && modStatus?.assignment?.moderation_passed && (() => {
                                const cs = critStatuses[bundle.id]
                                const allCompleted = bundleSheets.length > 0 && bundleSheets.every(s => s.status === 'completed')
                                const triggered = cs?.triggered
                                const passed = cs?.passed
                                const highCount = cs?.high_score_count || 0
                                const modVerified = cs?.moderator_verified || 0
                                const allVerified = highCount > 0 && modVerified >= highCount

                                if (passed) {
                                  return (
                                    <div className="mod-banner mod-banner-success" style={{ marginTop: '0.5rem' }}>
                                      🟢 Critical Assessment passed. All {highCount} high-score papers verified.
                                    </div>
                                  )
                                }

                                return (
                                  <div style={{ marginTop: '0.5rem', marginBottom: '0.5rem' }}>
                                    {!triggered && allCompleted && (
                                      <button
                                        className="btn btn-primary btn-sm"
                                        onClick={(e) => { e.stopPropagation(); handleTriggerCritical(bundle.id) }}
                                        disabled={triggeringCrit === bundle.id}
                                        style={{ background: '#D97706', borderColor: '#D97706' }}
                                      >
                                        {triggeringCrit === bundle.id ? '⏳ Checking...' : '⚡ Critical Assessment'}
                                      </button>
                                    )}
                                    {triggered && highCount === 0 && (
                                      <div className="mod-banner mod-banner-success" style={{ marginTop: '0.5rem' }}>
                                        ✅ No high-score papers found. Bundle ready for submission.
                                      </div>
                                    )}
                                    {triggered && highCount > 0 && (
                                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                                        <div className="mod-banner mod-banner-warning">
                                          ⚡ Critical Assessment: {modVerified}/{highCount} high-score papers verified by moderator.
                                          {!allVerified && ' Waiting for moderator.'}
                                        </div>
                                        {allVerified && (
                                          <button
                                            className="btn btn-primary btn-sm"
                                            onClick={(e) => { e.stopPropagation(); handleCriticalComparison(bundle.id) }}
                                            disabled={critComparing === bundle.id}
                                            style={{ background: '#D97706', borderColor: '#D97706' }}
                                          >
                                            {critComparing === bundle.id ? '⏳ Comparing...' : '📊 Request Critical Comparison'}
                                          </button>
                                        )}
                                        {critResult?.status === 'BLOCKED' && (
                                          <span style={{ fontSize: '0.85rem', color: 'var(--color-warning)' }}>{critResult.message}</span>
                                        )}
                                        {critResult?.papers && (
                                          <div style={{ marginTop: '0.5rem' }}>
                                            {critResult.papers.map(p => (
                                              <div key={p.paper_id} style={{
                                                padding: '0.5rem 0.75rem', marginBottom: '0.25rem',
                                                borderRadius: '6px', fontSize: '0.85rem',
                                                background: p.status === 'PASSED' ? 'rgba(34,197,94,0.1)' : 'rgba(239,68,68,0.1)',
                                                border: `1px solid ${p.status === 'PASSED' ? 'rgba(34,197,94,0.3)' : 'rgba(239,68,68,0.3)'}`,
                                              }}>
                                                <span style={{ fontFamily: 'monospace', fontWeight: 600 }}>{p.token}</span>
                                                {' — '}
                                                <span>Assessor: {p.assessor_total}, Moderator: {p.moderator_total}</span>
                                                {' '}
                                                <span style={{ fontWeight: 600 }}>{p.status === 'PASSED' ? '✅ Match' : '❌ Mismatch'}</span>
                                                {p.status === 'FAILED' && (
                                                  <button
                                                    className="btn btn-danger btn-sm"
                                                    style={{ marginLeft: '0.5rem', padding: '2px 8px', fontSize: '0.75rem' }}
                                                    onClick={(e) => { e.stopPropagation(); navigate(`/teacher/evaluate/${p.paper_id}`, {
                                                      state: { subjectCode: bundle.subject_code, role: 'assessor', assessmentType: 'correction', isCompleted: true }
                                                    })}}
                                                  >Correct Marks</button>
                                                )}
                                              </div>
                                            ))}
                                          </div>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                )
                              })()}

                              {/* Request Comparison button */}
                              {activeTab === 'assessment' && bundle.moderation_assignment && modStatus && !modStatus.assignment?.moderation_passed && (() => {
                                const assessorDone = modStatus.assessor_evaluated || 0
                                const sampleTotal = modStatus.sample_count || 0
                                const assessorReady = assessorDone >= sampleTotal && sampleTotal > 0
                                const moderatorDone = modStatus.moderator_evaluated || 0
                                const moderatorReady = moderatorDone >= sampleTotal

                                return (
                                  <div style={{ marginBottom: '1rem', display: 'flex', gap: '0.75rem', alignItems: 'center', flexWrap: 'wrap' }}>
                                    {assessorReady && moderatorReady ? (
                                      <button
                                        className="btn btn-primary btn-sm"
                                        onClick={() => handleRequestComparison(bundle.id)}
                                        disabled={comparingBundle === bundle.id}
                                      >
                                        {comparingBundle === bundle.id ? '⏳ Comparing...' : '📊 Request Comparison'}
                                      </button>
                                    ) : !assessorReady ? (
                                      <span style={{ fontSize: '0.85rem', color: 'var(--color-info)', fontWeight: 500 }}>
                                        📝 Evaluate {sampleTotal - assessorDone} more sample paper{sampleTotal - assessorDone > 1 ? 's' : ''} to enable comparison
                                      </span>
                                    ) : (
                                      <button
                                        className="btn btn-primary btn-sm"
                                        onClick={() => handleRequestComparison(bundle.id)}
                                        disabled={comparingBundle === bundle.id}
                                      >
                                        {comparingBundle === bundle.id ? '⏳ Comparing...' : '📊 Request Comparison'}
                                      </button>
                                    )}
                                    {comparisonResult?.status === 'BLOCKED' && (
                                      <span style={{ fontSize: '0.85rem', color: 'var(--color-warning)' }}>
                                        {comparisonResult.message}
                                      </span>
                                    )}
                                  </div>
                                )
                              })()}

                              <h4 style={{ fontSize: '0.9rem', color: 'var(--text-muted)', marginBottom: '1rem', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                                {activeTab === 'moderation' ? 'Moderation Papers' : 'Answer Sheets'}
                              </h4>

                              {/* High-Score Verification section for moderator tab */}
                              {activeTab === 'moderation' && (() => {
                                const cs = critStatuses[bundle.id]
                                if (!cs?.triggered || cs.high_score_count === 0) return null
                                const highScorePapers = cs.papers || []
                                return (
                                  <div style={{ marginBottom: '1.5rem' }}>
                                    <h4 style={{ fontSize: '0.9rem', color: '#D97706', marginBottom: '0.75rem', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                                      ⚡ High-Score Verification ({cs.moderator_verified}/{cs.high_score_count})
                                    </h4>
                                    <table style={{ margin: 0, background: 'var(--background-secondary)', borderRadius: '8px', overflow: 'hidden', marginBottom: '1rem' }}>
                                      <thead>
                                        <tr style={{ background: 'rgba(217,119,6,0.1)' }}>
                                          <th style={{ padding: '0.75rem 1rem' }}>Token</th>
                                          <th style={{ padding: '0.75rem 1rem' }}>Assessor Total</th>
                                          <th style={{ padding: '0.75rem 1rem' }}>Status</th>
                                          <th style={{ padding: '0.75rem 1rem', textAlign: 'right' }}>Action</th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {highScorePapers.map(p => (
                                          <tr key={p.paper_id}>
                                            <td style={{ padding: '0.75rem 1rem', fontFamily: 'monospace', fontWeight: 600 }}>{p.token}</td>
                                            <td style={{ padding: '0.75rem 1rem' }}>{p.assessor_total}</td>
                                            <td style={{ padding: '0.75rem 1rem' }}>
                                              {p.moderator_verified
                                                ? <span className="badge badge-completed">Verified ✓</span>
                                                : <span className="badge badge-assigned">Pending</span>}
                                            </td>
                                            <td style={{ padding: '0.75rem 1rem', textAlign: 'right' }}>
                                              <button
                                                className="btn btn-primary btn-sm"
                                                style={p.moderator_verified ? {} : { background: '#D97706', borderColor: '#D97706' }}
                                                onClick={() => navigate(`/teacher/evaluate/${p.paper_id}`, {
                                                  state: { subjectCode: bundle.subject_code, role: 'moderator', assessmentType: 'high_score', isCompleted: p.moderator_verified }
                                                })}
                                              >
                                                {p.moderator_verified ? 'View Details' : 'Verify'}
                                              </button>
                                            </td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </div>
                                )
                              })()}

                              {(() => {
                                let displaySheets = [...bundleSheets]
                                // For moderation tab, only show moderation samples
                                if (activeTab === 'moderation' && modStatus) {
                                  const sampleIds = modStatus.sample_sheet_ids || []
                                  displaySheets = displaySheets.filter(s => sampleIds.includes(s.id))
                                }
                                // For assessment tab, sort moderation papers to the top
                                if (activeTab === 'assessment' && modStatus) {
                                  const sampleIds = modStatus.sample_sheet_ids || []
                                  displaySheets.sort((a, b) => {
                                    const aIsSample = sampleIds.includes(a.id) ? 0 : 1
                                    const bIsSample = sampleIds.includes(b.id) ? 0 : 1
                                    return aIsSample - bIsSample
                                  })
                                }

                                if (displaySheets.length === 0) {
                                  return <div style={{ color: 'var(--text-muted)', fontSize: '0.9rem' }}>No sheets found.</div>
                                }

                                return (
                                  <table style={{ margin: 0, background: 'var(--background-secondary)', borderRadius: '8px', overflow: 'hidden' }}>
                                    <thead>
                                      <tr style={{ background: 'var(--border-color)' }}>
                                        <th style={{ padding: '0.75rem 1rem' }}>S.No. & Barcode</th>
                                        <th style={{ padding: '0.75rem 1rem' }}>Status</th>
                                        {activeTab === 'assessment' && bundle.moderation_assignment && (
                                          <th style={{ padding: '0.75rem 1rem' }}>Moderation</th>
                                        )}
                                        <th style={{ padding: '0.75rem 1rem', textAlign: 'right' }}>Action</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {displaySheets.map((sheet, idx) => {
                                        const modState = activeTab === 'assessment' && bundle.moderation_assignment
                                          ? getPaperModerationState(sheet, modStatus)
                                          : null
                                        const isLocked = modState?.state === 'LOCKED'
                                        const isFailed = modState?.state === 'FAILED'
                                        const paperComparison = modStatus?.papers?.find(p => p.paper_id === sheet.id)

                                        // For moderation tab: check if moderator has evaluated this sheet
                                        const modEvalIds = modStatus?.moderator_evaluated_sheet_ids || []
                                        const isModeratorEvaluated = activeTab === 'moderation' && modEvalIds.includes(sheet.id)

                                        return (
                                          <React.Fragment key={sheet.id}>
                                            <tr style={{ opacity: isLocked ? 0.5 : 1 }}>
                                              <td style={{ padding: '0.75rem 1rem' }}>
                                                <span style={{ color: 'var(--text-muted)', marginRight: '0.5rem' }}>#{idx + 1}</span>
                                                <span style={{ fontWeight: 600, fontFamily: 'monospace' }}>{sheet.token}</span>
                                                <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginLeft: '0.5rem' }}>(v{sheet.pdf_version})</span>
                                              </td>
                                              <td style={{ padding: '0.75rem 1rem' }}>
                                                {activeTab === 'moderation' ? (
                                                  isModeratorEvaluated
                                                    ? <span className="badge badge-completed">Evaluated</span>
                                                    : <span className="badge badge-assigned">Pending</span>
                                                ) : (
                                                  <StatusBadge status={sheet.status} />
                                                )}
                                              </td>
                                              {activeTab === 'assessment' && bundle.moderation_assignment && (
                                                <td style={{ padding: '0.75rem 1rem' }}>
                                                  {modState ? (
                                                    <span className={`mod-state-badge ${modState.cls}`}>
                                                      {modState.icon} {modState.label}
                                                    </span>
                                                  ) : '—'}
                                                </td>
                                              )}
                                              <td style={{ padding: '0.75rem 1rem', textAlign: 'right' }}>
                                                {isLocked ? (
                                                  <span style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>🔒 Locked</span>
                                                ) : isFailed ? (
                                                  <button
                                                    className="btn btn-danger btn-sm"
                                                    onClick={() => setExpandedPaper(expandedPaper === sheet.id ? null : sheet.id)}
                                                  >
                                                    {expandedPaper === sheet.id ? 'Hide Details' : 'View Comparison'}
                                                  </button>
                                                ) : (
                                                  <button
                                                    className="btn btn-primary btn-sm"
                                                    onClick={() => handleEvaluateClick(sheet, displaySheets, bundle.subject_code, activeTab === 'moderation' ? 'moderator' : 'assessor', activeTab === 'moderation' ? isModeratorEvaluated : sheet.status === 'completed')}
                                                  >
                                                    {(activeTab === 'moderation' ? isModeratorEvaluated : sheet.status === 'completed') ? 'View Details' : 'Evaluate Paper'}
                                                  </button>
                                                )}
                                              </td>
                                            </tr>

                                            {/* Inline comparison panel for failed papers */}
                                            {isFailed && expandedPaper === sheet.id && paperComparison && (
                                              <tr>
                                                <td colSpan={bundle.moderation_assignment ? 4 : 3} style={{ padding: 0 }}>
                                                  <div className="comparison-panel">
                                                    <h5 style={{ marginBottom: '0.75rem', fontSize: '0.9rem' }}>📊 Mark Comparison</h5>
                                                    <table className="comparison-table">
                                                      <thead>
                                                        <tr>
                                                          <th>Question</th>
                                                          <th>Assessor</th>
                                                          <th>Moderator</th>
                                                        </tr>
                                                      </thead>
                                                      <tbody>
                                                        {paperComparison.question_comparison?.map((qc, i) => (
                                                          <tr key={i} className={qc.assessor !== qc.moderator ? 'comparison-mismatch' : ''}>
                                                            <td>{qc.question}</td>
                                                            <td>{qc.assessor}</td>
                                                            <td>{qc.moderator}</td>
                                                          </tr>
                                                        ))}
                                                      </tbody>
                                                      <tfoot>
                                                        <tr style={{ fontWeight: 700 }}>
                                                          <td>Total</td>
                                                          <td>{paperComparison.assessor_total}</td>
                                                          <td>{paperComparison.moderator_total}</td>
                                                        </tr>
                                                        <tr>
                                                          <td colSpan={3} style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                                                            Allowed difference: ±{paperComparison.allowed_difference}
                                                            <br />
                                                            Total reflects the best valid combination based on attempt rules.
                                                          </td>
                                                        </tr>
                                                      </tfoot>
                                                    </table>
                                                    <button
                                                      className="btn btn-primary"
                                                      style={{ marginTop: '0.75rem', width: '100%' }}
                                                      onClick={() => handleEvaluateClick(sheet, displaySheets, bundle.subject_code, 'assessor', sheet.status === 'completed')}
                                                    >
                                                      🔄 Reopen Evaluation
                                                    </button>
                                                  </div>
                                                </td>
                                              </tr>
                                            )}
                                          </React.Fragment>
                                        )
                                      })}
                                    </tbody>
                                  </table>
                                )
                              })()}
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  )
                })}
                {allBundles.length === 0 && (
                  <tr>
                    <td colSpan={5} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '3rem' }}>
                      {activeTab === 'moderation'
                        ? 'No moderation bundles assigned to you.'
                        : 'No bundles have been assigned to you yet.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Password Change Modal */}
      {showPasswordModal && (
        <div className="modal-backdrop" onClick={() => !location.state?.mustChangePassword && setShowPasswordModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Change Password</h2>
              {!location.state?.mustChangePassword && (
                <button className="btn btn-ghost btn-sm" onClick={() => setShowPasswordModal(false)}>✕</button>
              )}
            </div>
            <form onSubmit={handlePasswordChange}>
              <div className="form-group">
                <label className="form-label">Current Password</label>
                <input type="password" className="form-input" value={oldPwd} onChange={(e) => setOldPwd(e.target.value)} required />
              </div>
              <div className="form-group">
                <label className="form-label">New Password</label>
                <input type="password" className="form-input" value={newPwd} onChange={(e) => setNewPwd(e.target.value)} required minLength={8} />
              </div>
              {pwdMessage.text && (
                <div className={`toast ${pwdMessage.type === 'error' ? 'toast-error' : 'toast-success'}`} style={{ marginBottom: '1rem' }}>
                  {pwdMessage.text}
                </div>
              )}
              <div className="modal-footer">
                <button type="submit" className="btn btn-primary" disabled={pwdLoading}>
                  {pwdLoading ? <LoadingSpinner size={16} /> : 'Update Password'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Marking Technique Modal */}
      {showMarkingModal && (
        <div className="modal-backdrop" onClick={() => !savingMethod && setShowMarkingModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '460px' }}>
            <div className="modal-header">
              <h2>Marking Technique</h2>
              {!savingMethod && (
                <button className="btn btn-ghost btn-sm" onClick={() => setShowMarkingModal(false)}>✕</button>
              )}
            </div>

            <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem', marginBottom: '1.1rem' }}>
              Choose once. This technique will be used for every exam paper automatically.
            </p>

            {[
              {
                value: 'increment',
                icon: '➕',
                title: 'Increment',
                desc: 'First click places 0; each further click adds 0.5. Right-click a sticker to subtract 0.5.',
              },
              {
                value: 'quickmark',
                icon: '⚡',
                title: 'Quick Mark',
                desc: 'Pick a mark value from the quick-mark palette and stamp it on the page.',
              },
            ].map((opt) => {
              const active = selectedMethod === opt.value
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setSelectedMethod(opt.value)}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: '0.85rem',
                    width: '100%',
                    textAlign: 'left',
                    padding: '0.9rem 1rem',
                    marginBottom: '0.75rem',
                    background: active ? 'rgba(99, 102, 241, 0.12)' : 'transparent',
                    border: `2px solid ${active ? 'var(--color-primary)' : 'var(--border-color)'}`,
                    borderRadius: 'var(--radius-lg)',
                    color: 'var(--text-primary)',
                    cursor: 'pointer',
                  }}
                >
                  <span style={{ fontSize: '1.25rem', lineHeight: 1 }}>{opt.icon}</span>
                  <span style={{ flex: 1 }}>
                    <span style={{ display: 'block', fontWeight: 700, marginBottom: '0.2rem' }}>{opt.title}</span>
                    <span style={{ display: 'block', fontSize: '0.82rem', color: 'var(--text-secondary)', lineHeight: 1.4 }}>{opt.desc}</span>
                  </span>
                  <span style={{ fontSize: '1rem', color: active ? 'var(--color-primary)' : 'var(--text-muted)' }}>
                    {active ? '●' : '○'}
                  </span>
                </button>
              )
            })}

            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => setShowMarkingModal(false)} disabled={savingMethod}>
                Cancel
              </button>
              <button className="btn btn-primary" onClick={handleSaveMarkingMethod} disabled={savingMethod}>
                {savingMethod ? <LoadingSpinner size={16} /> : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

export default TeacherDashboard
