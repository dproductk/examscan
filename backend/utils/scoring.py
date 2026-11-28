"""
Authoritative scoring engine for exam evaluation.

Implements choice rules (best-N), tie-breaking by scheme order,
tracking of extra answers (excluded from total), and final-only rounding.
"""
from math import ceil
from typing import Any, Dict, List, Set, Tuple, Optional


def get_part_stable_id(q_idx: int, sq_idx: int, p_idx: int, part: dict) -> str:
    """Return stable unique ID for a question part."""
    if part.get('part_id'):
        return str(part['part_id'])
    if part.get('id'):
        return str(part['id'])
    return f"part_q{q_idx}_sq{sq_idx}_p{p_idx}"


def compute_evaluation_score(
    section_results: List[Dict[str, Any]],
    scheme_sections: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """
    Compute authoritative marks and identify extra answers.

    Rules:
    1. For 'attempt any N': count the N highest-scoring attempted answers.
    2. Ties in score are broken strictly by scheme order (earlier index wins).
    3. Blank / unattempted answers (marks_obtained is None) are ignored during ranking
       and never count towards best-N or receive extra-answer asterisks.
    4. Explicit zeros (marks_obtained == 0) are attempted answers and compete normally.
    5. Nested choices: sub-question choice rules are evaluated first. If an entire
       sub-question is excluded under a higher-level 'any N' rule, its attempted
       parts become excluded extra answers.
    6. Rounding rule: half marks are preserved throughout. Final paper total is
       rounded up (ceil) strictly once at the end.

    Returns:
    {
        "total_marks": int,              # final rounded-up total
        "raw_total": float,              # unrounded sum
        "counted_part_ids": set[str],    # IDs of parts that counted
        "excluded_part_ids": set[str],   # IDs of attempted parts excluded (extra)
        "section_results": list[dict],   # annotated section results with subtotals
    }
    """
    if not section_results:
        return {
            "total_marks": 0,
            "raw_total": 0.0,
            "counted_part_ids": set(),
            "excluded_part_ids": set(),
            "section_results": [],
        }

    # Build scheme lookup if provided to extract rules if missing in section_results
    scheme_q_map = {}
    if scheme_sections:
        for idx, sq_obj in enumerate(scheme_sections):
            scheme_q_map[sq_obj.get('name', f'Q{idx+1}')] = sq_obj

    annotated_sections = []
    counted_part_ids: Set[str] = set()
    excluded_part_ids: Set[str] = set()
    raw_total = 0.0

    for q_idx, q in enumerate(section_results):
        q_copy = dict(q)
        q_name = q.get('name', f'Q{q_idx+1}')
        scheme_q = scheme_q_map.get(q_name, {})

        q_rule = q.get('rule') or scheme_q.get('rule', 'all')
        q_rule_count = q.get('rule_count') if q.get('rule_count') is not None else scheme_q.get('rule_count')

        sub_questions = q.get('sub_questions', [])
        annotated_sqs = []
        sq_candidates = []

        for sq_idx, sq in enumerate(sub_questions):
            sq_copy = dict(sq)
            sq_name = sq.get('name', f'SQ{sq_idx+1}')

            # Find matching subquestion in scheme if available
            scheme_sq = {}
            if scheme_q and scheme_q.get('sub_questions'):
                for s in scheme_q['sub_questions']:
                    if s.get('name') == sq_name:
                        scheme_sq = s
                        break

            sq_rule = sq.get('rule') or scheme_sq.get('rule', 'all')
            sq_rule_count = sq.get('rule_count') if sq.get('rule_count') is not None else scheme_sq.get('rule_count')

            parts = sq.get('parts', [])
            annotated_parts = []
            attempted_parts = []

            for p_idx, p in enumerate(parts):
                p_copy = dict(p)
                stable_id = get_part_stable_id(q_idx, sq_idx, p_idx, p)
                p_copy['part_id'] = stable_id
                annotated_parts.append(p_copy)

                marks = p.get('marks_obtained')
                if marks is not None and isinstance(marks, (int, float)):
                    attempted_parts.append({
                        'part_id': stable_id,
                        'marks': float(marks),
                        'scheme_index': p_idx,
                        'part_dict': p_copy,
                    })

            # Evaluate sub-question choice rule
            counted_sq_part_ids = set()
            excluded_sq_part_ids = set()

            if sq_rule == 'any' and isinstance(sq_rule_count, int) and sq_rule_count > 0:
                # Sort attempted parts: highest marks first; on tie, earlier scheme_index wins
                attempted_parts.sort(key=lambda item: (-item['marks'], item['scheme_index']))
                counted_items = attempted_parts[:sq_rule_count]
                excluded_items = attempted_parts[sq_rule_count:]

                sq_subtotal = sum(item['marks'] for item in counted_items)
                for item in counted_items:
                    counted_sq_part_ids.add(item['part_id'])
                for item in excluded_items:
                    excluded_sq_part_ids.add(item['part_id'])
            else:
                sq_subtotal = sum(item['marks'] for item in attempted_parts)
                for item in attempted_parts:
                    counted_sq_part_ids.add(item['part_id'])

            sq_copy['parts'] = annotated_parts
            sq_copy['obtained_total'] = sq_subtotal
            annotated_sqs.append(sq_copy)

            sq_candidates.append({
                'sq_idx': sq_idx,
                'subtotal': sq_subtotal,
                'counted_part_ids': counted_sq_part_ids,
                'excluded_part_ids': excluded_sq_part_ids,
                'attempted_part_ids': {item['part_id'] for item in attempted_parts},
            })

        # Evaluate question/section choice rule
        if q_rule == 'any' and isinstance(q_rule_count, int) and q_rule_count > 0:
            # Sort subquestions: highest subtotal first; on tie, earlier sq_idx wins
            sq_candidates.sort(key=lambda item: (-item['subtotal'], item['sq_idx']))
            counted_sqs = sq_candidates[:q_rule_count]
            excluded_sqs = sq_candidates[q_rule_count:]

            q_subtotal = sum(item['subtotal'] for item in counted_sqs)

            for item in counted_sqs:
                counted_part_ids.update(item['counted_part_ids'])
                excluded_part_ids.update(item['excluded_part_ids'])

            # For excluded subquestions, all of their attempted parts are extra answers
            for item in excluded_sqs:
                excluded_part_ids.update(item['attempted_part_ids'])
        else:
            q_subtotal = sum(item['subtotal'] for item in sq_candidates)
            for item in sq_candidates:
                counted_part_ids.update(item['counted_part_ids'])
                excluded_part_ids.update(item['excluded_part_ids'])

        q_copy['sub_questions'] = annotated_sqs
        q_copy['obtained_total'] = q_subtotal
        annotated_sections.append(q_copy)
        raw_total += q_subtotal

    final_total = ceil(raw_total)

    return {
        "total_marks": final_total,
        "raw_total": raw_total,
        "counted_part_ids": counted_part_ids,
        "excluded_part_ids": excluded_part_ids,
        "section_results": annotated_sections,
    }
