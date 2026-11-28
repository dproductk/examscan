import unittest
from utils.scoring import compute_evaluation_score


class TestScoring(unittest.TestCase):
    def test_best_n_and_tie_breaking(self):
        # Section with "any 3" rule.
        # Scores in scheme order: 2, 5, 4, 3, None (blank)
        section_results = [
            {
                "name": "Q1",
                "rule": "all",
                "sub_questions": [
                    {
                        "name": "1a",
                        "rule": "any",
                        "rule_count": 3,
                        "parts": [
                            {"name": "i", "max_marks": 5, "marks_obtained": 2, "part_id": "p0"},
                            {"name": "ii", "max_marks": 5, "marks_obtained": 5, "part_id": "p1"},
                            {"name": "iii", "max_marks": 5, "marks_obtained": 4, "part_id": "p2"},
                            {"name": "iv", "max_marks": 5, "marks_obtained": 3, "part_id": "p3"},
                            {"name": "v", "max_marks": 5, "marks_obtained": None, "part_id": "p4"},
                        ],
                    }
                ],
            }
        ]

        res = compute_evaluation_score(section_results)
        self.assertEqual(res["total_marks"], 12)  # 5 + 4 + 3 = 12
        self.assertEqual(res["raw_total"], 12.0)
        self.assertEqual(res["counted_part_ids"], {"p1", "p2", "p3"})
        self.assertEqual(res["excluded_part_ids"], {"p0"})
        # p4 is blank (None), so it is not in excluded_part_ids
        self.assertNotIn("p4", res["excluded_part_ids"])

    def test_amendment_tie_breaking(self):
        # Amended: p0 changed from 2 to 4. Scores: 4, 5, 4, 3
        # p0 (score 4, idx 0) ties with p2 (score 4, idx 2).
        # Earlier scheme index (idx 0) wins!
        # Top 3 are: p1 (5), p0 (4), p2 (4) -> sum = 13.
        # p3 (3) is now excluded!
        section_results = [
            {
                "name": "Q1",
                "rule": "all",
                "sub_questions": [
                    {
                        "name": "1a",
                        "rule": "any",
                        "rule_count": 3,
                        "parts": [
                            {"name": "i", "max_marks": 5, "marks_obtained": 4, "part_id": "p0"},
                            {"name": "ii", "max_marks": 5, "marks_obtained": 5, "part_id": "p1"},
                            {"name": "iii", "max_marks": 5, "marks_obtained": 4, "part_id": "p2"},
                            {"name": "iv", "max_marks": 5, "marks_obtained": 3, "part_id": "p3"},
                        ],
                    }
                ],
            }
        ]
        res = compute_evaluation_score(section_results)
        self.assertEqual(res["total_marks"], 13)
        self.assertEqual(res["counted_part_ids"], {"p1", "p0", "p2"})
        self.assertEqual(res["excluded_part_ids"], {"p3"})

    def test_half_marks_and_final_rounding(self):
        # Best 2 of 3:
        # p0: 2.5
        # p1: 4.0
        # p2: 0 (explicit zero)
        # Sum = 2.5 + 4.0 = 6.5 -> final ceil = 7
        section_results = [
            {
                "name": "Q1",
                "rule": "all",
                "sub_questions": [
                    {
                        "name": "1a",
                        "rule": "any",
                        "rule_count": 2,
                        "parts": [
                            {"name": "i", "max_marks": 5, "marks_obtained": 2.5, "part_id": "p0"},
                            {"name": "ii", "max_marks": 5, "marks_obtained": 4.0, "part_id": "p1"},
                            {"name": "iii", "max_marks": 5, "marks_obtained": 0, "part_id": "p2"},
                        ],
                    }
                ],
            }
        ]
        res = compute_evaluation_score(section_results)
        self.assertEqual(res["raw_total"], 6.5)
        self.assertEqual(res["total_marks"], 7)
        self.assertEqual(res["counted_part_ids"], {"p0", "p1"})
        self.assertEqual(res["excluded_part_ids"], {"p2"})


if __name__ == "__main__":
    unittest.main()
