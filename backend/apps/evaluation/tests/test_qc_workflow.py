import io
import os
import shutil
import tempfile
from unittest.mock import patch

from django.core.files.base import ContentFile
from django.test import override_settings
from rest_framework import status
from rest_framework.test import APITestCase
from reportlab.pdfgen import canvas
from reportlab.lib.pagesizes import letter

from apps.audit.models import AuditLog
from apps.evaluation.models import (
    BundleAssignment, EvaluationResult, EvaluationVersion, QCFlag,
)
from apps.evaluation.pdf_worker import process_pdf_task
from apps.scanning.models import AnswerSheet, Bundle, MarkingScheme, Subject
from apps.users.models import User


_QC_TEST_MEDIA = tempfile.mkdtemp(prefix='examscan_qc_test_')


def _make_dummy_pdf_bytes():
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=letter)
    c.drawString(72, 720, 'Dummy Exam Sheet Page 1')
    c.showPage()
    c.save()
    return buf.getvalue()


@override_settings(MEDIA_ROOT=_QC_TEST_MEDIA)
class QCWorkflowE2ETest(APITestCase):
    """
    End-to-end verification for question-level Quality Check (QC):
    - Flag two parts (one with message, one with no message) + leave one part unflagged
    - Original assessor can view and edit only flagged parts; another assessor gets 403
    - Backend rejects any change to an unflagged mark or unflagged badge
    - Scheme edits after submission cannot redirect a flag
    - Submit correction creates v2, recalculates best-N & extra-answer asterisk,
      generates v2 marked PDF while preserving v1 evaluation & v1 PDF
    - Repeated submit clicks create only one correction
    - Status, history, marks_before/marks_after, and AuditLog are recorded
    """

    @classmethod
    def tearDownClass(cls):
        super().tearDownClass()
        if os.path.exists(_QC_TEST_MEDIA):
            shutil.rmtree(_QC_TEST_MEDIA, ignore_errors=True)

    def setUp(self):
        self.assessor = User.objects.create_user(
            username='qc_assessor',
            password='password123',
            role='teacher',
            full_name='Original Assessor',
            email='qc_assessor@example.com',
        )
        self.other_assessor = User.objects.create_user(
            username='qc_other_teacher',
            password='password123',
            role='teacher',
            full_name='Other Teacher',
            email='qc_other@example.com',
        )
        self.moderator = User.objects.create_user(
            username='qc_moderator',
            password='password123',
            role='teacher',
            full_name='Bundle Moderator',
            email='qc_mod@example.com',
        )
        self.exam_dept = User.objects.create_user(
            username='qc_exam_dept',
            password='password123',
            role='exam_dept',
            full_name='Exam Dept Officer',
            email='qc_dept@example.com',
        )

        self.subject = Subject.objects.create(
            subject_name='Embedded Systems',
            subject_code='EC501_QC',
            department='Electronics',
            semester=5,
        )
        # Q2 has rule 'any' 2 out of 3 parts (max 5 each -> max 10)
        self.scheme_sections = [
            {
                'name': 'Q2',
                'rule': 'any',
                'rule_count': 2,
                'sub_questions': [
                    {'name': 'b', 'parts': [{'name': 'i', 'max_marks': 5, 'part_id': 'part_q2_b_i'}]},
                    {'name': 'b2', 'parts': [{'name': 'ii', 'max_marks': 5, 'part_id': 'part_q2_b_ii'}]},
                    {'name': 'c', 'parts': [{'name': 'i', 'max_marks': 5, 'part_id': 'part_q2_c_i'}]},
                ],
            }
        ]
        self.scheme = MarkingScheme.objects.create(
            subject=self.subject,
            total_marks=10,
            sections=self.scheme_sections,
        )
        self.bundle = Bundle.objects.create(
            subject=self.subject,
            bundle_number='BND_QC_01',
            total_sheets=1,
            academic_year='2025-26',
            status='submitted',
            created_by=self.exam_dept,
        )
        BundleAssignment.objects.create(
            bundle=self.bundle,
            assessor=self.assessor,
            moderator=self.moderator,
        )
        self.sheet = AnswerSheet.objects.create(
            bundle=self.bundle,
            token='QC_TOKEN_01',
            assigned_teacher=self.assessor,
            status='assigned',
            pdf_version=1,
        )
        self.sheet.pdf_file.save('qc_sheet.pdf', ContentFile(_make_dummy_pdf_bytes()), save=True)

        # Initial submission by original assessor:
        # part_q2_b_i = 4, part_q2_b_ii = 3, part_q2_c_i = 2 (extra!) -> total = 7
        self.initial_sections = [
            {
                'name': 'Q2',
                'rule': 'any',
                'rule_count': 2,
                'sub_questions': [
                    {'name': 'b', 'parts': [{'name': 'i', 'max_marks': 5, 'part_id': 'part_q2_b_i', 'marks_obtained': 4}]},
                    {'name': 'b2', 'parts': [{'name': 'ii', 'max_marks': 5, 'part_id': 'part_q2_b_ii', 'marks_obtained': 3}]},
                    {'name': 'c', 'parts': [{'name': 'i', 'max_marks': 5, 'part_id': 'part_q2_c_i', 'marks_obtained': 2}]},
                ],
            }
        ]
        self.initial_positions = [
            {'question_id': 'part_q2_b_i', 'part_id': 'part_q2_b_i', 'label': 'Q2(b)(i)', 'value': 4, 'page': 1, 'x_percent': 20, 'y_percent': 25},
            {'question_id': 'part_q2_b_ii', 'part_id': 'part_q2_b_ii', 'label': 'Q2(b2)(ii)', 'value': 3, 'page': 1, 'x_percent': 40, 'y_percent': 45},
            {'question_id': 'part_q2_c_i', 'part_id': 'part_q2_c_i', 'label': 'Q2(c)(i)', 'value': 2, 'page': 1, 'x_percent': 60, 'y_percent': 65},
        ]

        with patch('apps.evaluation.pdf_worker.submit_pdf_task', side_effect=process_pdf_task):
            self.client.force_authenticate(user=self.assessor)
            res = self.client.post('/api/evaluations/', {
                'answer_sheet': self.sheet.id,
                'section_results': self.initial_sections,
                'mark_positions': self.initial_positions,
                'pdf_version_at_grading': 1,
                'role': 'assessor',
            }, format='json')
            self.assertEqual(res.status_code, status.HTTP_201_CREATED)

        self.eval_obj = EvaluationResult.objects.get(answer_sheet=self.sheet, role='assessor')
        self.assertEqual(self.eval_obj.total_marks, 7)
        self.assertTrue(self.eval_obj.marked_pdf_path)
        self.v1_pdf_rel = self.eval_obj.marked_pdf_path
        self.v1_pdf_abs = os.path.join(_QC_TEST_MEDIA, self.v1_pdf_rel)
        self.assertTrue(os.path.exists(self.v1_pdf_abs))
        with open(self.v1_pdf_abs, 'rb') as f:
            self.v1_pdf_bytes = f.read()

    def test_full_qc_workflow_and_restrictions(self):
        # 1. Exam Dept lists papers and flags 2 parts:
        #    - part_q2_b_i with a message
        #    - part_q2_c_i with NO message
        #    - part_q2_b_ii remains UNFLAGGED
        self.client.force_authenticate(user=self.exam_dept)
        list_res = self.client.get('/api/evaluations/qc/papers/')
        self.assertEqual(list_res.status_code, 200)
        self.assertEqual(len(list_res.data['results']), 1)

        flag_res = self.client.post(f'/api/evaluations/qc/papers/{self.sheet.id}/flag/', {
            'flags': [
                {'question_id': 'part_q2_b_i', 'message': 'Recheck step marks'},
                {'question_id': 'part_q2_c_i'},  # no message
            ],
        }, format='json')
        self.assertEqual(flag_res.status_code, 201)
        self.assertEqual(len(flag_res.data['flags']), 2)
        self.assertEqual(flag_res.data['flags'][1]['message'], '')

        # 2. Mutate the MarkingScheme after flagging — verify saved paper parts still govern QC
        self.scheme.sections = [
            {
                'name': 'Q9',
                'rule': 'all',
                'sub_questions': [{'name': 'z', 'parts': [{'name': 'i', 'max_marks': 10, 'part_id': 'completely_new_id'}]}],
            }
        ]
        self.scheme.save()

        # 3. Another assessor CANNOT view or submit QC correction for this paper
        self.client.force_authenticate(user=self.other_assessor)
        self.assertEqual(self.client.get(f'/api/evaluations/qc/papers/{self.sheet.id}/').status_code, 403)
        self.assertEqual(
            self.client.post(f'/api/evaluations/qc/papers/{self.sheet.id}/submit-correction/', {
                'section_results': self.initial_sections,
            }, format='json').status_code,
            403,
        )

        # 4. Original assessor sees paper in /qc/my-papers/
        self.client.force_authenticate(user=self.assessor)
        my_res = self.client.get('/api/evaluations/qc/my-papers/')
        self.assertEqual(my_res.status_code, 200)
        self.assertEqual(len(my_res.data['results']), 1)
        self.assertEqual(my_res.data['results'][0]['active_flag_count'], 2)

        # 5. Backend REJECTS attempt to change unflagged mark (part_q2_b_ii: 3 -> 5)
        tampered_sections = [
            {
                'name': 'Q2',
                'rule': 'any',
                'rule_count': 2,
                'sub_questions': [
                    {'name': 'b', 'parts': [{'name': 'i', 'max_marks': 5, 'part_id': 'part_q2_b_i', 'marks_obtained': 1}]},
                    {'name': 'b2', 'parts': [{'name': 'ii', 'max_marks': 5, 'part_id': 'part_q2_b_ii', 'marks_obtained': 5}]},
                    {'name': 'c', 'parts': [{'name': 'i', 'max_marks': 5, 'part_id': 'part_q2_c_i', 'marks_obtained': 4}]},
                ],
            }
        ]
        bad_mark_res = self.client.post(f'/api/evaluations/qc/papers/{self.sheet.id}/submit-correction/', {
            'section_results': tampered_sections,
            'mark_positions': self.initial_positions,
        }, format='json')
        self.assertEqual(bad_mark_res.status_code, 400)
        self.eval_obj.refresh_from_db()
        self.assertEqual(self.eval_obj.version, 1)
        self.assertEqual(self.eval_obj.total_marks, 7)

        # 6. Backend REJECTS attempt to move/modify unflagged badge (part_q2_b_ii x_percent: 40 -> 80)
        tampered_positions = [
            {'question_id': 'part_q2_b_i', 'part_id': 'part_q2_b_i', 'label': 'Q2(b)(i)', 'value': 1, 'page': 1, 'x_percent': 20, 'y_percent': 25},
            {'question_id': 'part_q2_b_ii', 'part_id': 'part_q2_b_ii', 'label': 'Q2(b2)(ii)', 'value': 3, 'page': 1, 'x_percent': 80, 'y_percent': 45},
            {'question_id': 'part_q2_c_i', 'part_id': 'part_q2_c_i', 'label': 'Q2(c)(i)', 'value': 4, 'page': 1, 'x_percent': 60, 'y_percent': 65},
        ]
        valid_sections = [
            {
                'name': 'Q2',
                'rule': 'any',
                'rule_count': 2,
                'sub_questions': [
                    # Flagged: 4 -> 1.5
                    {'name': 'b', 'parts': [{'name': 'i', 'max_marks': 5, 'part_id': 'part_q2_b_i', 'marks_obtained': 1.5}]},
                    # Unflagged: stays 3!
                    {'name': 'b2', 'parts': [{'name': 'ii', 'max_marks': 5, 'part_id': 'part_q2_b_ii', 'marks_obtained': 3}]},
                    # Flagged: 2 -> 4.5
                    {'name': 'c', 'parts': [{'name': 'i', 'max_marks': 5, 'part_id': 'part_q2_c_i', 'marks_obtained': 4.5}]},
                ],
            }
        ]
        bad_badge_res = self.client.post(f'/api/evaluations/qc/papers/{self.sheet.id}/submit-correction/', {
            'section_results': valid_sections,
            'mark_positions': tampered_positions,
        }, format='json')
        self.assertEqual(bad_badge_res.status_code, 400)

        # 7. Valid correction submit:
        #    part_q2_b_i: 4 -> 1.5 (now lowest, so it becomes *extra!)
        #    part_q2_b_ii (unflagged): stays 3 (now counts in top 2!)
        #    part_q2_c_i: 2 -> 4.5 (previously extra, now counts in top 2!)
        #    New total = ceil(4.5 + 3) = 8!
        valid_positions = [
            {'question_id': 'part_q2_b_i', 'part_id': 'part_q2_b_i', 'label': 'Q2(b)(i)', 'value': 1.5, 'page': 1, 'x_percent': 22, 'y_percent': 28},
            {'question_id': 'part_q2_b_ii', 'part_id': 'part_q2_b_ii', 'label': 'Q2(b2)(ii)', 'value': 3, 'page': 1, 'x_percent': 40, 'y_percent': 45},
            {'question_id': 'part_q2_c_i', 'part_id': 'part_q2_c_i', 'label': 'Q2(c)(i)', 'value': 4.5, 'page': 1, 'x_percent': 60, 'y_percent': 65},
        ]
        with patch('apps.evaluation.pdf_worker.submit_pdf_task', side_effect=process_pdf_task):
            ok_res = self.client.post(f'/api/evaluations/qc/papers/{self.sheet.id}/submit-correction/', {
                'section_results': valid_sections,
                'mark_positions': valid_positions,
            }, format='json')
        self.assertEqual(ok_res.status_code, 200)
        self.assertEqual(ok_res.data['evaluation']['version'], 2)
        self.assertEqual(ok_res.data['evaluation']['total_marks'], 8)
        self.assertEqual(ok_res.data['evaluation']['excluded_part_ids'], ['part_q2_b_i'])

        # 8. Repeated click on Submit must create only ONE correction (rejected!)
        dup_res = self.client.post(f'/api/evaluations/qc/papers/{self.sheet.id}/submit-correction/', {
            'section_results': valid_sections,
            'mark_positions': valid_positions,
        }, format='json')
        self.assertEqual(dup_res.status_code, 400)
        self.assertEqual(EvaluationVersion.objects.filter(evaluation=self.eval_obj).count(), 2)

        # 9. Reopen paper & verify corrected total, badges, PDFs, preserved v1, flags, and audit logs
        detail_res = self.client.get(f'/api/evaluations/qc/papers/{self.sheet.id}/')
        self.assertEqual(detail_res.status_code, 200)
        self.assertEqual(detail_res.data['evaluation']['total_marks'], 8)
        self.assertEqual(detail_res.data['evaluation']['version'], 2)
        self.assertNotEqual(detail_res.data['evaluation']['marked_pdf_path'], self.v1_pdf_rel)

        # Original v1 PDF is still intact on disk with exact same bytes
        self.assertTrue(os.path.exists(self.v1_pdf_abs))
        with open(self.v1_pdf_abs, 'rb') as f:
            self.assertEqual(f.read(), self.v1_pdf_bytes)

        # v2 PDF also exists on disk
        v2_pdf_abs = os.path.join(_QC_TEST_MEDIA, detail_res.data['evaluation']['marked_pdf_path'])
        self.assertTrue(os.path.exists(v2_pdf_abs))

        # Check preserved v1 snapshot
        v1 = EvaluationVersion.objects.get(evaluation=self.eval_obj, version_number=1)
        self.assertEqual(v1.total_marks, 7)
        self.assertEqual(v1.marked_pdf_path, self.v1_pdf_rel)

        # Check flag status, marks_before/marks_after, and status_history
        flags_by_qid = {f['question_id']: f for f in detail_res.data['flags']}
        self.assertEqual(flags_by_qid['part_q2_b_i']['status'], 'correction_submitted')
        self.assertEqual(flags_by_qid['part_q2_b_i']['marks_before'], 4)
        self.assertEqual(flags_by_qid['part_q2_b_i']['marks_after'], 1.5)
        self.assertEqual(len(flags_by_qid['part_q2_b_i']['status_history']), 2)
        self.assertEqual(flags_by_qid['part_q2_c_i']['status'], 'correction_submitted')
        self.assertEqual(flags_by_qid['part_q2_c_i']['marks_before'], 2)
        self.assertEqual(flags_by_qid['part_q2_c_i']['marks_after'], 4.5)

        # Check AuditLog entries
        self.assertTrue(AuditLog.objects.filter(action_type='QC_FLAGGED', target_id=str(self.eval_obj.pk)).exists())
        self.assertTrue(AuditLog.objects.filter(action_type='QC_CORRECTED', target_id=str(self.eval_obj.pk)).exists())
