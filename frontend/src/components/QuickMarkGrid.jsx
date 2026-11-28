import { useState, useEffect, useRef, useMemo } from 'react'

/**
 * QuickMarkGrid
 *
 * Compact score selection overlay for Quick Mark mode.
 * Opens adjacent to the clicked spot on the paper without obscuring the placed sticker.
 *
 * Props:
 *   maxMarks      — number (e.g. 8)
 *   currentValue  — number | null | undefined
 *   onSelect(val) — fn called with new numeric score
 *   onClose()     — fn called to dismiss grid
 *   anchor        — { x: number, y: number } in pixels relative to #pdf-viewer container
 *   questionLabel — string for header (e.g. "Q2(b)(i)")
 */
export default function QuickMarkGrid({
  maxMarks = 5,
  currentValue = null,
  onSelect,
  onClose,
  anchor = { x: 100, y: 100 },
  questionLabel = '',
}) {
  const containerRef = useRef(null)

  // Local state ensures immediate visual feedback and rock-solid half-mark toggling
  const [internalValue, setInternalValue] = useState(currentValue)

  // Keep local state in sync whenever currentValue prop updates from parent
  useEffect(() => {
    setInternalValue(currentValue)
  }, [currentValue])

  // Parse active score
  const activeValue = internalValue !== undefined ? internalValue : currentValue
  const hasValue = activeValue !== null && activeValue !== undefined && typeof activeValue === 'number'
  const selectedBase = hasValue ? Math.floor(activeValue) : null
  const hasHalf = hasValue ? activeValue % 1 === 0.5 : false

  // Generate integer options: 0 through floor(maxMarks)
  const integerOptions = useMemo(() => {
    const opts = []
    const limit = Math.floor(maxMarks)
    for (let i = 0; i <= limit; i++) {
      opts.push(i)
    }
    return opts
  }, [maxMarks])

  // Handle number click
  const handleNumberClick = (num) => {
    let nextVal = num
    if (hasHalf) {
      if (num + 0.5 <= maxMarks) {
        nextVal = num + 0.5
      }
    }
    setInternalValue(nextVal)
    onSelect?.(nextVal)
  }

  // Handle +½ click
  const handleHalfToggle = () => {
    const base = selectedBase !== null ? selectedBase : 0
    let nextVal = base
    if (hasHalf) {
      // Toggle off: return to whole integer base
      nextVal = base
    } else {
      // Toggle on: base + 0.5
      if (base + 0.5 <= maxMarks) {
        nextVal = base + 0.5
      }
    }
    setInternalValue(nextVal)
    onSelect?.(nextVal)
  }

  // Keyboard navigation: Enter closes automatically, Esc dismisses, numbers and +/- toggle
  useEffect(() => {
    const handleKeyDown = (e) => {
      // Do not intercept keystrokes if typing inside a form field (row input, textarea, etc.)
      const isFormField = e.target && (
        e.target.tagName === 'INPUT' ||
        e.target.tagName === 'TEXTAREA' ||
        e.target.tagName === 'SELECT' ||
        e.target.isContentEditable
      )

      if (isFormField) {
        // Allow Escape to dismiss the grid even from within a form field
        if (e.key === 'Escape' || e.code === 'Escape' || e.keyCode === 27) {
          e.preventDefault()
          e.stopPropagation()
          onClose?.()
        }
        return
      }

      // Enter or NumpadEnter closes the grid immediately
      if (
        e.key === 'Enter' ||
        e.code === 'Enter' ||
        e.key === 'NumpadEnter' ||
        e.code === 'NumpadEnter' ||
        e.keyCode === 13
      ) {
        e.preventDefault()
        e.stopPropagation()
        onClose?.()
        return
      }

      // Escape closes the grid
      if (e.key === 'Escape' || e.code === 'Escape' || e.keyCode === 27) {
        e.preventDefault()
        e.stopPropagation()
        onClose?.()
        return
      }

      // '+' or '.' or 'h' toggles half-mark
      if (e.key === '+' || e.key === '.' || e.key.toLowerCase() === 'h') {
        e.preventDefault()
        e.stopPropagation()
        handleHalfToggle()
        return
      }

      // Number keys 0-9
      const num = parseInt(e.key, 10)
      if (!isNaN(num) && num >= 0 && num <= maxMarks) {
        if (!(hasHalf && num + 0.5 > maxMarks)) {
          e.preventDefault()
          e.stopPropagation()
          handleNumberClick(num)
        }
      }
    }

    // Capture phase ensures Enter is handled at window level before any button or input swallows it
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [maxMarks, selectedBase, hasHalf, onSelect, onClose])

  // Dismiss on outside click
  useEffect(() => {
    const handleOutsideClick = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        onClose?.()
      }
    }
    const timer = setTimeout(() => {
      window.addEventListener('mousedown', handleOutsideClick)
    }, 50)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('mousedown', handleOutsideClick)
    }
  }, [onClose])

  // Smart positioning: place adjacent to badge without obscuring the badge or marks
  const positionStyle = useMemo(() => {
    const viewerEl = document.getElementById('pdf-viewer')
    const containerWidth = viewerEl ? viewerEl.clientWidth : (window.innerWidth || 800)
    const containerHeight = viewerEl ? viewerEl.clientHeight : (window.innerHeight || 800)

    const GRID_WIDTH = 185
    const GRID_HEIGHT = 180
    // Distance from anchor to clear the sticker (sticker width is ~100-130px, so 55-65px from center)
    const OFFSET_X = 80
    const OFFSET_Y = 25

    let left = anchor.x + OFFSET_X
    let top = anchor.y - 35

    // If placing to the right overflows the viewer:
    if (left + GRID_WIDTH > containerWidth - 15) {
      // Try placing to the left of the sticker
      const leftAlt = anchor.x - OFFSET_X - GRID_WIDTH
      if (leftAlt >= 15) {
        left = leftAlt
      } else {
        // If tight horizontally on both sides, center near anchor and place below the sticker
        left = Math.max(15, Math.min(containerWidth - GRID_WIDTH - 15, anchor.x - GRID_WIDTH / 2))
        top = anchor.y + OFFSET_Y + 10
      }
    }

    // Clamp top so grid doesn't overflow top or bottom of viewer
    if (top < 15) top = 15
    if (top + GRID_HEIGHT > containerHeight - 15) {
      top = Math.max(15, containerHeight - GRID_HEIGHT - 15)
    }

    return {
      left: `${Math.round(left)}px`,
      top: `${Math.round(top)}px`,
    }
  }, [anchor.x, anchor.y])

  // Whether +½ is disabled because base + 0.5 > maxMarks
  const isHalfDisabled = !hasHalf && (selectedBase !== null ? selectedBase + 0.5 > maxMarks : 0.5 > maxMarks)

  return (
    <div
      ref={containerRef}
      id="quick-mark-grid"
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      style={{
        position: 'absolute',
        ...positionStyle,
        zIndex: 100,
        background: 'var(--bg-card, #FFFFFF)',
        border: '1px solid var(--border-color, #CBD5E1)',
        borderRadius: 'var(--radius-md, 8px)',
        padding: '10px',
        boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.2), 0 8px 10px -6px rgba(0, 0, 0, 0.1)',
        width: '185px',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        userSelect: 'none',
        animation: 'fadeIn 0.12s ease',
      }}
    >
      {/* Header with question label, current score pill, and close button */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border-light, #F1F5F9)', paddingBottom: '6px' }}>
        <span
          style={{
            fontSize: '11px',
            fontWeight: 700,
            color: 'var(--text-primary, #1E293B)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            maxWidth: '90px',
          }}
          title={questionLabel}
        >
          {questionLabel || 'Score'}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <span
            style={{
              fontSize: '12px',
              fontWeight: 800,
              padding: '1px 6px',
              borderRadius: '4px',
              background: hasValue ? '#E1F5EE' : 'var(--bg-primary, #F1F5F9)',
              color: hasValue ? '#085041' : 'var(--text-muted, #94A3B8)',
            }}
          >
            {hasValue ? `${activeValue}` : '—'}
          </span>
          <button
            type="button"
            onClick={onClose}
            style={{
              background: 'none',
              border: 'none',
              cursor: 'pointer',
              color: 'var(--text-muted, #94A3B8)',
              fontSize: '14px',
              padding: '0 2px',
              lineHeight: 1,
            }}
            title="Close grid (Enter or Esc)"
          >
            ✕
          </button>
        </div>
      </div>

      {/* Integer number grid */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: integerOptions.length > 6 ? 'repeat(4, 1fr)' : 'repeat(3, 1fr)',
          gap: '5px',
        }}
      >
        {integerOptions.map((num) => {
          const isSelected = selectedBase === num
          const wouldExceed = hasHalf && num + 0.5 > maxMarks
          const isDisabled = wouldExceed

          return (
            <button
              key={num}
              type="button"
              onClick={() => !isDisabled && handleNumberClick(num)}
              disabled={isDisabled}
              style={{
                height: '32px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                border: isSelected ? '1px solid #1D9E75' : '1px solid var(--border-color, #E2E8F0)',
                borderRadius: '6px',
                background: isSelected ? '#1D9E75' : 'var(--bg-primary, #F8FAFC)',
                color: isSelected ? '#FFFFFF' : isDisabled ? 'var(--text-muted, #CBD5E0)' : 'var(--text-primary, #1E293B)',
                fontWeight: isSelected ? 700 : 600,
                fontSize: '13px',
                cursor: isDisabled ? 'not-allowed' : 'pointer',
                opacity: isDisabled ? 0.35 : 1,
                transition: 'all 0.1s ease',
              }}
              title={wouldExceed ? `Cannot exceed max (${maxMarks})` : `Set ${num}`}
            >
              {num}
            </button>
          )
        })}
      </div>

      {/* +½ Toggle Button */}
      <button
        type="button"
        onClick={() => !isHalfDisabled && handleHalfToggle()}
        disabled={isHalfDisabled}
        style={{
          width: '100%',
          padding: '6px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: '4px',
          borderRadius: '6px',
          border: hasHalf ? '1px solid #5DCAA5' : '1px solid var(--border-color, #E2E8F0)',
          background: hasHalf ? '#E1F5EE' : 'var(--bg-primary, #F8FAFC)',
          color: hasHalf ? '#085041' : isHalfDisabled ? 'var(--text-muted, #CBD5E0)' : 'var(--text-primary, #1E293B)',
          fontWeight: 700,
          fontSize: '12px',
          cursor: isHalfDisabled ? 'not-allowed' : 'pointer',
          opacity: isHalfDisabled ? 0.4 : 1,
          transition: 'all 0.1s ease',
        }}
        title={isHalfDisabled ? `Cannot exceed max (${maxMarks})` : 'Toggle +½ mark'}
      >
        <span>+½</span>
        {hasHalf && <span style={{ fontSize: '11px', color: '#1D9E75' }}>✓</span>}
      </button>

      {/* Done button with Enter keyboard hint */}
      <button
        type="button"
        onClick={onClose}
        style={{
          width: '100%',
          padding: '5px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: '6px',
          borderRadius: '6px',
          border: '1px solid var(--border-color, #E2E8F0)',
          background: 'var(--bg-primary, #F8FAFC)',
          color: 'var(--text-secondary, #475569)',
          fontWeight: 600,
          fontSize: '11px',
          cursor: 'pointer',
          transition: 'all 0.1s ease',
        }}
        title="Close grid (or press Enter)"
      >
        <span>Done</span>
        <kbd style={{
          fontSize: '10px',
          padding: '1px 5px',
          borderRadius: '3px',
          background: 'var(--bg-card, #FFFFFF)',
          border: '1px solid var(--border-color, #CBD5E1)',
          boxShadow: '0 1px 2px rgba(0,0,0,0.05)',
        }}>
          ↵ Enter
        </kbd>
      </button>
    </div>
  )
}
