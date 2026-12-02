"""
pdf_annotator.py
----------------
Generates an annotated version of a scanned answer sheet PDF by overlaying
mark badges as red rounded rectangles with white text.

Approach:
  For pages WITH badges:
    1. Extract the embedded JPEG image from the original page.
    2. Build a brand-new page with ReportLab: draw the image first,
       then draw all badges ON TOP in the same content stream.
       This guarantees badges are visible in every PDF viewer.
  For pages WITHOUT badges:
    Copy the original page unchanged.

  The result is saved as {token}_v2_marked.pdf.
  The original PDF is NEVER modified or deleted.

Badge appearance (matches the frontend red badge):
  - Red filled rounded rectangle  (#E53E3E)
  - White bold text: the mark value  (e.g. "7")
  - Font: Helvetica-Bold, 11pt
  - Badge size: 44pt wide x 24pt tall
"""

import io
import hashlib
import os
from pathlib import Path

from reportlab.pdfgen import canvas as rl_canvas
from reportlab.lib.colors import HexColor, white
from reportlab.lib.utils import ImageReader
from pypdf import PdfReader, PdfWriter

from utils.badge_labels import build_part_label_map


BADGE_MIN_WIDTH = 44   # points
BADGE_HEIGHT    = 24   # points
BADGE_RADIUS    = 6    # corner radius (points)
BADGE_COLOR     = HexColor('#E53E3E')
TEXT_COLOR      = white
FONT_SIZE       = 10   # points


def _format_badge_text(badge) -> str:
    """Format label and score, appending * if extra answer."""
    if not isinstance(badge, dict):
        val = badge
        is_extra = False
        label = None
    else:
        val = badge.get('value', 0)
        is_extra = badge.get('is_extra', False)
        label = badge.get('label')

    if isinstance(val, (int, float)):
        val_str = str(int(val)) if float(val).is_integer() else f"{val:.1f}"
    else:
        val_str = str(val)

    if is_extra:
        val_str += '*'

    if label:
        return f"{label} · {val_str}"
    return val_str


def _draw_badge(c, x_pt, y_pt, badge, page_w: float = 600, page_h: float = 800):
    """
    Draw a single red badge centred at (x_pt, y_pt) scaled to fit text.
    """
    text = _format_badge_text(badge)

    c.setFont('Helvetica-Bold', FONT_SIZE)
    text_w = c.stringWidth(text, 'Helvetica-Bold', FONT_SIZE)
    badge_w = max(BADGE_MIN_WIDTH, text_w + 18)
    badge_h = BADGE_HEIGHT

    # Clamp so badge stays within margins
    cx = max(badge_w / 2 + 2, min(page_w - badge_w / 2 - 2, x_pt))
    cy = max(badge_h / 2 + 2, min(page_h - badge_h / 2 - 2, y_pt))

    bx = cx - badge_w / 2
    by = cy - badge_h / 2

    # Filled red rounded rectangle
    c.setFillColor(BADGE_COLOR)
    c.roundRect(bx, by, badge_w, badge_h, BADGE_RADIUS, fill=1, stroke=0)

    # White bold text centred in badge
    c.setFillColor(TEXT_COLOR)
    c.drawString(
        bx + (badge_w - text_w) / 2,
        by + (badge_h - FONT_SIZE) / 2 + 2,
        text,
    )


def _draw_blank_stamp(c, page_w: float, page_h: float):
    """Draw a clear 'BLANK PAGE' stamp in the top-right corner of the page."""
    text = 'BLANK PAGE'
    font_size = 10
    c.setFont('Helvetica-Bold', font_size)
    text_w = c.stringWidth(text, 'Helvetica-Bold', font_size)
    stamp_w = text_w + 18
    stamp_h = 22
    bx = max(10, page_w - stamp_w - 14)
    by = max(10, page_h - stamp_h - 14)

    c.setFillColor(HexColor('#FEF3C7'))
    c.setStrokeColor(HexColor('#D97706'))
    c.setLineWidth(1.2)
    c.roundRect(bx, by, stamp_w, stamp_h, BADGE_RADIUS, fill=1, stroke=1)

    c.setFillColor(HexColor('#92400E'))
    c.drawString(bx + 9, by + (stamp_h - font_size) / 2 + 2, text)


def _extract_page_image(page):
    """
    Extract the first image XObject from a PDF page.

    Returns (image_bytes, width_px, height_px) or None if no image found.
    """
    resources = page.get('/Resources')
    if not resources:
        return None
    xobjects = resources.get('/XObject')
    if not xobjects:
        return None

    resolved = xobjects.get_object() if hasattr(xobjects, 'get_object') else xobjects
    for name in resolved:
        obj = resolved[name].get_object()
        if obj.get('/Subtype') == '/Image':
            try:
                data = obj.get_data()
                w = int(obj.get('/Width'))
                h = int(obj.get('/Height'))
                return data, w, h
            except Exception:
                continue
    return None


def _build_page_with_badges(page_w, page_h, image_data, badges, is_blank=False):
    """
    Build a complete single-page PDF:
      1. Draw the original scanned image to fill the page.
      2. Draw all mark badges (and optional BLANK PAGE stamp) on top.

    This avoids pypdf merge_page entirely, so badges are guaranteed
    to render correctly in all PDF viewers (Edge, Chrome, Adobe, etc.).

    Returns: bytes of the single-page PDF.
    """
    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=(page_w, page_h))

    # Draw the original scanned image to fill the entire page
    img_reader = ImageReader(io.BytesIO(image_data))
    c.drawImage(img_reader, 0, 0, width=page_w, height=page_h)

    # Draw badges on top
    for badge in badges:
        # Frontend stores positions as % from top-left.
        # ReportLab origin is bottom-left — flip y.
        cx = (badge['x_percent'] / 100.0) * page_w
        cy = page_h - (badge['y_percent'] / 100.0) * page_h

        _draw_badge(c, cx, cy, badge, page_w, page_h)

    if is_blank:
        _draw_blank_stamp(c, page_w, page_h)

    c.save()
    buf.seek(0)
    return buf.read()


