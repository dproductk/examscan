from django.test import SimpleTestCase

from utils.badge_labels import (
    build_part_label_map,
    enrich_mark_positions,
    format_badge_label,
)


SECTION_RESULTS = [
    {
        'name': 'Q1',
        'sub_questions': [
            {
                'name': 'Q1A',
                'parts': [{'name': '1', 'max_marks': 2, 'marks_obtained': 2}],
            },
            {
                'name': 'Q1B',
                'parts': [{'name': '1', 'max_marks': 2, 'marks_obtained': 1}],
            },
        ],
    }
]


class BadgeLabelTests(SimpleTestCase):
    def test_format_strips_repeated_parent_name(self):
        self.assertEqual(format_badge_label('Q1', 'Q1A', '1'), 'Q1(A)(1)')
        self.assertEqual(format_badge_label('Q1', 'a', 'i'), 'Q1(a)(i)')
        self.assertEqual(format_badge_label('Q1', None, None), 'Q1')

    def test_label_map_contains_part_ids_and_legacy_keys(self):
        labels = build_part_label_map(SECTION_RESULTS)
        self.assertEqual(labels['part_q0_sq0_p0'], 'Q1(A)(1)')
        self.assertEqual(labels['Q1_Q1A_1'], 'Q1(A)(1)')

    def test_enrich_fills_missing_label(self):
        badges = [{'question_id': 'Q1_Q1A_1', 'value': 2}]
        enriched = enrich_mark_positions(badges, SECTION_RESULTS)
        self.assertEqual(enriched[0]['label'], 'Q1(A)(1)')

    def test_enrich_preserves_existing_label(self):
        badges = [{'question_id': 'Q1_Q1A_1', 'label': 'Stored label', 'value': 2}]
        enriched = enrich_mark_positions(badges, SECTION_RESULTS)
        self.assertEqual(enriched[0]['label'], 'Stored label')

    def test_enrich_leaves_unknown_part_untouched(self):
        badges = [{'question_id': 'unknown', 'value': 1}]
        enriched = enrich_mark_positions(badges, SECTION_RESULTS)
        self.assertNotIn('label', enriched[0])
