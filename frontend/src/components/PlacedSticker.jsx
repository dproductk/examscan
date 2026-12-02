/**
 * PlacedSticker
 *
 * Red badge on the PDF showing the question label and mark value.
 * Draggable to reposition within the page.
 * Click × to remove (resets question to unattempted).
 * Teal outline when its question is the active selection.
 * Appends * if this is an extra answer under best-N rules.
 *
 * Props:
 *   questionId  — string (unique stable part ID)
 *   label       — string (e.g. "Q2(b)(i)")
 *   value       — number
 *   isExtra     — boolean — true if excluded from total under best-N
 *   xPercent    — 0-100 (% of page width)
 *   yPercent    — 0-100 (% of page height)
 *   pageWidth   — rendered page width px
 *   pageHeight  — rendered page height px
 *   isActive    — bool — teal border when true
 *   isQuickMark — bool — Quick Mark mode active
 *   onMove(questionId, newX, newY)
 *   onRemove(questionId)
 *   onClick(questionId, event) — click handler: opens the score pad in Quick
 *                                Mark mode, or adds half a mark in Increment mode
 *   onIncrement(questionId)    — fallback when no onClick is supplied
 *   onDecrement(questionId)    — right-click: subtract marks
 */
import { useRef, useCallback } from 'react'

export default function PlacedSticker({
  questionId,
  label = '',
  value = 0,
  isExtra = false,
  xPercent,
  yPercent,
  pageWidth = 600,
  pageHeight = 800,
  isActive = false,
  isQuickMark = false,
  onMove,
  onRemove,
  onClick,
  onIncrement,
  onDecrement,
}) {
  const dragging = useRef(false)
  const start = useRef({})
  const didDrag = useRef(false)
  const interactive = Boolean(onMove || onRemove || onClick || onIncrement || onDecrement)

  const formatValue = (v) => {
    if (v === null || v === undefined) return '0'
    const num = Number(v)
    return num % 1 === 0 ? String(num) : num.toFixed(1)
  }

  const handleMouseDown = useCallback(
    (e) => {
      if (!interactive) return
      if (e.target.dataset.remove) return
      e.preventDefault()
      e.stopPropagation() // prevent PDF click handler from firing

      // Right click: decrement mark, don't drag
      if (e.button === 2) {
        if (onDecrement) onDecrement(questionId)
        return
      }

      // Left click: initiate drag
      dragging.current = true
      didDrag.current = false
      start.current = { mx: e.clientX, my: e.clientY, xPct: xPercent, yPct: yPercent }

      // Swallow the click that follows this gesture. We already handle the
      // gesture on mouseup, and if a drag ends outside the sticker the browser
      // dispatches the click on the page, which would add an extra mark.
      const blockClick = (ce) => ce.stopPropagation()
      window.addEventListener('click', blockClick, { capture: true, once: true })
      window.setTimeout(() => window.removeEventListener('click', blockClick, true), 300)

      const move = (me) => {
        if (!dragging.current) return
        const dx = me.clientX - start.current.mx
        const dy = me.clientY - start.current.my
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) didDrag.current = true
        const newX = Math.min(93, Math.max(2, start.current.xPct + (dx / pageWidth) * 100))
        const newY = Math.min(95, Math.max(2, start.current.yPct + (dy / pageHeight) * 100))
        onMove?.(questionId, newX, newY)
      }

      const up = (ue) => {
        dragging.current = false
        window.removeEventListener('mousemove', move)
        window.removeEventListener('mouseup', up)

        // If it was a click (not a drag)
        if (!didDrag.current) {
          if (onClick) {
            onClick(questionId, ue)
          } else if (onIncrement && !isQuickMark) {
            onIncrement(questionId)
          }
        }
      }

      window.addEventListener('mousemove', move)
      window.addEventListener('mouseup', up)
    },
    [questionId, xPercent, yPercent, pageWidth, pageHeight, onMove, onClick, onIncrement, onDecrement, isQuickMark, interactive]
  )

  const formattedScore = `${formatValue(value)}${isExtra ? '*' : ''}`
  const displayText = label ? `${label} · ${formattedScore}` : formattedScore
  const clickHint = onClick
    ? (isQuickMark ? ' · click to edit' : ' · click to add 0.5 · right-click to subtract 0.5')
    : ''
  const title = `${displayText}${onMove ? ' — drag to reposition' : ''}${clickHint}${isExtra ? ' (* Extra answer, excluded from total)' : ''}`

  return (
    <div
      onMouseDown={handleMouseDown}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      style={{
        position: 'absolute',
        left: `${xPercent}%`,
        top: `${yPercent}%`,
        transform: 'translate(-50%, -50%)',
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        background: '#E24B4A',
        color: '#fff',
        fontWeight: '700',
        fontSize: '14px',
        lineHeight: 1.25,
        fontFamily: 'var(--font-family)',
        padding: onRemove ? '6px 8px 6px 12px' : '6px 12px',
        minHeight: '30px',
        borderRadius: '8px',
        cursor: onMove ? 'grab' : 'default',
        userSelect: 'none',
        zIndex: 10,
        outline: isActive ? '3px solid #1D9E75' : 'none',
        outlineOffset: '2px',
        whiteSpace: 'nowrap',
        boxShadow: '0 2px 8px rgba(226, 75, 74, 0.45)',
        transition: 'outline 0.1s ease',
      }}
      title={title}
    >
      <span>{displayText}</span>
      {onRemove && (
        <span
          data-remove="true"
          onClick={(e) => {
            e.stopPropagation()
            onRemove(questionId)
          }}
          onMouseDown={(e) => e.stopPropagation()}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: '22px',
            height: '22px',
            fontSize: '18px',
            lineHeight: 1,
            opacity: 0.95,
            cursor: 'pointer',
            borderRadius: '4px',
            background: 'rgba(255, 255, 255, 0.16)',
            flexShrink: 0,
            marginLeft: '2px',
          }}
          title="Remove badge (mark as unattempted)"
          aria-label="Remove badge"
        >
          ×
        </span>
      )}
    </div>
  )
}