def annotate_pdf(
    original_pdf_path: str,
    mark_positions: list,
    output_pdf_path: str,
    section_results: list = None,
    blank_pages: list = None,
) -> str:
    """
    Bake red mark badges onto the original PDF and save as a new file.

    For pages that have badges, the page is rebuilt from scratch using
    ReportLab (image drawn first, then badges on top in the same content
    stream). Pages without badges are copied unchanged.

    Args:
        original_pdf_path: Absolute path to the original scanned PDF.
        mark_positions:    List of badge dicts from EvaluationResult.mark_positions.
                           Each dict: {question_id, value, page (1-indexed),
                                       x_percent, y_percent}
        output_pdf_path:   Absolute path where the annotated PDF will be saved.
        section_results:   Optional authoritative section_results from EvaluationResult.

    Returns:
        SHA-256 hex digest of the generated PDF bytes (for tamper detection).

    Raises:
        FileNotFoundError: if the original PDF does not exist.
    """
    if not os.path.exists(original_pdf_path):
        raise FileNotFoundError(f"Original PDF not found: {original_pdf_path}")

    # Build authoritative marks lookup if section_results provided
    part_marks = {}
    part_labels = {}
    if section_results:
        from utils.scoring import get_part_stable_id
        part_labels = build_part_label_map(section_results)
        for q_idx, q in enumerate(section_results):
            q_name = q.get('name', '')
            for sq_idx, sq in enumerate(q.get('sub_questions', [])):
                sq_name = sq.get('name', '')
                for p_idx, p in enumerate(sq.get('parts', [])):
                    p_name = p.get('name', '')
                    val = p.get('marks_obtained')
                    if val is not None:
                        p_id = p.get('part_id')
                        if p_id:
                            part_marks[p_id] = val
                        stable_id = get_part_stable_id(q_idx, sq_idx, p_idx, p)
                        part_marks[stable_id] = val
                        part_marks[f"{q_name}_{sq_name}_{p_name}"] = val
                        part_marks[f"{q_name}.{sq_name}.{p_name}"] = val

    blank_page_set = set()
    for raw_page in (blank_pages or []):
        if isinstance(raw_page, bool):
            continue
        try:
            p_num = int(raw_page)
            if p_num >= 1:
                blank_page_set.add(p_num)
        except (TypeError, ValueError):
            continue

    # Group badges by 1-indexed page number, enriching value from authoritative section_results
    pages_with_badges: dict[int, list] = {}
    for badge in (mark_positions or []):
        b_copy = dict(badge)
        if b_copy.get('x_percent') is None or b_copy.get('y_percent') is None:
            continue
        b_id = b_copy.get('part_id') or b_copy.get('question_id')
        if b_id in part_marks:
            b_copy['value'] = part_marks[b_id]
        # Older evaluations stored only a question id — rebuild the label
        # from section_results so the badge never falls back to a bare number.
        if not b_copy.get('label') and b_id is not None:
            fallback_label = part_labels.get(str(b_id))
            if fallback_label:
                b_copy['label'] = fallback_label
        page_no = int(b_copy.get('page') or 1)
        pages_with_badges.setdefault(page_no, []).append(b_copy)

    reader = PdfReader(original_pdf_path)
    writer = PdfWriter()

    for page_idx, page in enumerate(reader.pages):
        page_no = page_idx + 1
        is_blank = page_no in blank_page_set
        page_badges = pages_with_badges.get(page_no, [])

        if page_badges or is_blank:
            page_w = float(page.mediabox.width)
            page_h = float(page.mediabox.height)

            # Extract the scanned image from this page
            img_result = _extract_page_image(page)

            if img_result:
                img_data, _, _ = img_result
                try:
                    # Rebuild the page from scratch: image + badges
                    new_page_bytes = _build_page_with_badges(
                        page_w, page_h, img_data,
                        page_badges,
                        is_blank=is_blank,
                    )
                    new_page = PdfReader(io.BytesIO(new_page_bytes)).pages[0]
                    writer.add_page(new_page)
                    continue
                except Exception as e:
                    print(f"Fallback to merge_page due to image format error: {e}")

            # Fallback: no extractable image or PIL could not identify it — use merge_page
            overlay_buf = io.BytesIO()
            c = rl_canvas.Canvas(overlay_buf, pagesize=(page_w, page_h))
            for badge in page_badges:
                cx = (badge['x_percent'] / 100.0) * page_w
                cy = page_h - (badge['y_percent'] / 100.0) * page_h
                _draw_badge(c, cx, cy, badge, page_w, page_h)
            if is_blank:
                _draw_blank_stamp(c, page_w, page_h)
            c.save()
            overlay_buf.seek(0)
            overlay_page = PdfReader(overlay_buf).pages[0]
            page.merge_page(overlay_page, over=True)
            writer.add_page(page)
        else:
            # No badges or blank stamp on this page — copy unchanged
            writer.add_page(page)

    # Ensure output directory exists
    Path(output_pdf_path).parent.mkdir(parents=True, exist_ok=True)

    out_buf = io.BytesIO()
    writer.write(out_buf)
    pdf_bytes = out_buf.getvalue()

    with open(output_pdf_path, 'wb') as f:
        f.write(pdf_bytes)

    return hashlib.sha256(pdf_bytes).hexdigest()
