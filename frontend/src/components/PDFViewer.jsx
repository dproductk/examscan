import { useState, useRef, useCallback, useMemo, useEffect } from 'react'
import { Document, Page, pdfjs } from 'react-pdf'
import 'react-pdf/dist/esm/Page/AnnotationLayer.css'
import 'react-pdf/dist/esm/Page/TextLayer.css'
import LoadingSpinner from './LoadingSpinner'
import MarkBadge from './MarkBadge'
import PlacedSticker from './PlacedSticker'
import QuickMarkGrid from './QuickMarkGrid'

// Set up PDF.js worker
pdfjs.GlobalWorkerOptions.workerSrc = `//unpkg.com/pdfjs-dist@${pdfjs.version}/build/pdf.worker.min.js`

/**
 * PDFViewer
 *
 * Props (new click-to-mark mode):
 *   url, token, readOnly              — unchanged
 *   placements           object       — { [key]: { value, page, xPercent, yPercent } }
 *   activeQuestionId     string|null
 *   allQuestions         array        — [{ key, shortLabel, ... }]
 *   onPdfClick           fn(page, xPct, yPct)
 *   onStickerMove        fn(key, x, y)
 *   onStickerRemove      fn(key)
 *   onStickerClick       fn(key)
 *   onStickerIncrement   fn(key)
 *   onStickerDecrement   fn(key)
 *   onVisiblePageChange  fn(pageNumber)
 *   isQuickMark          bool
 *   excludedPartIds      Set
 *   isSubmitted          bool
 *   quickMarkState       object|null
 *   blankPages           array        — sorted 1-indexed page numbers tagged blank
 *   onToggleBlankPage    fn(pageNumber)
 *   onBlankPageBlocked   fn(pageNumber) — called when clicking on a blank page to mark
 *
 * Legacy props (readOnly / old mode):
 *   markPositions, onBadgePositionChange, onBadgeRemove
 */
