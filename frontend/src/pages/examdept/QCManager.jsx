import React, { useState, useEffect, useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import { getQCPapers } from '../../api/evaluations'
import LoadingSpinner from '../../components/LoadingSpinner'

export default function QCManager() {
  const navigate = useNavigate()

  const [papers, setPapers] = useState([])
  const [loading, setLoading] = useState(true)
  const [statusFilter, setStatusFilter] = useState('all')
  const [search, setSearch] = useState('')
  const [expandedBundleId, setExpandedBundleId] = useState(null)
  const [toast, setToast] = useState({ type: '', text: '' })

  const showToast = (type, text) => {
    setToast({ type, text })
    setTimeout(() => setToast({ type: '', text: '' }), 4500)
  }

  const fetchPapers = async () => {
    setLoading(true)
    try {
      const res = await getQCPapers()
      setPapers(res.data.results || [])
    } catch {
      showToast('error', 'Failed to load submitted papers.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { fetchPapers() }, [])

  // Group all papers by bundle first for accurate stats & tab counts
  const allBundles = useMemo(() => {
    const byBundle = {}
    for (const p of papers) {
      if (!byBundle[p.bundle_id]) {
        byBundle[p.bundle_id] = {
          bundle_id: p.bundle_id,
          bundle_number: p.bundle_number,
          subject_code: p.subject_code,
          subject_name: p.subject_name,
          assessors: new Set(),
          papers: [],
          activeFlags: 0,
          resolvedFlags: 0,
        }
      }
      const b = byBundle[p.bundle_id]
      if (p.assessor_name) b.assessors.add(p.assessor_name)
      b.papers.push(p)
      b.activeFlags += p.active_flag_count || 0
      b.resolvedFlags += p.resolved_flag_count || 0
    }
    return Object.values(byBundle).map((b) => ({
      ...b,
      assessorNames: Array.from(b.assessors).join(', ') || '—',
    }))
  }, [papers])

  const filteredBundles = useMemo(() => {
    const q = search.trim().toLowerCase()
    return allBundles.filter((b) => {
      if (statusFilter === 'flagged' && b.activeFlags === 0) return false
      if (statusFilter === 'correction_submitted' && (b.activeFlags > 0 || b.resolvedFlags === 0)) return false
      if (!q) return true
      const bundleMatches =
        String(b.bundle_number || '').toLowerCase().includes(q) ||
        String(b.subject_code || '').toLowerCase().includes(q) ||
        String(b.subject_name || '').toLowerCase().includes(q) ||
        String(b.assessorNames || '').toLowerCase().includes(q)
      const paperMatches = b.papers.some((p) => String(p.token || '').toLowerCase().includes(q))
      return bundleMatches || paperMatches
    })
  }, [allBundles, statusFilter, search])

  const stats = useMemo(() => ({
    total_bundles: allBundles.length,
    total_papers: papers.length,
    flagged: allBundles.filter((b) => b.activeFlags > 0).length,
    corrected: allBundles.filter((b) => b.activeFlags === 0 && b.resolvedFlags > 0).length,
  }), [allBundles, papers])

  return (
    <div className="page-container fade-in">
      {toast.text && (
        <div className={`toast toast-${toast.type === 'error' ? 'error' : 'success'}`} style={{ marginBottom: '1.5rem' }}>
          {toast.text}
        </div>
      )}

      {/* Header — matches TeacherDashboard */}
      <div className="page-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '1rem', flexWrap: 'wrap' }}>
        <div>
          <h1>Quality Check (QC)</h1>
          <p>Inspect submitted bundles and flag specific questions for assessor correction</p>
        </div>
        <input
          type="text"
          className="form-input"
          placeholder="Search bundle, token, subject, assessor..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{ width: '280px' }}
        />
      </div>

      {/* Stat Cards — matches TeacherDashboard */}
      <div className="grid-4" style={{ marginBottom: '2rem' }}>
        <div className="card stat-card">
          <div className="stat-value" style={{ color: 'var(--color-primary-light)' }}>{stats.total_bundles}</div>
          <div className="stat-label">Submitted Bundles</div>
        </div>
        <div className="card stat-card">
          <div className="stat-value" style={{ color: 'var(--color-info)' }}>{stats.total_papers}</div>
          <div className="stat-label">Submitted Papers</div>
        </div>
        <div className="card stat-card">
          <div className="stat-value" style={{ color: 'var(--color-danger)' }}>{stats.flagged}</div>
          <div className="stat-label">Bundles Flagged</div>
        </div>
        <div className="card stat-card">
          <div className="stat-value" style={{ color: 'var(--color-success)' }}>{stats.corrected}</div>
          <div className="stat-label">Corrections Submitted</div>
        </div>
      </div>

      {/* Tabs — matches TeacherDashboard .mod-tabs */}
      <div className="mod-tabs" style={{ marginBottom: '1rem' }}>
        <button
          className={`mod-tab ${statusFilter === 'all' ? 'mod-tab-active' : ''}`}
          onClick={() => { setStatusFilter('all'); setExpandedBundleId(null) }}
        >
          📦 All Bundles
          {allBundles.length > 0 && <span className="mod-tab-count">{allBundles.length}</span>}
        </button>
        <button
          className={`mod-tab ${statusFilter === 'flagged' ? 'mod-tab-active' : ''}`}
          onClick={() => { setStatusFilter('flagged'); setExpandedBundleId(null) }}
        >
          🚩 Flagged for Correction
          {stats.flagged > 0 && <span className="mod-tab-count">{stats.flagged}</span>}
        </button>
        <button
          className={`mod-tab ${statusFilter === 'correction_submitted' ? 'mod-tab-active' : ''}`}
          onClick={() => { setStatusFilter('correction_submitted'); setExpandedBundleId(null) }}
        >
          ✅ Correction Submitted
          {stats.corrected > 0 && <span className="mod-tab-count">{stats.corrected}</span>}
        </button>
      </div>

      {/* Bundles Table — matches TeacherDashboard */}
      {loading ? (
        <LoadingSpinner message="Loading submitted bundles..." />
      ) : (
        <div className="table-container" style={{ borderRadius: '12px', border: '1px solid var(--border-color)' }}>
          {filteredBundles.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '3rem 1.5rem', color: 'var(--text-muted)' }}>
              No submitted bundles match your filter.
            </div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Bundle #</th>
                  <th>Subject</th>
                  <th>Assessor</th>
                  <th>Submitted Papers</th>
                  <th>QC Status</th>
                  <th style={{ textAlign: 'right' }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredBundles.map((bundle) => {
                  const isExpanded = expandedBundleId === bundle.bundle_id
                  return (
                    <React.Fragment key={bundle.bundle_id}>
                      <tr
                        style={{ cursor: 'pointer' }}
                        onClick={() => setExpandedBundleId(isExpanded ? null : bundle.bundle_id)}
                      >
                        <td style={{ fontWeight: 700 }}>#{bundle.bundle_number}</td>
                        <td>
                          <div style={{ fontWeight: 500 }}>{bundle.subject_name}</div>
                          <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{bundle.subject_code}</div>
                        </td>
                        <td>{bundle.assessorNames}</td>
                        <td>{bundle.papers.length} paper{bundle.papers.length === 1 ? '' : 's'}</td>
                        <td>
                          {bundle.activeFlags > 0 ? (
                            <span className="badge badge-flagged">
                              Flagged for correction ({bundle.activeFlags})
                            </span>
                          ) : bundle.resolvedFlags > 0 ? (
                            <span className="badge badge-completed">
                              Correction submitted ({bundle.resolvedFlags})
                            </span>
                          ) : (
                            <span style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>No flags</span>
                          )}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <button
                            className={`btn btn-sm ${isExpanded ? 'btn-primary' : 'btn-secondary'}`}
                            onClick={(e) => {
                              e.stopPropagation()
                              setExpandedBundleId(isExpanded ? null : bundle.bundle_id)
                            }}
                          >
                            {isExpanded ? 'Hide Papers' : 'View Papers'}
                          </button>
                        </td>
                      </tr>

                      {isExpanded && (
                        <tr>
                          <td colSpan={6} style={{ padding: '1.25rem 1.5rem', background: 'var(--bg-primary)' }}>
                            <table style={{ margin: 0, background: 'var(--background-secondary)', borderRadius: '8px', overflow: 'hidden' }}>
                              <thead>
                                <tr style={{ background: 'var(--border-color)' }}>
                                  <th style={{ padding: '0.75rem 1rem' }}>S.No. & Paper Token</th>
                                  <th style={{ padding: '0.75rem 1rem' }}>Assessor</th>
                                  <th style={{ padding: '0.75rem 1rem' }}>Total Marks</th>
                                  <th style={{ padding: '0.75rem 1rem' }}>Version</th>
                                  <th style={{ padding: '0.75rem 1rem' }}>QC Status</th>
                                  <th style={{ padding: '0.75rem 1rem', textAlign: 'right' }}>Action</th>
                                </tr>
                              </thead>
                              <tbody>
                                {bundle.papers.map((p, idx) => (
                                  <tr key={p.sheet_id}>
                                    <td style={{ padding: '0.75rem 1rem', fontWeight: 600 }}>
                                      <span style={{ color: 'var(--text-muted)', marginRight: '0.6rem' }}>{idx + 1}.</span>
                                      <code>{p.token}</code>
                                    </td>
                                    <td style={{ padding: '0.75rem 1rem' }}>{p.assessor_name}</td>
                                    <td style={{ padding: '0.75rem 1rem', fontWeight: 700 }}>{p.total_marks}</td>
                                    <td style={{ padding: '0.75rem 1rem' }}>v{p.version}</td>
                                    <td style={{ padding: '0.75rem 1rem' }}>
                                      {p.active_flag_count > 0 ? (
                                        <span className="badge badge-flagged">
                                          Flagged ({p.active_flag_count})
                                        </span>
                                      ) : p.resolved_flag_count > 0 ? (
                                        <span className="badge badge-completed">
                                          Corrected ({p.resolved_flag_count})
                                        </span>
                                      ) : (
                                        <span style={{ color: 'var(--text-muted)', fontSize: '0.84rem' }}>—</span>
                                      )}
                                    </td>
                                    <td style={{ padding: '0.75rem 1rem', textAlign: 'right' }}>
                                      <button
                                        className="btn btn-secondary btn-sm"
                                        onClick={() => navigate(`/exam/qc/${p.sheet_id}`)}
                                      >
                                        Review & Flag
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
          )}
        </div>
      )}
    </div>
  )
}
