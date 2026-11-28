import io
import os
import shutil
import tempfile
from unittest.mock import patch
from django.conf import settings
from django.core.files.base import ContentFile
from django.test import override_settings
from rest_framework import status
from rest_framework.test import APITestCase
from reportlab.pdfgen import canvas
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.platypus import Table
from pypdf import PdfReader

from apps.users.models import User
from apps.scanning.models import Subject, MarkingScheme, Bundle, AnswerSheet
from apps.evaluation.models import EvaluationResult, BundleAssignment
from apps.evaluation.pdf_annotator import annotate_pdf
from apps.reports.pdf_export import _build_bundle_pdf_elements
from apps.reports.excel_export import generate_excel_report


_TEST_MEDIA_DIR = tempfile.mkdtemp(prefix='examscan_test_media_')


@override_settings(MEDIA_ROOT=_TEST_MEDIA_DIR)
class EvaluationMarkingE2ETest(APITestCase):
    """
    End-to-end integration test suite verifying:
    1. Best-N scoring with scheme-order tie breaking.
    2. Half marks preservation with single final ceil rounding.
    3. Explicit zero (attempted) vs blank / null (unattempted).
    4. Draft auto-save vs final submit (asterisks visible only on final).
    5. Reopening paper preserves values and badge mappings.
    6. PDF & Excel reports display '—' for unattempted and '0' for explicit zero.
    7. Marked PDF generation embeds full labels and extra-answer asterisks.
    8. Exam Dept amendment recalculates best-N, shifts asterisk, and updates badges.
    """

    @classmethod
    def tearDownClass(cls):
        super().tearDownClass()
        if os.path.exists(_TEST_MEDIA_DIR):
            shutil.rmtree(_TEST_MEDIA_DIR, ignore_errors=True)

    def setUp(self):
        # 1. Create Users
        self.teacher = User.objects.create_user(
            username='eval_teacher',
            password='password123',
            role='teacher',
            full_name='Dr. Evaluation Assessor',
            email='eval_teacher@example.com',
        )
        self.moderator = User.objects.create_user(
            username='eval_moderator',
            password='password123',
            role='teacher',
            full_name='Dr. Moderator',
            email='eval_moderator@example.com',
        )
        self.exam_dept = User.objects.create_user(
            username='eval_exam_dept',
            password='password123',
            role='exam_dept',
            full_name='Exam Controller',
            email='eval_exam_dept@example.com',
        )

        # 2. Create Subject and MarkingScheme
        # Question 1: Rule 'any 2' out of 4 parts (max 5 each)
        self.subject = Subject.objects.create(
            subject_name='Distributed Systems',
            subject_code='CS601_TEST',
            department='Computer Science',
            semester=6,
        )
        self.scheme_sections = [
            {
                "name": "Q1",
                "rule": "any",
                "rule_count": 2,
                "sub_questions": [
                    {
                        "name": "1a",
                        "parts": [{"name": "i", "max_marks": 5, "part_id": "p_a1", "label": "Q1(a)"}]
                    },
                    {
                        "name": "1b",
                        "parts": [{"name": "i", "max_marks": 5, "part_id": "p_a2", "label": "Q1(b)"}]
                    },
                    {
                        "name": "1c",
                        "parts": [{"name": "i", "max_marks": 5, "part_id": "p_a3", "label": "Q1(c)"}]
                    },
                    {
                        "name": "1d",
                        "parts": [{"name": "i", "max_marks": 5, "part_id": "p_a4", "label": "Q1(d)"}]
                    },
                ]
            }
        ]
        self.marking_scheme = MarkingScheme.objects.create(
            subject=self.subject,
            total_marks=10,
            sections=self.scheme_sections,
        )

        # 3. Create Bundle and AnswerSheet with 1-page dummy PDF
        self.bundle = Bundle.objects.create(
            subject=self.subject,
            bundle_number='BND_601',
            total_sheets=1,
            academic_year='2025-26',
            status='submitted',
            created_by=self.exam_dept,
        )
        self.bundle_assignment = BundleAssignment.objects.create(
            bundle=self.bundle,
            assessor=self.teacher,
            moderator=self.moderator,
        )

        # Create dummy PDF
        pdf_buf = io.BytesIO()
        c = canvas.Canvas(pdf_buf, pagesize=letter)
        c.drawString(100, 700, "Student Answer Sheet Page 1 Content")
        c.save()
        pdf_buf.seek(0)

        self.sheet = AnswerSheet.objects.create(
            bundle=self.bundle,
            token='TKN_601_01',
            roll_number='2026CS01',
            status='assigned',
            assigned_teacher=self.teacher,
            pdf_version=1,
        )
        self.sheet.pdf_file.save('test_student_sheet.pdf', ContentFile(pdf_buf.read()))

    @patch('apps.evaluation.pdf_worker.submit_pdf_task')
    def test_e2e_evaluation_draft_submit_reopen_reports_annotation_amend(self, mock_pdf_task):
        """
        Full end-to-end flow:
        - Draft save with half mark (2.5), zero (0), 4.0, and blank (None).
        - Final submit: verifies best-2 scoring (2.5 + 4.0 = 6.5 -> 7),
          explicit zero (0) receives extra asterisk (*), blank is not attempted.
        - Reopen paper: verifies state fidelity and asterisk persistence.
        - Reports: checks bundle PDF breakdown displays '—' for blank and '0' for zero.
        - Marked PDF: checks visual badge text with full labels and asterisks.
        - Amendment: Exam Dept updates score of zero part to 5.0,
          verifying asterisk shifts to 2.5 and total recalculates to 9.
        """
        # ─────────────────────────────────────────────────────────────────
        # STEP 1: Save Draft (PATCH /api/evaluations/draft/)
        # ─────────────────────────────────────────────────────────────────
        self.client.force_authenticate(user=self.teacher)

        section_results_payload = [
            {
                "name": "Q1",
                "rule": "any",
                "rule_count": 2,
                "sub_questions": [
                    {
                        "name": "1a",
                        "parts": [{"name": "i", "max_marks": 5, "marks_obtained": 2.5, "part_id": "p_a1", "label": "Q1(a)"}]
                    },
                    {
                        "name": "1b",
                        "parts": [{"name": "i", "max_marks": 5, "marks_obtained": 0, "part_id": "p_a2", "label": "Q1(b)"}]
                    },
                    {
                        "name": "1c",
                        "parts": [{"name": "i", "max_marks": 5, "marks_obtained": 4.0, "part_id": "p_a3", "label": "Q1(c)"}]
                    },
                    {
                        "name": "1d",
                        "parts": [{"name": "i", "max_marks": 5, "marks_obtained": None, "part_id": "p_a4", "label": "Q1(d)"}]
                    },
                ]
            }
        ]

        draft_badges = [
            {"part_id": "p_a1", "question_id": "p_a1", "label": "Q1(a)", "value": 2.5, "page": 1, "x_percent": 25.0, "y_percent": 30.0},
            {"part_id": "p_a2", "question_id": "p_a2", "label": "Q1(b)", "value": 0, "page": 1, "x_percent": 25.0, "y_percent": 45.0},
            {"part_id": "p_a3", "question_id": "p_a3", "label": "Q1(c)", "value": 4.0, "page": 1, "x_percent": 25.0, "y_percent": 60.0},
        ]

        draft_resp = self.client.patch('/api/evaluations/draft/', {
            'answer_sheet': self.sheet.id,
            'role': 'assessor',
            'section_results': section_results_payload,
            'mark_positions': draft_badges,
        }, format='json')

        self.assertEqual(draft_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(draft_resp.data.get('status'), 'draft_saved')
        # ceil(2.5 + 4.0 = 6.5) = 7
        self.assertEqual(draft_resp.data.get('total_marks'), 7)

        # Check draft in DB: is_final must be False, asterisks must NOT be visible yet
        eval_db = EvaluationResult.objects.get(answer_sheet=self.sheet, role='assessor')
        self.assertFalse(eval_db.is_final)
        self.assertEqual(eval_db.total_marks, 7)
        for badge in eval_db.mark_positions:
            self.assertFalse(badge.get('is_extra', False), "Draft badges must never display extra asterisk")

        # ─────────────────────────────────────────────────────────────────
        # STEP 2: Final Submit (POST /api/evaluations/)
        # ─────────────────────────────────────────────────────────────────
        submit_resp = self.client.post('/api/evaluations/', {
            'answer_sheet': self.sheet.id,
            'role': 'assessor',
            'section_results': section_results_payload,
            'mark_positions': draft_badges,
        }, format='json')

        self.assertIn(submit_resp.status_code, (status.HTTP_200_OK, status.HTTP_201_CREATED))
        self.assertEqual(submit_resp.data.get('total_marks'), 7)
        self.assertTrue(submit_resp.data.get('is_final'))
        # Excluded part must be p_a2 (explicit zero)
        self.assertEqual(submit_resp.data.get('excluded_part_ids'), ['p_a2'])

        eval_db.refresh_from_db()
        self.assertTrue(eval_db.is_final)
        self.assertEqual(eval_db.total_marks, 7)

        # Check badge flags in DB
        badge_map = {b['part_id']: b for b in eval_db.mark_positions}
        self.assertFalse(badge_map['p_a1'].get('is_extra', False))
        self.assertTrue(badge_map['p_a2'].get('is_extra', False), "Explicit zero was extra answer; is_extra must be True")
        self.assertFalse(badge_map['p_a3'].get('is_extra', False))

        # Sheet status must be updated to completed
        self.sheet.refresh_from_db()
        self.assertEqual(self.sheet.status, 'completed')

        # ─────────────────────────────────────────────────────────────────
        # STEP 3: Reopen Paper (GET /api/evaluations/{sheet.id}/?role=assessor)
        # ─────────────────────────────────────────────────────────────────
        reopen_resp = self.client.get(f'/api/evaluations/{self.sheet.id}/?role=assessor')
        self.assertEqual(reopen_resp.status_code, status.HTTP_200_OK)
        reopened_data = reopen_resp.data

        self.assertEqual(reopened_data.get('total_marks'), 7)
        self.assertEqual(reopened_data.get('excluded_part_ids'), ['p_a2'])

        # Verify underlying values: 0 is 0, None is None
        reopened_parts = {}
        for q in reopened_data.get('section_results', []):
            for sq in q.get('sub_questions', []):
                for p in sq.get('parts', []):
                    reopened_parts[p['part_id']] = p.get('marks_obtained')

        self.assertEqual(reopened_parts['p_a1'], 2.5)
        self.assertEqual(reopened_parts['p_a2'], 0)
        self.assertEqual(reopened_parts['p_a3'], 4.0)
        self.assertIsNone(reopened_parts['p_a4'])

        # ─────────────────────────────────────────────────────────────────
        # STEP 4: Reports Verification
        # ─────────────────────────────────────────────────────────────────
        # Bundle PDF Breakdown elements
        bundle_report_data = {
            'bundle_number': self.bundle.bundle_number,
            'subject_code': self.subject.subject_code,
            'subject_name': self.subject.subject_name,
            'department': self.subject.department,
            'semester': self.subject.semester,
            'academic_year': self.bundle.academic_year,
            'total_sheets': 1,
            'generated_on': '21 April 2026',
            'sheets': [
                {
                    'roll_number': self.sheet.roll_number,
                    'token': self.sheet.token,
                    'status': 'completed',
                    'total_marks': eval_db.total_marks,
                    'section_results': eval_db.section_results,
                }
            ],
        }

        styles = getSampleStyleSheet()
        elements = _build_bundle_pdf_elements(bundle_report_data, styles)

        # Locate marks Table in generated elements
        marks_table = None
        for el in elements:
            if isinstance(el, Table) and hasattr(el, '_cellvalues'):
                first_row = el._cellvalues[0] if el._cellvalues else []
                if len(first_row) >= 5 and first_row[4] == 'Marks Obtained':
                    marks_table = el
                    break

        self.assertIsNotNone(marks_table, "Marks breakdown table must be present in report")

        # Collect obtained marks strings from breakdown rows (excluding subtotal rows)
        obtained_values = [
            row[4] for row in marks_table._cellvalues[1:]
            if len(row) >= 5 and isinstance(row[4], str)
        ]
        # Check that blank answer p_a4 displays '—'
        self.assertIn('—', obtained_values, "Unattempted blank answer must display dash ('—') in report")
        # Check that zero answer p_a2 displays '0'
        self.assertIn('0', obtained_values, "Explicit zero answer must display '0' in report")
        # Check that half mark p_a1 displays '2.5'
        self.assertIn('2.5', obtained_values, "Half mark must display '2.5' in report")

        # Excel export verification
        student_excel_data = [
            {
                'roll_number': self.sheet.roll_number,
                'department': self.subject.department,
                'semester': self.subject.semester,
                'academic_year': self.bundle.academic_year,
                'subjects': [{
                    'subject_code': self.subject.subject_code,
                    'subject_name': self.subject.subject_name,
                    'total_marks': eval_db.total_marks,
                    'max_marks': 10,
                    'evaluated_on': '18/11/2026',
                }],
                'grand_total': eval_db.total_marks,
            }
        ]
        excel_resp = generate_excel_report(student_excel_data)
        self.assertEqual(excel_resp.status_code, 200)
        self.assertEqual(excel_resp['Content-Type'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')

        # ─────────────────────────────────────────────────────────────────
        # STEP 5: Marked PDF Overlay Verification
        # ─────────────────────────────────────────────────────────────────
        marked_pdf_path = os.path.join(_TEST_MEDIA_DIR, 'annotated_test_sheet.pdf')
        sha = annotate_pdf(self.sheet.pdf_file.path, eval_db.mark_positions, marked_pdf_path)
        self.assertTrue(os.path.exists(marked_pdf_path))
        self.assertTrue(len(sha) > 0)

        pdf_reader = PdfReader(marked_pdf_path)
        page1_text = pdf_reader.pages[0].extract_text()

        # Labels, values, and asterisk on extra answer
        self.assertIn('Q1(a) · 2.5', page1_text)
        self.assertIn('Q1(b) · 0*', page1_text, "Extra answer badge must have asterisk in PDF")
        self.assertIn('Q1(c) · 4', page1_text)

        # ─────────────────────────────────────────────────────────────────
        # STEP 6: Exam Dept Amendment & Asterisk Shift
        # ─────────────────────────────────────────────────────────────────
        # Amend p_a2 from 0 to 5.0
        # Best 2 are now: p_a2 (5.0) and p_a3 (4.0) -> sum = 9.0 -> total = 9
        # Extra answer shifts to p_a1 (2.5)!
        self.client.force_authenticate(user=self.exam_dept)

        amended_section_results = [
            {
                "name": "Q1",
                "rule": "any",
                "rule_count": 2,
                "sub_questions": [
                    {
                        "name": "1a",
                        "parts": [{"name": "i", "max_marks": 5, "marks_obtained": 2.5, "part_id": "p_a1", "label": "Q1(a)"}]
                    },
                    {
                        "name": "1b",
                        "parts": [{"name": "i", "max_marks": 5, "marks_obtained": 5.0, "part_id": "p_a2", "label": "Q1(b)"}]
                    },
                    {
                        "name": "1c",
                        "parts": [{"name": "i", "max_marks": 5, "marks_obtained": 4.0, "part_id": "p_a3", "label": "Q1(c)"}]
                    },
                    {
                        "name": "1d",
                        "parts": [{"name": "i", "max_marks": 5, "marks_obtained": None, "part_id": "p_a4", "label": "Q1(d)"}]
                    },
                ]
            }
        ]

        amend_resp = self.client.patch(
            f'/api/evaluations/{eval_db.id}/amend-marks/',
            {'section_results': amended_section_results},
            format='json'
        )
        self.assertEqual(amend_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(amend_resp.data.get('total_marks'), 9)
        self.assertEqual(amend_resp.data.get('excluded_part_ids'), ['p_a1'])

        eval_db.refresh_from_db()
        self.assertEqual(eval_db.total_marks, 9)
        self.assertTrue(eval_db.was_amended)

        # Verify badges after amendment:
        # p_a2 badge is now 5.0 and NOT extra
        # p_a1 badge is now extra (asterisk shifted)
        amended_badge_map = {b['part_id']: b for b in eval_db.mark_positions}
        self.assertEqual(amended_badge_map['p_a2']['value'], 5.0)
        self.assertFalse(amended_badge_map['p_a2'].get('is_extra', False))

        self.assertEqual(amended_badge_map['p_a1']['value'], 2.5)
        self.assertTrue(amended_badge_map['p_a1'].get('is_extra', False), "Asterisk must shift to p_a1 after amendment")

        # Verify regenerated PDF overlay
        amended_pdf_path = os.path.join(_TEST_MEDIA_DIR, 'amended_annotated_sheet.pdf')
        annotate_pdf(self.sheet.pdf_file.path, eval_db.mark_positions, amended_pdf_path)
        amended_reader = PdfReader(amended_pdf_path)
        amended_page_text = amended_reader.pages[0].extract_text()

        self.assertIn('Q1(a) · 2.5*', amended_page_text, "Badge for p_a1 must now have asterisk")
        self.assertIn('Q1(b) · 5', amended_page_text, "Badge for p_a2 must now show 5 without asterisk")
        self.assertIn('Q1(c) · 4', amended_page_text)

    @patch('apps.evaluation.pdf_worker.submit_pdf_task')
    def test_blank_pages_tagging_and_pdf_annotation(self, mock_pdf_task):
        """
        Blank page tags:
        - Saved cleanly on draft & final submit (deduped, sorted, positive integers).
        - Invalid blank_pages payloads are rejected on submit.
        - Never affect total_marks or excluded_part_ids.
        - process_pdf_task runs (not skipped) even with blank_pages only and stamps BLANK PAGE on PDF.
        """
        from apps.evaluation.pdf_worker import process_pdf_task

        self.client.force_authenticate(user=self.teacher)
        section_results_payload = [
            {
                "name": "Q1",
                "rule": "any",
                "rule_count": 2,
                "sub_questions": [
                    {"name": "1a", "parts": [{"name": "i", "max_marks": 5, "marks_obtained": 3, "part_id": "p_a1"}]},
                    {"name": "1b", "parts": [{"name": "i", "max_marks": 5, "marks_obtained": None, "part_id": "p_a2"}]},
                    {"name": "1c", "parts": [{"name": "i", "max_marks": 5, "marks_obtained": None, "part_id": "p_a3"}]},
                    {"name": "1d", "parts": [{"name": "i", "max_marks": 5, "marks_obtained": None, "part_id": "p_a4"}]},
                ],
            }
        ]

        # 1. Draft save deduplicates & sorts blank_pages
        draft_resp = self.client.patch('/api/evaluations/draft/', {
            'answer_sheet': self.sheet.id,
            'role': 'assessor',
            'section_results': section_results_payload,
            'mark_positions': [],
            'blank_pages': [1, 1, -2, '1'],
        }, format='json')
        self.assertEqual(draft_resp.status_code, status.HTTP_200_OK)
        self.assertEqual(draft_resp.data['total_marks'], 3)

        eval_db = EvaluationResult.objects.get(answer_sheet=self.sheet, role='assessor')
        self.assertEqual(eval_db.blank_pages, [1])

        # 2. Invalid blank_pages rejected on final submit
        bad_resp = self.client.post('/api/evaluations/', {
            'answer_sheet': self.sheet.id,
            'role': 'assessor',
            'section_results': section_results_payload,
            'mark_positions': [],
            'blank_pages': [0],
        }, format='json')
        self.assertEqual(bad_resp.status_code, status.HTTP_400_BAD_REQUEST)

        # 3. Valid final submit with blank_pages only (no mark_positions) still queues PDF
        submit_resp = self.client.post('/api/evaluations/', {
            'answer_sheet': self.sheet.id,
            'role': 'assessor',
            'section_results': section_results_payload,
            'mark_positions': [],
            'blank_pages': [1],
        }, format='json')
        self.assertIn(submit_resp.status_code, (status.HTTP_200_OK, status.HTTP_201_CREATED))
        self.assertEqual(submit_resp.data['blank_pages'], [1])
        self.assertEqual(submit_resp.data['total_marks'], 3)
        mock_pdf_task.assert_called()

        eval_db.refresh_from_db()
        self.assertEqual(eval_db.pdf_status, 'pending')

        # 4. Run pdf_worker synchronously and verify BLANK PAGE stamp on generated PDF
        process_pdf_task(eval_db.pk)
        eval_db.refresh_from_db()
        self.assertEqual(eval_db.pdf_status, 'completed')
        self.assertTrue(eval_db.marked_pdf_path)

        full_pdf_path = os.path.join(_TEST_MEDIA_DIR, eval_db.marked_pdf_path)
        self.assertTrue(os.path.exists(full_pdf_path))
        page1_text = PdfReader(full_pdf_path).pages[0].extract_text()
        self.assertIn('BLANK PAGE', page1_text)
