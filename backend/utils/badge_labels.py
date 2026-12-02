"""
Badge label helpers.

Question badges in saved PDFs show a short label plus the mark, e.g.
``Q1(A)(1) · 2``.  The label is stored on each mark position at save time.
For older evaluations that only stored a question id, these helpers rebuild
the label from ``section_results`` so regenerated PDFs still show it.
"""

from utils.scoring import get_part_stable_id


def format_badge_label(q_name='', sq_name='', p_name=''):
    """Mirror frontend ``formatBadgeLabel`` so screen and PDF labels match."""
    q = str(q_name or '').strip()
    sq = str(sq_name or '').strip()
    p = str(p_name or '').strip()

    # Scheme names often repeat the parent: Q1 / Q1A -> Q1 / A.
    if sq and q and sq.lower().startswith(q.lower()) and len(sq) > len(q):
        sq = sq[len(q):].strip()

    def wrap(value):
        if not value:
            return ''
        if value.startswith('(') and value.endswith(')'):
            return value
        return f'({value})'

    if not sq and not p:
        return q
    if not p:
        return f'{q}{wrap(sq)}'
    return f'{q}{wrap(sq)}{wrap(p)}'


def build_part_label_map(section_results):
    """Map every known part identifier to its display label."""
    labels = {}
    for q_idx, q in enumerate(section_results or []):
        if not isinstance(q, dict):
            continue
        q_name = q.get('name', '')
        for sq_idx, sq in enumerate(q.get('sub_questions', []) or []):
            if not isinstance(sq, dict):
                continue
            sq_name = sq.get('name', '')
            for p_idx, part in enumerate(sq.get('parts', []) or []):
                if not isinstance(part, dict):
                    continue
                p_name = part.get('name', '')
                label = part.get('label') or format_badge_label(q_name, sq_name, p_name)
                if not label:
                    continue

                part_id = part.get('part_id') or part.get('id')
                if part_id:
                    labels[str(part_id)] = label
                labels[get_part_stable_id(q_idx, sq_idx, p_idx, part)] = label
                labels[f'{q_name}_{sq_name}_{p_name}'] = label
                labels[f'{q_name}.{sq_name}.{p_name}'] = label
    return labels


def enrich_mark_positions(mark_positions, section_results):
    """Fill missing ``label`` values on saved badge positions.

    Existing labels are preserved verbatim so a renamed scheme cannot change
    what is already printed on an old paper.
    """
    labels = build_part_label_map(section_results)
    enriched = []
    for badge in mark_positions or []:
        if not isinstance(badge, dict):
            enriched.append(badge)
            continue
        badge_copy = dict(badge)
        part_id = badge_copy.get('part_id') or badge_copy.get('question_id')
        if not badge_copy.get('label') and part_id is not None:
            fallback = labels.get(str(part_id))
            if fallback:
                badge_copy['label'] = fallback
        enriched.append(badge_copy)
    return enriched