function PDFViewer({
  url, token, readOnly,
  // Click-to-mark props
  placements = {}, activeQuestionId, allQuestions = [],
  onPdfClick, onStickerMove, onStickerRemove, onStickerClick,
  onStickerIncrement, onStickerDecrement,
  onVisiblePageChange, showNoQHint,
  // Quick Mark & submission status
  isQuickMark = false,
  excludedPartIds = new Set(),
  isSubmitted = false,
  quickMarkState = null,
  // Blank page tagging
  blankPages = [],
  onToggleBlankPage,
  onBlankPageBlocked,
  readOnlyHint = 'read-only — click Re-Evaluate to edit',
  // Legacy props for readOnly badge rendering
  markPositions = {}, onBadgePositionChange, onBadgeRemove,
}) {
  const [numPages, setNumPages] = useState(null)
  const [scale, setScale]       = useState(1.0)
  const [error, setError]       = useState(null)

  // Memoize file object — prevents react-pdf from reloading the PDF whenever
  // the parent re-renders due to markPositions state changes during drag.
  const fileObj = useMemo(() => ({
    url,
    httpHeaders: token ? { Authorization: `Bearer ${token}` } : {},
  }), [url, token])

  // Map of pageNumber → DOM element for cross-page drag hit-testing
  const pageRefs = useRef({})

  // Track intersection ratios per page to find the most-visible page
  const intersectionRatios = useRef({})
  const observerRef        = useRef(null)

  // Set up IntersectionObserver once pages are rendered
  const setupObserver = useCallback(() => {
    if (observerRef.current) observerRef.current.disconnect()

    observerRef.current = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          const pageNum = parseInt(entry.target.dataset.pageNumber)
          if (!isNaN(pageNum)) {
            intersectionRatios.current[pageNum] = entry.intersectionRatio
          }
        })

        // Find page with highest visible ratio
        let bestPage  = 1
        let bestRatio = -1
        Object.entries(intersectionRatios.current).forEach(([pg, ratio]) => {
          if (ratio > bestRatio) {
            bestRatio = ratio
            bestPage  = parseInt(pg)
          }
        })

        if (onVisiblePageChange) onVisiblePageChange(bestPage)
      },
      { threshold: [0, 0.1, 0.25, 0.5, 0.75, 1.0] }
    )

    // Observe all page wrappers that have been mounted
    Object.values(pageRefs.current).forEach((el) => {
      if (el) observerRef.current.observe(el)
    })
  }, [onVisiblePageChange])

  // Re-run observer setup when numPages or scale changes (pages re-render)
  useEffect(() => {
    if (!numPages) return
    // Small delay to let react-pdf finish rendering pages
    const timer = setTimeout(setupObserver, 300)
    return () => {
      clearTimeout(timer)
      observerRef.current?.disconnect()
    }
  }, [numPages, scale, setupObserver])

  const onDocumentLoadSuccess = ({ numPages }) => {
    setNumPages(numPages)
    setError(null)
  }

  const onDocumentLoadError = (err) => {
    setError('Failed to load PDF. Please try again.')
    console.error('PDF load error:', err)
  }

  const zoomIn  = () => setScale((prev) => Math.min(prev + 0.2, 3))
  const zoomOut = () => setScale((prev) => Math.max(prev - 0.2, 0.5))

  /**
   * Given a pointer position (clientX, clientY), find which page wrapper it is
   * over and return { page, xPercent, yPercent } — or null if not over any page.
   * Passed to every MarkBadge to enable cross-page dragging.
   */
  const getPageAtPoint = useCallback((clientX, clientY) => {
    for (const [pageNumStr, el] of Object.entries(pageRefs.current)) {
      if (!el) continue
      const rect = el.getBoundingClientRect()
      if (
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top  &&
        clientY <= rect.bottom
      ) {
        const xPercent = ((clientX - rect.left)  / rect.width)  * 100
        const yPercent = ((clientY - rect.top)   / rect.height) * 100
        return {
          page:     parseInt(pageNumStr),
          xPercent: Math.min(96, Math.max(4, xPercent)),
          yPercent: Math.min(95, Math.max(4, yPercent)),
        }
      }
    }
    return null
  }, [])

  const badgeCount = Object.keys(placements).length || (readOnly ? Object.keys(markPositions).length : 0)
  const useNewMode = true
  const blankPageSet = useMemo(() => new Set(blankPages || []), [blankPages])

  return (
    <div id="pdf-viewer" style={{ height: '100%', display: 'flex', flexDirection: 'column', position: 'relative' }}>
      {/* Toolbar */}
      <div
        style={{
          display:        'flex',
          alignItems:     'center',
          justifyContent: 'space-between',
          padding:        '0.5rem 1rem',
          background:     'var(--bg-secondary)',
          borderBottom:   '1px solid var(--border-color)',
          borderRadius:   'var(--radius-md) var(--radius-md) 0 0',
          flexShrink:     0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
          <span style={{ fontSize: 'var(--font-size-sm)', color: 'var(--text-muted)' }}>
            {numPages ? `${numPages} page${numPages > 1 ? 's' : ''}` : 'Loading...'}
          </span>
          {blankPageSet.size > 0 && (
            <span
              style={{
                fontSize: '11px',
                fontWeight: 600,
                padding: '2px 8px',
                borderRadius: '999px',
                background: '#FEF3C7',
                border: '1px solid #F59E0B',
                color: '#92400E',
              }}
            >
              Blank: p. {Array.from(blankPageSet).sort((a, b) => a - b).join(', ')}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', gap: '0.5rem' }}>
          <button className="btn btn-ghost btn-sm" onClick={zoomOut} id="pdf-zoom-out">−</button>
          <span style={{ fontSize: 'var(--font-size-sm)', color: 'var(--text-secondary)', minWidth: '3rem', textAlign: 'center' }}>
            {Math.round(scale * 100)}%
          </span>
          <button className="btn btn-ghost btn-sm" onClick={zoomIn} id="pdf-zoom-in">+</button>
        </div>
      </div>

      {/* Badge hint bar (readOnly mode only) */}
      {readOnly && badgeCount > 0 && (
        <div style={{
          background: '#F0FFF4',
          border: '1px solid #9AE6B4',
          borderTop: 'none',
          padding: '5px 14px',
          fontSize: '12px',
          color: '#276749',
          display: 'flex',
          alignItems: 'center',
          gap: '6px',
          flexShrink: 0,
        }}>
          <span>🟢</span>
          <span>
            <strong>{badgeCount}</strong> mark badge{badgeCount > 1 ? 's' : ''} placed
            {readOnlyHint ? <>&nbsp;·&nbsp; <strong>{readOnlyHint}</strong></> : null}
          </span>
        </div>
      )}

      {/* PDF Content */}
      <div
        style={{
          flex:           1,
          overflow:       'auto',
          padding:        '1rem',
          display:        'flex',
          flexDirection:  'column',
          alignItems:     'center',
          gap:            '1rem',
        }}
      >
        {error ? (
          <div className="toast toast-error">{error}</div>
        ) : (
          <Document
            file={fileObj}
            onLoadSuccess={onDocumentLoadSuccess}
            onLoadError={onDocumentLoadError}
            loading={<LoadingSpinner message="Loading PDF..." />}
          >
            {numPages &&
              Array.from({ length: numPages }, (_, i) => {
                const pageNumber = i + 1

                // Stickers for this page
                const pageStickers = Object.entries(placements).filter(
                  ([, p]) => p !== null && p !== undefined && p.page === pageNumber && p.xPercent !== null && p.yPercent !== null
                )

                // Legacy badges for readOnly mode if markPositions passed and no placements
                const pageBadges = readOnly && pageStickers.length === 0
                  ? Object.entries(markPositions).filter(([, pos]) => pos.page === pageNumber)
                  : []

                return (
                  <div
                    key={`page_${pageNumber}`}
                    ref={(el) => {
                      pageRefs.current[pageNumber] = el
                      if (el && observerRef.current) {
                        el.dataset.pageNumber = pageNumber
                        observerRef.current.observe(el)
                      }
                    }}
                    data-page-number={pageNumber}
                    style={{
                      position: 'relative',
                      display: 'inline-block',
                      lineHeight: 0,
                      cursor: blankPageSet.has(pageNumber)
                        ? (useNewMode && onPdfClick ? 'not-allowed' : 'default')
                        : ((useNewMode && onPdfClick) ? 'crosshair' : 'default'),
                    }}
                    onClick={useNewMode && onPdfClick ? (e) => {
                      if (blankPageSet.has(pageNumber)) {
                        onBlankPageBlocked?.(pageNumber)
                        return
                      }
                      const rect = e.currentTarget.getBoundingClientRect()
                      const xPct = Math.min(93, Math.max(2, ((e.clientX - rect.left) / rect.width) * 100))
                      const yPct = Math.min(95, Math.max(2, ((e.clientY - rect.top) / rect.height) * 100))
                      onPdfClick(pageNumber, xPct, yPct, e)
                    } : undefined}
                  >
                    <Page
                      pageNumber={pageNumber}
                      scale={scale}
                      renderTextLayer={true}
                      renderAnnotationLayer={true}
                      loading={<LoadingSpinner size={24} />}
                    />

                    {/* Blank page watermark tint & corner tag */}
                    {blankPageSet.has(pageNumber) && (
                      <div
                        style={{
                          position: 'absolute',
                          inset: 0,
                          background: 'rgba(245, 158, 11, 0.08)',
                          border: '2px dashed rgba(217, 119, 6, 0.45)',
                          pointerEvents: 'none',
                          zIndex: 5,
                        }}
                      />
                    )}
                    {(blankPageSet.has(pageNumber) || (!readOnly && onToggleBlankPage)) && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          if (!readOnly && onToggleBlankPage) onToggleBlankPage(pageNumber)
                        }}
                        disabled={readOnly || !onToggleBlankPage}
                        title={
                          readOnly
                            ? 'Tagged as blank page'
                            : blankPageSet.has(pageNumber)
                              ? 'Click to remove blank page tag'
                              : 'Tag this page as blank'
                        }
                        style={{
                          position: 'absolute',
                          top: '10px',
                          right: '10px',
                          zIndex: 25,
                          padding: '4px 10px',
                          borderRadius: '999px',
                          fontSize: '11px',
                          fontWeight: 700,
                          lineHeight: 1.2,
                          letterSpacing: '0.02em',
                          cursor: (!readOnly && onToggleBlankPage) ? 'pointer' : 'default',
                          border: blankPageSet.has(pageNumber)
                            ? '1px solid #D97706'
                            : '1px solid rgba(148, 163, 184, 0.65)',
                          background: blankPageSet.has(pageNumber)
                            ? '#FEF3C7'
                            : 'rgba(255, 255, 255, 0.9)',
                          color: blankPageSet.has(pageNumber) ? '#92400E' : '#475569',
                          boxShadow: '0 1px 4px rgba(0, 0, 0, 0.12)',
                        }}
                      >
                        {blankPageSet.has(pageNumber)
                          ? (readOnly ? 'BLANK PAGE' : 'BLANK PAGE ×')
                          : 'Mark blank'}
                      </button>
                    )}

                    {/* New mode: PlacedSticker overlays */}
                    {pageStickers.map(([qKey, p]) => {
                      const qInfo = allQuestions.find(q => q.key === qKey)
                      const rect = pageRefs.current[pageNumber]?.getBoundingClientRect()
                      const isExtra = Boolean((isSubmitted || readOnly) && (p.isExtra || excludedPartIds.has(qKey)))
                      return (
                        <PlacedSticker
                          key={qKey}
                          questionId={qKey}
                          label={p.label || qInfo?.badgeLabel || qKey}
                          value={p.value}
                          isExtra={isExtra}
                          xPercent={p.xPercent}
                          yPercent={p.yPercent}
                          pageWidth={rect?.width || 600}
                          pageHeight={rect?.height || 800}
                          isActive={qKey === activeQuestionId}
                          isQuickMark={isQuickMark}
                          onMove={readOnly ? undefined : onStickerMove}
                          onRemove={readOnly ? undefined : onStickerRemove}
                          onClick={readOnly ? undefined : onStickerClick}
                          onIncrement={readOnly ? undefined : onStickerIncrement}
                          onDecrement={readOnly ? undefined : onStickerDecrement}
                        />
                      )
                    })}

                    {/* ReadOnly mode: legacy MarkBadge overlays */}
                    {pageBadges.map(([questionId, pos]) => {
                      const qInfo = allQuestions.find(q => q.key === questionId || q.legacyKey === questionId)
                      return (
                        <MarkBadge
                          key={questionId}
                          questionId={questionId}
                          label={pos.label || qInfo?.badgeLabel || ''}
                          value={pos.value}
                          isExtra={Boolean(pos.is_extra)}
                          xPercent={pos.xPercent}
                          yPercent={pos.yPercent}
                          currentPage={pageNumber}
                          onPositionChange={onBadgePositionChange}
                          onRemove={onBadgeRemove}
                          getPageAtPoint={getPageAtPoint}
                          readOnly={readOnly}
                        />
                      )
                    })}

                    {/* "Select a question first" flash hint */}
                    {showNoQHint && (
                      <div style={{
                        position: 'absolute', inset: 0,
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                        pointerEvents: 'none',
                      }}>
                        <div style={{
                          background: 'rgba(0,0,0,0.6)', color: '#fff',
                          fontSize: '12px', padding: '6px 14px', borderRadius: '20px',
                        }}>
                          Select a question first
                        </div>
                      </div>
                    )}
                  </div>
                )
              })}
          </Document>
        )}
      </div>

      {/* Quick Mark number grid overlay */}
      {quickMarkState && (
        <QuickMarkGrid
          maxMarks={quickMarkState.maxMarks}
          currentValue={quickMarkState.currentValue}
          questionLabel={quickMarkState.questionLabel}
          anchor={quickMarkState.anchor}
          onSelect={quickMarkState.onSelect}
          onClose={quickMarkState.onClose}
        />
      )}
    </div>
  )
}

export default PDFViewer
