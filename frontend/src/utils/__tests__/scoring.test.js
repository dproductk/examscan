import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeEvaluationScore,
  formatBadgeLabel,
  getPartStableId,
} from '../scoring.js';

test('scoring.js: formatBadgeLabel generates standard format', () => {
  assert.equal(formatBadgeLabel('Q1', 'a', 'i'), 'Q1(a)(i)');
  assert.equal(formatBadgeLabel('Q1', 'a', null), 'Q1(a)');
  assert.equal(formatBadgeLabel('Q1', null, null), 'Q1');
});

test('scoring.js: getPartStableId produces stable identifier', () => {
  const partWithId = { part_id: 'custom_part_123' };
  assert.equal(getPartStableId(0, 1, 2, partWithId), 'custom_part_123');

  const partWithoutId = { name: 'i' };
  assert.equal(getPartStableId(0, 1, 2, partWithoutId), 'part_q0_sq1_p2');
});

test('scoring.js: best-N scoring and tie-breaking by scheme order', () => {
  // Best 3 of 5
  // Scores: 2, 5, 4, 3, null
  const sectionResults = [
    {
      name: 'Q1',
      rule: 'all',
      sub_questions: [
        {
          name: '1a',
          rule: 'any',
          rule_count: 3,
          parts: [
            { name: 'i', max_marks: 5, marks_obtained: 2, part_id: 'p0' },
            { name: 'ii', max_marks: 5, marks_obtained: 5, part_id: 'p1' },
            { name: 'iii', max_marks: 5, marks_obtained: 4, part_id: 'p2' },
            { name: 'iv', max_marks: 5, marks_obtained: 3, part_id: 'p3' },
            { name: 'v', max_marks: 5, marks_obtained: null, part_id: 'p4' },
          ],
        },
      ],
    },
  ];

  const res = computeEvaluationScore(sectionResults);
  // Top 3: 5 (p1), 4 (p2), 3 (p3) -> total = 12
  assert.equal(res.total_marks, 12);
  assert.equal(res.raw_total, 12);
  assert.deepEqual([...res.counted_part_ids].sort(), ['p1', 'p2', 'p3']);
  assert.deepEqual([...res.excluded_part_ids], ['p0']);
  // p4 is null/unattempted and should NOT be in excluded_part_ids
  assert.equal(res.excluded_part_ids.has('p4'), false);
});

test('scoring.js: tie-breaking favors earlier scheme index', () => {
  // Amended scores: 4, 5, 4, 3
  // p0 (4, idx 0) ties with p2 (4, idx 2). p0 wins because earlier index.
  const sectionResults = [
    {
      name: 'Q1',
      rule: 'all',
      sub_questions: [
        {
          name: '1a',
          rule: 'any',
          rule_count: 3,
          parts: [
            { name: 'i', max_marks: 5, marks_obtained: 4, part_id: 'p0' },
            { name: 'ii', max_marks: 5, marks_obtained: 5, part_id: 'p1' },
            { name: 'iii', max_marks: 5, marks_obtained: 4, part_id: 'p2' },
            { name: 'iv', max_marks: 5, marks_obtained: 3, part_id: 'p3' },
          ],
        },
      ],
    },
  ];

  const res = computeEvaluationScore(sectionResults);
  // Top 3: p1 (5), p0 (4), p2 (4) -> sum = 13. Excluded is p3 (3).
  assert.equal(res.total_marks, 13);
  assert.deepEqual([...res.counted_part_ids].sort(), ['p0', 'p1', 'p2']);
  assert.deepEqual([...res.excluded_part_ids], ['p3']);
});

test('scoring.js: half marks and single final ceil rounding', () => {
  // Best 2:
  // p0: 2.5
  // p1: 4.0
  // p2: 0 (explicit zero, counted as attempt)
  const sectionResults = [
    {
      name: 'Q1',
      rule: 'all',
      sub_questions: [
        {
          name: '1a',
          rule: 'any',
          rule_count: 2,
          parts: [
            { name: 'i', max_marks: 5, marks_obtained: 2.5, part_id: 'p0' },
            { name: 'ii', max_marks: 5, marks_obtained: 4.0, part_id: 'p1' },
            { name: 'iii', max_marks: 5, marks_obtained: 0, part_id: 'p2' },
          ],
        },
      ],
    },
  ];

  const res = computeEvaluationScore(sectionResults);
  assert.equal(res.raw_total, 6.5);
  assert.equal(res.total_marks, 7); // ceil(6.5)
  assert.deepEqual([...res.counted_part_ids].sort(), ['p0', 'p1']);
  assert.deepEqual([...res.excluded_part_ids], ['p2']);
});
