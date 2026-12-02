from copy import deepcopy
import hashlib
import os

from django.conf import settings
from django.db import transaction
from django.http import FileResponse
from django.utils import timezone
from rest_framework import status, generics
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.users.permissions import IsTeacher, IsExamDept
from apps.scanning.models import MarkingScheme, AnswerSheet, Subject, Bundle
from apps.scanning.serializers import MarkingSchemeSerializer
from apps.audit.models import AuditLog
from utils.audit_helper import log_action
from utils.badge_labels import enrich_mark_positions
from utils.scoring import compute_evaluation_score, get_part_stable_id
from .models import (
    EvaluationResult, BundleAssignment, ModerationSample,
    ModerationPaperStatus, Notification, EvaluationVersion, QCFlag,
)
from .serializers import (
    EvaluationResultSerializer, BundleAssignmentSerializer,
    ModerationPaperStatusSerializer, NotificationSerializer,
    BundleAssignmentSummarySerializer, EvaluationVersionSerializer,
    QCFlagSerializer,
)
from . import services


class IsTeacherOrExamDept(IsAuthenticated):
    def has_permission(self, request, view):
        if not super().has_permission(request, view):
            return False
        return request.user.role in ('teacher', 'exam_dept')


def _clean_blank_pages(value):
    """Return a sorted, unique list of positive page numbers from untrusted input."""
    if not isinstance(value, list):
        return []
    pages = set()
    for raw in value:
        if isinstance(raw, bool):
            continue
        try:
            page = int(raw)
        except (TypeError, ValueError):
            continue
        if page >= 1:
            pages.add(page)
    return sorted(pages)


# ─────────────────────────────────────────────────────────
# Marking Scheme Views (unchanged)
# ─────────────────────────────────────────────────────────

class MarkingSchemeListCreateView(generics.ListCreateAPIView):
    queryset = MarkingScheme.objects.select_related('subject').all()
    serializer_class = MarkingSchemeSerializer

    def get_permissions(self):
        if self.request.method == 'POST':
            return [IsExamDept()]
        return [IsAuthenticated()]

    def get_queryset(self):
        qs = super().get_queryset()
        subject_code = self.request.query_params.get('subject_code')
        if subject_code:
            qs = qs.filter(subject__subject_code=subject_code)
        return qs

    def create(self, request, *args, **kwargs):
        subject_code = request.data.get('subject_code')
        subject_name = request.data.get('subject_name')
        department = request.data.get('department', '')
        semester = request.data.get('semester')
        sections = request.data.get('sections')

        if not subject_code or not subject_name or not sections:
            return Response(
                {'error': 'subject_code, subject_name and sections are required.'},
                status=status.HTTP_400_BAD_REQUEST
            )

        subject, created = Subject.objects.get_or_create(
            subject_code=subject_code,
            defaults={
                'subject_name': subject_name,
                'department': department,
                'semester': int(semester) if semester else 1
            }
        )

        if not created and MarkingScheme.objects.filter(subject=subject).exists():
           return Response(
               {'error': f'A marking scheme already exists for subject {subject_code}.'},
               status=status.HTTP_400_BAD_REQUEST
           )

        scheme_data = {
            'subject': subject.id,
            'sections': sections
        }

        serializer = self.get_serializer(data=scheme_data)
        serializer.is_valid(raise_exception=True)
        self.perform_create(serializer)
        headers = self.get_success_headers(serializer.data)
        return Response(serializer.data, status=status.HTTP_201_CREATED, headers=headers)

    def perform_create(self, serializer):
        instance = serializer.save()
        log_action(
            self.request, 'SCAN', 'MarkingScheme', instance.pk,
            new_value=MarkingSchemeSerializer(instance).data,
            notes=f'Marking scheme created for {instance.subject.subject_code}.'
        )


class MarkingSchemeDetailView(generics.RetrieveUpdateAPIView):
    queryset = MarkingScheme.objects.select_related('subject').all()
    serializer_class = MarkingSchemeSerializer

    def get_permissions(self):
        if self.request.method in ('PUT', 'PATCH'):
            return [IsExamDept()]
        return [IsAuthenticated()]

    def update(self, request, *args, **kwargs):
        partial = kwargs.pop('partial', False)
        instance = self.get_object()

        subject_name = request.data.get('subject_name')
        subject_code = request.data.get('subject_code')
        department = request.data.get('department')
        semester = request.data.get('semester')
        sections = request.data.get('sections')

        subject = instance.subject
        subject_updated = False
        if subject_name and subject.subject_name != subject_name:
            subject.subject_name = subject_name
            subject_updated = True
        if subject_code and subject.subject_code != subject_code:
            if Subject.objects.exclude(id=subject.id).filter(subject_code=subject_code).exists():
                 return Response({'error': 'subject_code already in use.'}, status=400)
            subject.subject_code = subject_code
            subject_updated = True
        if department is not None and subject.department != department:
            subject.department = department
            subject_updated = True
        if semester is not None:
            try:
                sem = int(semester)
                if subject.semester != sem:
                    subject.semester = sem
                    subject_updated = True
            except ValueError:
                pass

        if subject_updated:
            subject.save()

        scheme_data = {'subject': subject.id}
        if sections is not None:
             scheme_data['sections'] = sections

        serializer = self.get_serializer(instance, data=scheme_data, partial=partial)
        serializer.is_valid(raise_exception=True)
        self.perform_update(serializer)

        if getattr(instance, '_prefetched_objects_cache', None):
            instance._prefetched_objects_cache = {}

        return Response(serializer.data)

    def perform_update(self, serializer):
        old_data = MarkingSchemeSerializer(self.get_object()).data
        instance = serializer.save()
        log_action(
            self.request, 'EDIT_MARKS', 'MarkingScheme', instance.pk,
            old_value=old_data,
            new_value=MarkingSchemeSerializer(instance).data,
            notes=f'Marking scheme updated for {instance.subject.subject_code}.'
        )


# ─────────────────────────────────────────────────────────
# Evaluation Views (updated for roles)
# ─────────────────────────────────────────────────────────

class EvaluationCreateView(APIView):
    """
    POST /api/evaluations/
    Teacher submits grading. Accepts role param for moderation workflow.
    """
    permission_classes = [IsTeacher]

    def post(self, request):
        answer_sheet_id = request.data.get('answer_sheet')
        mark_positions = request.data.get('mark_positions') or []
        role = request.data.get('role', 'assessor')

        try:
            sheet = AnswerSheet.objects.get(pk=answer_sheet_id)
        except AnswerSheet.DoesNotExist:
            return Response({'error': 'Answer sheet not found.'}, status=status.HTTP_404_NOT_FOUND)

        # Permission: teacher must be assigned (assessor) or moderator
        assignment = getattr(sheet.bundle, 'moderation_assignment', None)
        if assignment:
            if role == 'moderator':
                if request.user != assignment.moderator:
                    return Response({'error': 'Not authorized as moderator.'}, status=403)
                # Moderator can only evaluate moderation samples
                if not sheet.moderation_samples.filter(bundle_assignment=assignment).exists():
                    return Response({'error': 'This paper is not a moderation sample.'}, status=400)
            else:
                if request.user != assignment.assessor:
                    return Response({'error': 'Not authorized as assessor.'}, status=403)
        else:
            # Legacy flow: teacher must be assigned
            if sheet.assigned_teacher != request.user:
                return Response({'error': 'Not assigned to you.'}, status=404)

        # Check if moderator eval is locked
        existing = EvaluationResult.objects.filter(
            answer_sheet=sheet, role=role
        ).first()

        if existing and existing.comparison_locked:
            return Response(
                {'error': 'This evaluation is locked after comparison.'},
                status=status.HTTP_400_BAD_REQUEST
            )

        # If assessor is correcting a failed moderation paper, create revision
        if existing and role == 'assessor' and assignment:
            sample = sheet.moderation_samples.filter(bundle_assignment=assignment).first()
            if sample:
                try:
                    paper_status = sample.comparison_status
                    if paper_status.status == 'FAILED':
                        services.create_evaluation_revision(
                            existing, request.user, reason='Moderation correction'
                        )
                        log_action(
                            request, 'MOD_CORRECTION', 'EvaluationResult', existing.pk,
                            old_value={'total_marks': existing.total_marks},
                            notes=f'Assessor correcting marks after failed moderation.',
                        )
                except ModerationPaperStatus.DoesNotExist:
                    pass

        serializer = EvaluationResultSerializer(
            instance=existing,
            data=request.data,
            partial=(existing is not None),
        )
        serializer.is_valid(raise_exception=True)

        # Keep the printed question label on every badge. Frontends normally
        # send it, but older clients and drafts may not.
        effective_section_results = (
            serializer.validated_data.get('section_results')
            or (existing.section_results if existing else [])
        )
        mark_positions = enrich_mark_positions(mark_positions, effective_section_results)

        # Set authoritative is_extra flag on mark_positions for final submission
        excluded_ids = set(getattr(serializer, '_excluded_part_ids', []))
        for item in mark_positions:
            p_id = item.get('part_id') or item.get('question_id')
            item['is_extra'] = (p_id in excluded_ids)

        if existing:
            old_data = EvaluationResultSerializer(existing).data
            for field, value in serializer.validated_data.items():
                setattr(existing, field, value)
            existing.mark_positions = mark_positions
            existing.total_marks = getattr(serializer, '_computed_total', existing.total_marks)
            existing.is_final = True
            existing.save()
            existing.refresh_from_db()
            instance = existing
            is_new = False
        else:
            instance = serializer.save(
                teacher=request.user,
                role=role,
                pdf_version_at_grading=sheet.pdf_version,
                mark_positions=mark_positions,
                is_final=True,
            )
            is_new = True

        # ── Queue PDF generation in background — do NOT block the response ──
        if (instance.mark_positions or instance.blank_pages) and role == 'assessor':
            instance.pdf_status = 'pending'
            instance.save(update_fields=['pdf_status'])
            from .pdf_worker import submit_pdf_task
            submit_pdf_task(instance.pk)
        else:
            instance.pdf_status = 'skipped'
            instance.save(update_fields=['pdf_status'])

        # Update sheet status — only assessor submissions mark the sheet
        if role == 'assessor':
            sheet.status = 'completed'
            sheet.save(update_fields=['status'])

        action_type = 'GRADE' if is_new else 'EDIT_MARKS'
        log_action(
            request, action_type, 'EvaluationResult', instance.pk,
            old_value=None if is_new else EvaluationResultSerializer(instance).data,
            new_value={
                'total_marks': instance.total_marks,
                'role': instance.role,
                'pdf_status': instance.pdf_status,
                'badge_count': len(mark_positions),
                'blank_page_count': len(instance.blank_pages or []),
            },
            notes=f'Evaluated ({role}) by {request.user.full_name}. Total: {instance.total_marks}.',
        )

        return Response(
            EvaluationResultSerializer(instance).data,
            status=status.HTTP_201_CREATED if is_new else status.HTTP_200_OK,
        )


class EvaluationDetailView(APIView):
    """GET /api/evaluations/{answer_sheet_id}/?role=assessor"""

    def get_permissions(self):
        return [IsTeacherOrExamDept()]

    def get(self, request, answer_sheet_id):
        role = request.query_params.get('role', 'assessor')
        try:
            result = EvaluationResult.objects.select_related(
                'teacher', 'answer_sheet', 'answer_sheet__bundle'
            ).get(answer_sheet_id=answer_sheet_id, role=role)
        except EvaluationResult.DoesNotExist:
            return Response({'error': 'Evaluation result not found.'}, status=404)

        if request.user.role == 'teacher' and result.teacher != request.user:
            # Allow moderators to read assessor evaluations for their assigned bundles
            assignment = getattr(result.answer_sheet.bundle, 'moderation_assignment', None)
            if not (assignment and request.user == assignment.moderator):
                return Response({'error': 'Not authorized.'}, status=403)

        return Response(EvaluationResultSerializer(result).data)


class EvaluationAmendView(APIView):
    """PATCH /api/evaluations/{pk}/amend-marks/ — Exam Dept corrects marks."""
    permission_classes = [IsExamDept]

    def patch(self, request, pk):
        try:
            result = EvaluationResult.objects.select_related(
                'teacher', 'answer_sheet'
            ).get(pk=pk)
        except EvaluationResult.DoesNotExist:
            return Response({'error': 'Evaluation result not found.'}, status=404)

        new_section_results = request.data.get('section_results')
        if not new_section_results:
            return Response({'error': 'section_results is required.'}, status=400)

        serializer = EvaluationResultSerializer(
            result, data={'section_results': new_section_results,
                          'answer_sheet': result.answer_sheet_id,
                          'pdf_version_at_grading': result.pdf_version_at_grading},
            partial=True
        )
        serializer.is_valid(raise_exception=True)

        old_data = {
            'section_results': result.section_results,
            'total_marks': result.total_marks,
        }

        result.section_results = serializer.validated_data['section_results']
        result.total_marks = getattr(serializer, '_computed_total', result.total_marks)
        result.was_amended = True
        result.amended_at = timezone.now()

        # Synchronize mark_positions with amended values and updated asterisks
        part_marks = {}
        for q in result.section_results:
            for sq in q.get('sub_questions', []):
                for p in sq.get('parts', []):
                    p_id = p.get('part_id')
                    val = p.get('marks_obtained')
                    if p_id:
                        part_marks[p_id] = val
                    q_name = q.get('name', '')
                    sq_name = sq.get('name', '')
                    p_name = p.get('name', '')
                    part_marks[f"{q_name}_{sq_name}_{p_name}"] = val

        excluded_ids = set(getattr(serializer, '_excluded_part_ids', []))
        amended_positions = []
        for badge in enrich_mark_positions(result.mark_positions, result.section_results):
            b_copy = dict(badge)
            b_id = b_copy.get('part_id') or b_copy.get('question_id')
            if b_id in part_marks and part_marks[b_id] is not None:
                b_copy['value'] = part_marks[b_id]
            b_copy['is_extra'] = (b_id in excluded_ids)
            amended_positions.append(b_copy)
        result.mark_positions = amended_positions

        # Re-queue marked PDF generation to reflect updated marks and asterisks
        if (result.mark_positions or result.blank_pages) and result.role == 'assessor':
            result.pdf_status = 'pending'
            result.save()
            from .pdf_worker import submit_pdf_task
            submit_pdf_task(result.pk)
        else:
            result.save()

        log_action(
            request, 'AMEND_MARKS', 'EvaluationResult', result.pk,
            old_value=old_data,
            new_value={'section_results': result.section_results, 'total_marks': result.total_marks},
            notes=f'Marks amended by Exam Dept. New total: {result.total_marks}.'
        )

        return Response(EvaluationResultSerializer(result).data)


class SaveEvaluationDraftView(APIView):
    """PATCH /api/evaluations/draft/ — Auto-save draft with role support."""
    permission_classes = [IsTeacher]

    def patch(self, request):
        answer_sheet_id = request.data.get('answer_sheet')
        section_results = request.data.get('section_results', [])
        mark_positions = request.data.get('mark_positions', [])
        role = request.data.get('role', 'assessor')

        try:
            sheet = AnswerSheet.objects.get(pk=answer_sheet_id)
        except AnswerSheet.DoesNotExist:
            return Response({'error': 'Answer sheet not found.'}, status=404)

        # Verify authorization
        assignment = getattr(sheet.bundle, 'moderation_assignment', None)
        if assignment:
            if role == 'moderator' and request.user != assignment.moderator:
                return Response({'error': 'Not authorized.'}, status=403)
            elif role == 'assessor' and request.user != assignment.assessor:
                return Response({'error': 'Not authorized.'}, status=403)
        elif sheet.assigned_teacher != request.user:
            return Response({'error': 'Not authorized.'}, status=403)

        # Check if locked
        existing = EvaluationResult.objects.filter(
            answer_sheet=sheet, role=role
        ).first()
        if existing and existing.comparison_locked:
            return Response({'error': 'Evaluation locked.'}, status=400)

        # Compute total using authoritative scoring
        from utils.scoring import compute_evaluation_score
        scoring_res = compute_evaluation_score(section_results)
        total = scoring_res['total_marks']
        clean_section_results = scoring_res['section_results']
        mark_positions = enrich_mark_positions(mark_positions, clean_section_results)

        # Ensure draft badges do not display final asterisk
        draft_mark_positions = []
        for pos in mark_positions:
            p_copy = dict(pos)
            p_copy['is_extra'] = False
            draft_mark_positions.append(p_copy)

        defaults = {
            'teacher': request.user,
            'section_results': clean_section_results,
            'mark_positions': draft_mark_positions,
            'total_marks': total,
            'pdf_version_at_grading': sheet.pdf_version,
        }
        if 'blank_pages' in request.data:
            defaults['blank_pages'] = _clean_blank_pages(request.data.get('blank_pages'))

        result, created = EvaluationResult.objects.update_or_create(
            answer_sheet=sheet,
            role=role,
            defaults=defaults,
        )

        if sheet.status == 'assigned':
            sheet.status = 'under_evaluation'
            sheet.save(update_fields=['status'])

        return Response({'status': 'draft_saved', 'total_marks': total})


class MarkedPDFView(APIView):
    """GET /api/evaluations/{pk}/marked-pdf/"""
    def get_permissions(self):
        return [IsTeacherOrExamDept()]

    def get(self, request, pk):
        try:
            result = EvaluationResult.objects.select_related(
                'answer_sheet', 'answer_sheet__bundle'
            ).get(pk=pk)
        except EvaluationResult.DoesNotExist:
            return Response({'error': 'Not found.'}, status=404)

        if request.user.role == 'teacher' and result.teacher != request.user:
            # Allow moderators to view assessor's marked PDF for their assigned bundles
            assignment = getattr(result.answer_sheet.bundle, 'moderation_assignment', None)
            if not (assignment and request.user == assignment.moderator):
                return Response({'error': 'Forbidden.'}, status=403)

        pdf_rel_path = result.marked_pdf_path
        version_param = request.query_params.get('version')
        if version_param:
            try:
                ver_num = int(version_param)
                ver_obj = EvaluationVersion.objects.filter(
                    evaluation=result, version_number=ver_num
                ).first()
                if not ver_obj or not ver_obj.marked_pdf_path:
                    return Response({'error': f'Marked PDF for version {ver_num} not found.'}, status=404)
                pdf_rel_path = ver_obj.marked_pdf_path
            except (TypeError, ValueError):
                return Response({'error': 'Invalid version parameter.'}, status=400)

        if not pdf_rel_path:
            return Response({'error': 'Marked PDF not yet generated.'}, status=404)

        full_path = os.path.join(settings.MEDIA_ROOT, pdf_rel_path)
        if not os.path.exists(full_path):
            return Response({'error': 'Marked PDF file not found on disk.'}, status=404)

        response = FileResponse(open(full_path, 'rb'), content_type='application/pdf')
        response['Content-Disposition'] = f'inline; filename="marked_{pk}.pdf"'
        return response


class VerifyMarkedPDFView(APIView):
    """GET /api/evaluations/{pk}/verify-pdf/"""
    permission_classes = [IsExamDept]

    def get(self, request, pk):
        try:
            result = EvaluationResult.objects.get(pk=pk)
        except EvaluationResult.DoesNotExist:
            return Response({'error': 'Not found.'}, status=404)

        if not result.marked_pdf_path:
            return Response({'error': 'No marked PDF for this evaluation.'}, status=404)

        full_path = os.path.join(settings.MEDIA_ROOT, result.marked_pdf_path)
        if not os.path.exists(full_path):
            return Response({'error': 'Marked PDF missing from disk.'}, status=404)

        with open(full_path, 'rb') as f:
            computed_hash = hashlib.sha256(f.read()).hexdigest()

        log_entry = AuditLog.objects.filter(
            action_type='GRADE', target_model='EvaluationResult', target_id=str(pk),
        ).order_by('-performed_at').first()

        stored_hash = None
        if log_entry and log_entry.new_value:
            stored_hash = log_entry.new_value.get('pdf_sha256')

        return Response({
            'verified': stored_hash is not None,
            'stored_hash': stored_hash,
            'computed_hash': computed_hash,
            'match': stored_hash == computed_hash,
        })


class PDFStatusView(APIView):
    """GET /api/evaluations/{pk}/pdf-status/"""
    permission_classes = [IsTeacherOrExamDept]

    def get(self, request, pk):
        try:
            result = EvaluationResult.objects.only(
                'pdf_status', 'marked_pdf_path', 'pdf_error'
            ).get(pk=pk)
        except EvaluationResult.DoesNotExist:
            return Response({'error': 'Not found.'}, status=404)
        return Response({
            'pdf_status': result.pdf_status,
            'marked_pdf_path': result.marked_pdf_path or None,
            'has_error': bool(result.pdf_error),
            'pdf_error': result.pdf_error,
        })


# ─────────────────────────────────────────────────────────
# Bundle Assignment (Moderation)
# ─────────────────────────────────────────────────────────

class BundleAssignmentCreateView(APIView):
    """POST /api/bundles/{pk}/assign-moderation/ — Exam dept assigns assessor + moderator."""
    permission_classes = [IsExamDept]

    def post(self, request, pk):
        try:
            bundle = Bundle.objects.get(pk=pk, status='submitted')
        except Bundle.DoesNotExist:
            return Response({'error': 'Submitted bundle not found.'}, status=404)

        if hasattr(bundle, 'moderation_assignment'):
            return Response({'error': 'Bundle already has an assignment.'}, status=400)

        assessor_id = request.data.get('assessor_id')
        moderator_id = request.data.get('moderator_id')

        if not assessor_id or not moderator_id:
            return Response({'error': 'assessor_id and moderator_id required.'}, status=400)

        if str(assessor_id) == str(moderator_id):
            return Response({'error': 'Assessor and moderator must be different.'}, status=400)

        from apps.users.models import User
        try:
            assessor = User.objects.get(pk=assessor_id, role='teacher')
            moderator = User.objects.get(pk=moderator_id, role='teacher')
        except User.DoesNotExist:
            return Response({'error': 'Teacher not found.'}, status=404)

        assignment = services.create_bundle_assignment(request, bundle, assessor, moderator)

        return Response(
            BundleAssignmentSerializer(assignment).data,
            status=status.HTTP_201_CREATED,
        )


class RequestComparisonView(APIView):
    """POST /api/moderation/{bundle_id}/request-comparison/"""
    permission_classes = [IsTeacher]

    def post(self, request, bundle_id):
        try:
            assignment = BundleAssignment.objects.select_related(
                'bundle', 'assessor', 'moderator'
            ).get(bundle_id=bundle_id)
        except BundleAssignment.DoesNotExist:
            return Response({'error': 'No moderation assignment found.'}, status=404)

        if request.user != assignment.assessor:
            return Response({'error': 'Only the assessor can request comparison.'}, status=403)

        from django.db.models import Q
        # Check assessor has evaluated all moderation papers
        sample_ids = list(assignment.samples.values_list('answer_sheet_id', flat=True))
        assessor_eval_count = EvaluationResult.objects.filter(
            Q(is_final=True) | Q(answer_sheet__status='completed'),
            answer_sheet_id__in=sample_ids, role='assessor', teacher=assignment.assessor
        ).count()
        if assessor_eval_count < len(sample_ids):
            return Response({
                'error': 'You must evaluate all moderation papers first.',
                'evaluated': assessor_eval_count,
                'total': len(sample_ids),
            }, status=400)

        # Check moderator completion
        is_complete, missing = services.check_moderator_completion(assignment)
        if not is_complete:
            # Send reminder notification
            Notification.objects.create(
                recipient=assignment.moderator,
                event_type='MODERATION_INCOMPLETE',
                message=f'Assessor has requested comparison for Bundle '
                        f'#{assignment.bundle.bundle_number}. '
                        f'{missing} paper(s) still need your evaluation.',
                bundle=assignment.bundle,
            )
            log_action(
                request, 'MOD_REQUESTED', 'BundleAssignment', assignment.pk,
                notes=f'Comparison blocked: moderator has {missing} papers remaining.',
            )
            return Response({
                'status': 'BLOCKED',
                'message': f'Moderator has not completed evaluation. {missing} paper(s) remaining. A reminder has been sent.',
                'missing_count': missing,
            })

        # Run comparison
        log_action(
            request, 'MOD_REQUESTED', 'BundleAssignment', assignment.pk,
            notes='Comparison requested and executed.',
        )
        result = services.run_moderation_comparison(request, assignment)
        return Response(result)


class ModerationStatusView(APIView):
    """GET /api/moderation/{bundle_id}/status/"""
    permission_classes = [IsTeacherOrExamDept]

    def get(self, request, bundle_id):
        try:
            assignment = BundleAssignment.objects.select_related(
                'bundle', 'assessor', 'moderator'
            ).get(bundle_id=bundle_id)
        except BundleAssignment.DoesNotExist:
            return Response({'error': 'No moderation assignment.'}, status=404)

        # Build per-paper status
        samples = assignment.samples.select_related('answer_sheet').all()
        paper_statuses = []
        for sample in samples:
            try:
                ps = sample.comparison_status
                paper_statuses.append(ModerationPaperStatusSerializer(ps).data)
            except ModerationPaperStatus.DoesNotExist:
                paper_statuses.append({
                    'paper_id': sample.answer_sheet_id,
                    'token': sample.answer_sheet.token,
                    'status': 'PENDING',
                    'assessor_total': None, 'moderator_total': None,
                    'allowed_difference': None,
                    'question_comparison': [], 'compared_at': None,
                })

        from django.db.models import Q
        # Check eval completion
        sample_ids = [s.answer_sheet_id for s in samples]
        assessor_evals = EvaluationResult.objects.filter(
            Q(is_final=True) | Q(answer_sheet__status='completed'),
            answer_sheet_id__in=sample_ids, role='assessor'
        )
        moderator_evals = EvaluationResult.objects.filter(
            answer_sheet_id__in=sample_ids, role='moderator', is_final=True
        )
        assessor_done = assessor_evals.count()
        moderator_done = moderator_evals.count()
        assessor_eval_ids = set(assessor_evals.values_list('answer_sheet_id', flat=True))
        moderator_eval_ids = set(moderator_evals.values_list('answer_sheet_id', flat=True))

        # Determine bundle moderation state
        if assignment.moderation_passed:
            bundle_mod_status = 'UNLOCKED'
        elif assignment.moderation_completed and not assignment.moderation_passed:
            bundle_mod_status = 'FAILED'
        elif assignment.moderation_requested_at:
            bundle_mod_status = 'COMPARISON_REQUESTED'
        else:
            bundle_mod_status = 'PENDING'

        return Response({
            'assignment': BundleAssignmentSummarySerializer(assignment).data,
            'bundle_status': bundle_mod_status,
            'sample_count': len(sample_ids),
            'sample_sheet_ids': sample_ids,
            'assessor_evaluated': assessor_done,
            'moderator_evaluated': moderator_done,
            'assessor_evaluated_sheet_ids': list(assessor_eval_ids),
            'moderator_evaluated_sheet_ids': list(moderator_eval_ids),
            'papers': paper_statuses,
        })


# ─────────────────────────────────────────────────────────
# Teacher Bundle Views (Assessment / Moderation split)
# ─────────────────────────────────────────────────────────

class TeacherAssessmentBundlesView(APIView):
    """GET /api/teacher/bundles/assessment/"""
    permission_classes = [IsTeacher]

    def get(self, request):
        from apps.scanning.serializers import BundleSerializer
        # Bundles where user is assessor (via BundleAssignment) OR legacy assigned
        mod_bundle_ids = BundleAssignment.objects.filter(
            assessor=request.user
        ).values_list('bundle_id', flat=True)

        legacy_bundle_ids = AnswerSheet.objects.filter(
            assigned_teacher=request.user
        ).values_list('bundle_id', flat=True).distinct()

        all_ids = set(mod_bundle_ids) | set(legacy_bundle_ids)

        bundles = Bundle.objects.filter(id__in=all_ids).select_related('subject', 'created_by')
        return Response(BundleSerializer(bundles, many=True).data)


class TeacherModerationBundlesView(APIView):
    """GET /api/teacher/bundles/moderation/"""
    permission_classes = [IsTeacher]

    def get(self, request):
        from apps.scanning.serializers import BundleSerializer
        bundle_ids = BundleAssignment.objects.filter(
            moderator=request.user
        ).values_list('bundle_id', flat=True)

        bundles = Bundle.objects.filter(id__in=bundle_ids).select_related('subject', 'created_by')
        return Response(BundleSerializer(bundles, many=True).data)


# ─────────────────────────────────────────────────────────
# Notification Views
# ─────────────────────────────────────────────────────────

class NotificationListView(APIView):
    """GET /api/notifications/"""
    permission_classes = [IsAuthenticated]

    def get(self, request):
        notifs = Notification.objects.filter(recipient=request.user)[:50]
        return Response(NotificationSerializer(notifs, many=True).data)


class NotificationMarkReadView(APIView):
    """PATCH /api/notifications/{pk}/read/"""
    permission_classes = [IsAuthenticated]

    def patch(self, request, pk):
        try:
            n = Notification.objects.get(pk=pk, recipient=request.user)
        except Notification.DoesNotExist:
            return Response({'error': 'Not found.'}, status=404)
        n.is_read = True
        n.save(update_fields=['is_read'])
        return Response({'status': 'ok'})


class NotificationMarkAllReadView(APIView):
    """PATCH /api/notifications/read-all/"""
    permission_classes = [IsAuthenticated]

    def patch(self, request):
        Notification.objects.filter(
            recipient=request.user, is_read=False
        ).update(is_read=True)
        return Response({'status': 'ok'})


# ─────────────────────────────────────────────────────────
# Critical Assessment (High-Score Auto-Moderation)
# ─────────────────────────────────────────────────────────

class TriggerCriticalAssessmentView(APIView):
    """POST /api/bundles/{bundle_id}/trigger-critical-assessment/"""
    permission_classes = [IsTeacher]

    def post(self, request, bundle_id):
        try:
            bundle = Bundle.objects.select_related('subject').get(pk=bundle_id)
        except Bundle.DoesNotExist:
            return Response({'error': 'Bundle not found.'}, status=404)

        assignment = getattr(bundle, 'moderation_assignment', None)
        if not assignment:
            return Response({'error': 'No moderation assignment for this bundle.'}, status=400)

        if request.user != assignment.assessor:
            return Response({'error': 'Only the assessor can trigger critical assessment.'}, status=403)

        if not assignment.moderation_passed:
            return Response({'error': 'Random moderation must pass before critical assessment.'}, status=400)

        if assignment.critical_assessment_triggered:
            return Response({'error': 'Critical assessment already triggered.'}, status=400)

        # Check all sheets are completed
        total = bundle.answer_sheets.count()
        completed = bundle.answer_sheets.filter(status='completed').count()
        if completed < total:
            return Response({
                'error': f'Not all sheets completed. {completed}/{total} done.',
            }, status=400)

        try:
            result = services.trigger_critical_assessment(request, bundle, assignment)
        except ValueError as e:
            return Response({'error': str(e)}, status=400)

        return Response(result, status=status.HTTP_200_OK)


class CriticalAssessmentStatusView(APIView):
    """GET /api/bundles/{bundle_id}/critical-assessment-status/"""
    permission_classes = [IsTeacherOrExamDept]

    def get(self, request, bundle_id):
        try:
            assignment = BundleAssignment.objects.select_related(
                'bundle', 'assessor', 'moderator'
            ).get(bundle_id=bundle_id)
        except BundleAssignment.DoesNotExist:
            return Response({'error': 'No moderation assignment.'}, status=404)

        high_score_samples = assignment.samples.filter(
            sample_type='high_score'
        ).select_related('answer_sheet').all()

        if not high_score_samples.exists():
            return Response({
                'triggered': assignment.critical_assessment_triggered,
                'passed': assignment.critical_assessment_passed,
                'high_score_count': 0,
                'moderator_verified': 0,
                'papers': [],
            })

        sample_sheet_ids = [s.answer_sheet_id for s in high_score_samples]

        # Check moderator evaluations
        moderator_eval_ids = set(
            EvaluationResult.objects.filter(
                answer_sheet_id__in=sample_sheet_ids,
                role='moderator',
            ).values_list('answer_sheet_id', flat=True)
        )

        # Get assessor evaluations for totals
        assessor_evals = {
            ev.answer_sheet_id: ev
            for ev in EvaluationResult.objects.filter(
                answer_sheet_id__in=sample_sheet_ids,
                role='assessor',
            )
        }

        # Get comparison statuses
        paper_statuses = {}
        for sample in high_score_samples:
            try:
                ps = sample.comparison_status
                paper_statuses[sample.answer_sheet_id] = {
                    'status': ps.status,
                    'assessor_total': ps.assessor_total,
                    'moderator_total': ps.moderator_total,
                    'allowed_difference': ps.allowed_difference,
                    'question_comparison': ps.question_comparison,
                    'compared_at': ps.compared_at,
                }
            except ModerationPaperStatus.DoesNotExist:
                pass

        # Get verification records
        from .models import CriticalAssessmentVerification
        verifications = {}
        for sample in high_score_samples:
            try:
                v = sample.critical_verification
                verifications[sample.answer_sheet_id] = {
                    'changed_questions': v.changed_questions,
                    'moderator_total': v.moderator_total,
                }
            except CriticalAssessmentVerification.DoesNotExist:
                pass

        papers = []
        for sample in high_score_samples:
            sheet = sample.answer_sheet
            assessor_ev = assessor_evals.get(sheet.id)
            papers.append({
                'paper_id': sheet.id,
                'token': sheet.token,
                'sample_id': sample.id,
                'assessor_total': assessor_ev.total_marks if assessor_ev else None,
                'moderator_verified': sheet.id in moderator_eval_ids,
                'comparison': paper_statuses.get(sheet.id),
                'verification': verifications.get(sheet.id),
            })

        return Response({
            'triggered': assignment.critical_assessment_triggered,
            'passed': assignment.critical_assessment_passed,
            'high_score_count': len(sample_sheet_ids),
            'moderator_verified': len(moderator_eval_ids & set(sample_sheet_ids)),
            'papers': papers,
        })


class VerifyHighScoreView(APIView):
    """POST /api/evaluations/{sheet_id}/verify-high-score/"""
    permission_classes = [IsTeacher]

    def post(self, request, sheet_id):
        from math import ceil as _ceil
        from .models import CriticalAssessmentVerification

        try:
            sheet = AnswerSheet.objects.get(pk=sheet_id)
        except AnswerSheet.DoesNotExist:
            return Response({'error': 'Answer sheet not found.'}, status=404)

        assignment = getattr(sheet.bundle, 'moderation_assignment', None)
        if not assignment:
            return Response({'error': 'No moderation assignment.'}, status=400)

        if request.user != assignment.moderator:
            return Response({'error': 'Only the moderator can verify.'}, status=403)

        # Check sheet is a high-score sample
        sample = ModerationSample.objects.filter(
            bundle_assignment=assignment,
            answer_sheet=sheet,
            sample_type='high_score',
        ).first()
        if not sample:
            return Response({'error': 'This paper is not a high-score sample.'}, status=400)

        section_results = request.data.get('section_results')
        if not section_results:
            return Response({'error': 'section_results is required.'}, status=400)

        # Check for existing draft to pass as instance (prevents unique constraint validation errors)
        existing_eval = EvaluationResult.objects.filter(answer_sheet=sheet, role='moderator').first()

        # Use the serializer to validate and compute the best-combination total
        from .serializers import EvaluationResultSerializer
        serializer = EvaluationResultSerializer(
            instance=existing_eval,
            data={
                'section_results': section_results,
                'answer_sheet': sheet.id,
                'role': 'moderator',
                'pdf_version_at_grading': sheet.pdf_version,
            },
            partial=True
        )
        serializer.is_valid(raise_exception=True)
        section_results = serializer.validated_data['section_results']
        total = getattr(serializer, '_computed_total', 0)
        mark_positions = enrich_mark_positions(mark_positions, section_results)

        # Get assessor's section_results for diff
        try:
            assessor_eval = EvaluationResult.objects.get(
                answer_sheet=sheet, role='assessor',
            )
        except EvaluationResult.DoesNotExist:
            return Response({'error': 'No assessor evaluation found.'}, status=400)

        # Build changed_questions diff keyed by part_id and labels for backward compatibility
        assessor_parts = {}
        for q_idx, q in enumerate(assessor_eval.section_results or []):
            q_name = q.get('name', '?')
            for sq_idx, sq in enumerate(q.get('sub_questions', [])):
                sq_name = sq.get('name', '?')
                for p_idx, p in enumerate(sq.get('parts', [])):
                    p_name = p.get('name', '?')
                    p_id = p.get('part_id') or f"part_q{q_idx}_sq{sq_idx}_p{p_idx}"
                    assessor_parts[p_id] = {
                        'val': p.get('marks_obtained', 0) if p.get('marks_obtained') is not None else 0,
                        'q_name': q_name, 'sq_name': sq_name, 'p_name': p_name,
                        'part_id': p_id,
                    }

        moderator_parts = {}
        for q_idx, q in enumerate(section_results or []):
            q_name = q.get('name', '?')
            for sq_idx, sq in enumerate(q.get('sub_questions', [])):
                sq_name = sq.get('name', '?')
                for p_idx, p in enumerate(sq.get('parts', [])):
                    p_name = p.get('name', '?')
                    p_id = p.get('part_id') or f"part_q{q_idx}_sq{sq_idx}_p{p_idx}"
                    moderator_parts[p_id] = {
                        'val': p.get('marks_obtained', 0) if p.get('marks_obtained') is not None else 0,
                        'q_name': q_name, 'sq_name': sq_name, 'p_name': p_name,
                        'part_id': p_id,
                    }

        changed_questions = {}
        for p_id in set(assessor_parts.keys()) | set(moderator_parts.keys()):
            a_info = assessor_parts.get(p_id, {})
            m_info = moderator_parts.get(p_id, {})
            a_val = a_info.get('val', 0)
            m_val = m_info.get('val', 0)
            if a_val != m_val:
                info = m_info or a_info
                q_n, sq_n, p_n = info['q_name'], info['sq_name'], info['p_name']
                change_data = {
                    'assessor_marks': a_val,
                    'moderator_marks': m_val,
                    'part_id': p_id,
                    'label': f"{q_n} · {sq_n} · {p_n}",
                }
                # Key by stable part ID
                changed_questions[p_id] = change_data
                # Key by legacy dot notation (Q1.1a.i)
                changed_questions[f"{q_n}.{sq_n}.{p_n}"] = change_data
                # Key by frontend label (Q1 · 1a · i)
                changed_questions[f"{q_n} · {sq_n} · {p_n}"] = change_data

        # Create/update moderator EvaluationResult
        moderator_defaults = {
            'teacher': request.user,
            'section_results': section_results,
            'total_marks': total,
            'pdf_version_at_grading': sheet.pdf_version,
            'is_final': True,
            'pdf_status': 'skipped',  # no PDF for moderator verification
        }
        if 'blank_pages' in request.data:
            moderator_defaults['blank_pages'] = _clean_blank_pages(request.data.get('blank_pages'))
        if 'mark_positions' in request.data and isinstance(request.data.get('mark_positions'), list):
            moderator_defaults['mark_positions'] = enrich_mark_positions(
                request.data.get('mark_positions'), section_results,
            )

        moderator_eval, created = EvaluationResult.objects.update_or_create(
            answer_sheet=sheet,
            role='moderator',
            defaults=moderator_defaults,
        )

        # Create/update CriticalAssessmentVerification
        CriticalAssessmentVerification.objects.update_or_create(
            moderation_sample=sample,
            defaults={
                'moderator': request.user,
                'moderator_section_results': section_results,
                'moderator_total': total,
                'changed_questions': changed_questions,
            },
        )

        log_action(
            request, 'CRIT_VERIFIED', 'EvaluationResult', moderator_eval.pk,
            new_value={
                'total_marks': total,
                'changed_count': len(changed_questions),
                'sheet_id': sheet.id,
            },
            notes=f'High-score verification by {request.user.full_name}. '
                  f'Total: {total}. {len(changed_questions)} question(s) changed.',
        )

        return Response({
            'status': 'verified',
            'total_marks': total,
            'changed_questions': changed_questions,
        })


class RequestCriticalComparisonView(APIView):
    """POST /api/moderation/{bundle_id}/request-critical-comparison/"""
    permission_classes = [IsTeacher]

    def post(self, request, bundle_id):
        try:
            assignment = BundleAssignment.objects.select_related(
                'bundle', 'assessor', 'moderator'
            ).get(bundle_id=bundle_id)
        except BundleAssignment.DoesNotExist:
            return Response({'error': 'No moderation assignment.'}, status=404)

        if request.user != assignment.assessor:
            return Response({'error': 'Only the assessor can request comparison.'}, status=403)

        if not assignment.critical_assessment_triggered:
            return Response({'error': 'Critical assessment not yet triggered.'}, status=400)

        # Check all high-score papers have moderator evaluations
        is_complete, missing = services.check_critical_moderator_completion(assignment)
        if not is_complete:
            return Response({
                'status': 'BLOCKED',
                'message': f'Moderator has not verified all papers. {missing} remaining.',
                'missing_count': missing,
            })

        result = services.run_critical_comparison(request, assignment)
        return Response(result)


class CorrectCriticalMarksView(APIView):
    """POST /api/evaluations/{sheet_id}/correct-critical-marks/"""
    permission_classes = [IsTeacher]

    def post(self, request, sheet_id):
        from math import ceil as _ceil
        from .models import CriticalAssessmentVerification

        try:
            sheet = AnswerSheet.objects.get(pk=sheet_id)
        except AnswerSheet.DoesNotExist:
            return Response({'error': 'Answer sheet not found.'}, status=404)

        assignment = getattr(sheet.bundle, 'moderation_assignment', None)
        if not assignment:
            return Response({'error': 'No moderation assignment.'}, status=400)

        if request.user != assignment.assessor:
            return Response({'error': 'Only the assessor can correct.'}, status=403)

        # Check this paper has a FAILED status
        sample = ModerationSample.objects.filter(
            bundle_assignment=assignment,
            answer_sheet=sheet,
            sample_type='high_score',
        ).first()
        if not sample:
            return Response({'error': 'Not a high-score sample.'}, status=400)

        try:
            paper_status = sample.comparison_status
        except ModerationPaperStatus.DoesNotExist:
            return Response({'error': 'No comparison run yet.'}, status=400)

        if paper_status.status != 'FAILED':
            return Response({'error': 'Paper has not failed comparison.'}, status=400)

        # Get correction data
        section_results = request.data.get('section_results')
        mark_positions = request.data.get('mark_positions', [])

        if not section_results:
            return Response({'error': 'section_results is required.'}, status=400)

        # Check for existing draft to pass as instance
        existing_eval = EvaluationResult.objects.filter(answer_sheet=sheet, role='assessor').first()

        # Use the serializer to validate and compute the best-combination total
        from .serializers import EvaluationResultSerializer
        serializer = EvaluationResultSerializer(
            instance=existing_eval,
            data={
                'section_results': section_results,
                'answer_sheet': sheet.id,
                'role': 'assessor',
                'pdf_version_at_grading': sheet.pdf_version,
            },
            partial=True
        )
        serializer.is_valid(raise_exception=True)
        section_results = serializer.validated_data['section_results']
        total = getattr(serializer, '_computed_total', 0)
        mark_positions = enrich_mark_positions(mark_positions, section_results)

        # Create revision before correction
        try:
            assessor_eval = EvaluationResult.objects.get(
                answer_sheet=sheet, role='assessor',
            )
            services.create_evaluation_revision(
                assessor_eval, request.user, reason='Critical assessment correction'
            )
        except EvaluationResult.DoesNotExist:
            return Response({'error': 'No assessor evaluation found.'}, status=400)

        # Update assessor evaluation
        old_total = assessor_eval.total_marks
        assessor_eval.section_results = section_results
        assessor_eval.total_marks = total
        assessor_eval.mark_positions = mark_positions
        update_fields = ['section_results', 'total_marks', 'mark_positions']
        if 'blank_pages' in request.data:
            assessor_eval.blank_pages = _clean_blank_pages(request.data.get('blank_pages'))
            update_fields.append('blank_pages')
        assessor_eval.save(update_fields=update_fields)

        # Re-queue PDF generation
        if mark_positions or assessor_eval.blank_pages:
            assessor_eval.pdf_status = 'pending'
            assessor_eval.save(update_fields=['pdf_status'])
            from .pdf_worker import submit_pdf_task
            submit_pdf_task(assessor_eval.pk)

        # Reset paper status to PENDING for re-comparison
        paper_status.status = 'PENDING'
        paper_status.save(update_fields=['status'])

        # Reset assignment passed flag so comparison can run again
        assignment.critical_assessment_passed = False
        assignment.save(update_fields=['critical_assessment_passed'])

        log_action(
            request, 'CRIT_CORRECTED', 'EvaluationResult', assessor_eval.pk,
            old_value={'total_marks': old_total},
            new_value={'total_marks': total, 'sheet_id': sheet.id},
            notes=f'Assessor corrected marks after critical comparison. '
                  f'Old: {old_total}, New: {total}.',
        )

        return Response({
            'status': 'corrected',
            'total_marks': total,
        })



# ─────────────────────────────────────────────────────────
# Question-level Quality Check (QC)
# ─────────────────────────────────────────────────────────

def _ensure_evaluation_version(evaluation, created_by=None, reason='Submitted evaluation'):
    """Create an immutable EvaluationVersion snapshot if one does not exist for evaluation.version."""
    ver_obj, _ = EvaluationVersion.objects.get_or_create(
        evaluation=evaluation,
        version_number=evaluation.version or 1,
        defaults={
            'section_results': deepcopy(evaluation.section_results or []),
            'mark_positions': deepcopy(evaluation.mark_positions or []),
            'blank_pages': list(evaluation.blank_pages or []),
            'total_marks': evaluation.total_marks or 0,
            'marked_pdf_path': evaluation.marked_pdf_path,
            'created_by': created_by or evaluation.teacher,
            'reason': reason,
        },
    )
    return ver_obj


def _format_qc_label(q_name, sq_name, p_name):
    q_str = str(q_name or '').strip()
    sq_str = str(sq_name or '').strip()
    p_str = str(p_name or '').strip()

    if sq_str and q_str and sq_str.lower().startswith(q_str.lower()) and len(sq_str) > len(q_str):
        sq_str = sq_str[len(q_str):].strip()

    def _wrap(val):
        if not val:
            return ''
        if val.startswith('(') and val.endswith(')'):
            return val
        return f'({val})'

    if not sq_str and not p_str:
        return q_str
    if not p_str:
        return f'{q_str}{_wrap(sq_str)}'
    return f'{q_str}{_wrap(sq_str)}{_wrap(p_str)}'


def _extract_saved_parts(section_results):
    """Extract ordered part metadata keyed by stable part_id from saved section_results."""
    parts_list = []
    parts_by_id = {}
    for q_idx, q in enumerate(section_results or []):
        q_name = q.get('name', '')
        for sq_idx, sq in enumerate(q.get('sub_questions', [])):
            sq_name = sq.get('name', '')
            for p_idx, p in enumerate(sq.get('parts', [])):
                p_name = p.get('name', '')
                pid = p.get('part_id') or get_part_stable_id(q_idx, sq_idx, p_idx, p)
                entry = {
                    'question_id': pid,
                    'display_label': _format_qc_label(q_name, sq_name, p_name),
                    'section_name': q_name,
                    'sq_name': sq_name,
                    'part_name': p_name,
                    'max_marks': p.get('max_marks', 0),
                    'marks_obtained': p.get('marks_obtained'),
                    'is_extra': bool(p.get('is_extra', False)),
                }
                parts_list.append(entry)
                parts_by_id[pid] = entry
    return parts_list, parts_by_id


def _marks_equal(a, b):
    if a is None and b is None:
        return True
    if a is None or b is None:
        return False
    return abs(float(a) - float(b)) < 1e-6


def _build_part_alias_map(section_results):
    """Map part_id, stable_id, legacy Q_SQ_P keys, and display_label to canonical question_id."""
    aliases = {}
    for q_idx, q in enumerate(section_results or []):
        q_name = q.get('name', '')
        for sq_idx, sq in enumerate(q.get('sub_questions', [])):
            sq_name = sq.get('name', '')
            for p_idx, p in enumerate(sq.get('parts', [])):
                p_name = p.get('name', '')
                pid = p.get('part_id') or get_part_stable_id(q_idx, sq_idx, p_idx, p)
                aliases[pid] = pid
                aliases[get_part_stable_id(q_idx, sq_idx, p_idx, p)] = pid
                aliases[f'{q_name}_{sq_name}_{p_name}'] = pid
                aliases[_format_qc_label(q_name, sq_name, p_name)] = pid
    return aliases


def _normalize_badges_by_part(mark_positions, alias_map=None):
    """Group mark_positions by canonical part_id/question_id for strict unflagged-badge comparison."""
    grouped = {}
    aliases = alias_map or {}
    for pos in (mark_positions or []):
        if not isinstance(pos, dict):
            continue
        raw_pid = pos.get('part_id') or pos.get('question_id')
        if not raw_pid:
            continue
        pid = aliases.get(str(raw_pid), str(raw_pid))
        x_val = pos.get('x_percent') if 'x_percent' in pos else pos.get('xPercent')
        y_val = pos.get('y_percent') if 'y_percent' in pos else pos.get('yPercent')
        val = pos.get('value')
        norm = (
            pos.get('page'),
            None if x_val is None else round(float(x_val), 4),
            None if y_val is None else round(float(y_val), 4),
            None if val is None else round(float(val), 4),
        )
        grouped.setdefault(pid, []).append(norm)
    return grouped


class QCPaperListView(APIView):
    """GET /api/evaluations/qc/papers/ — Exam Dept lists submitted papers for QC."""
    permission_classes = [IsExamDept]

    def get(self, request):
        qs = (
            EvaluationResult.objects
            .filter(is_final=True, role='assessor')
            .select_related('answer_sheet', 'answer_sheet__bundle', 'answer_sheet__bundle__subject', 'teacher')
            .prefetch_related('qc_flags')
            .order_by('-submitted_at')
        )
        bundle_id = request.query_params.get('bundle_id')
        if bundle_id:
            qs = qs.filter(answer_sheet__bundle_id=bundle_id)

        status_filter = request.query_params.get('status')
        results = []
        for ev in qs:
            flags = list(ev.qc_flags.all())
            active_count = sum(1 for f in flags if f.status == 'flagged')
            resolved_count = sum(1 for f in flags if f.status == 'correction_submitted')

            if status_filter == 'flagged' and active_count == 0:
                continue
            if status_filter == 'correction_submitted' and (active_count > 0 or resolved_count == 0):
                continue

            sheet = ev.answer_sheet
            bundle = sheet.bundle
            results.append({
                'evaluation_id': ev.id,
                'sheet_id': sheet.id,
                'token': sheet.token,
                'bundle_id': bundle.id,
                'bundle_number': bundle.bundle_number,
                'subject_code': bundle.subject.subject_code if bundle.subject else '',
                'subject_name': bundle.subject.subject_name if bundle.subject else '',
                'assessor_id': ev.teacher_id,
                'assessor_name': ev.teacher.full_name if ev.teacher else '',
                'total_marks': ev.total_marks,
                'version': ev.version,
                'marked_pdf_path': ev.marked_pdf_path,
                'pdf_status': ev.pdf_status,
                'submitted_at': ev.submitted_at,
                'active_flag_count': active_count,
                'resolved_flag_count': resolved_count,
                'total_flag_count': len(flags),
            })

        return Response({'results': results})


class QCPaperDetailView(APIView):
    """GET /api/evaluations/qc/papers/{sheet_id}/ — Exam Dept or original assessor."""
    permission_classes = [IsTeacherOrExamDept]

    def get(self, request, sheet_id):
        try:
            ev = (
                EvaluationResult.objects
                .select_related('answer_sheet', 'answer_sheet__bundle', 'answer_sheet__bundle__subject', 'teacher')
                .get(answer_sheet_id=sheet_id, role='assessor', is_final=True)
            )
        except EvaluationResult.DoesNotExist:
            return Response({'error': 'Submitted assessor evaluation not found for this paper.'}, status=404)

        if request.user.role == 'teacher' and request.user != ev.teacher:
            return Response({'error': 'Only the original assessor can access QC for this paper.'}, status=403)

        parts_list, _ = _extract_saved_parts(ev.section_results or [])
        flags = ev.qc_flags.select_related('flagged_by', 'assessor').all()
        versions = ev.versions.select_related('created_by').all()

        sheet = ev.answer_sheet
        bundle = sheet.bundle
        return Response({
            'evaluation': EvaluationResultSerializer(ev).data,
            'sheet': {
                'id': sheet.id,
                'token': sheet.token,
                'bundle_id': bundle.id,
                'bundle_number': bundle.bundle_number,
                'subject_code': bundle.subject.subject_code if bundle.subject else '',
                'subject_name': bundle.subject.subject_name if bundle.subject else '',
                'status': sheet.status,
            },
            'parts': parts_list,
            'flags': QCFlagSerializer(flags, many=True).data,
            'versions': EvaluationVersionSerializer(versions, many=True).data,
        })


class QCFlagCreateView(APIView):
    """POST /api/evaluations/qc/papers/{sheet_id}/flag/ — Exam Dept flags specific questions."""
    permission_classes = [IsExamDept]

    def post(self, request, sheet_id):
        flags_input = request.data.get('flags')
        if not isinstance(flags_input, list) or len(flags_input) == 0:
            return Response({'error': 'Select at least one question/part to flag.'}, status=400)

        with transaction.atomic():
            try:
                ev = (
                    EvaluationResult.objects
                    .select_for_update()
                    .select_related('answer_sheet')
                    .get(answer_sheet_id=sheet_id, role='assessor', is_final=True)
                )
            except EvaluationResult.DoesNotExist:
                return Response({'error': 'Submitted assessor evaluation not found.'}, status=404)

            if not ev.teacher:
                return Response({'error': 'Original assessor not found on saved evaluation.'}, status=400)

            _, parts_by_id = _extract_saved_parts(ev.section_results or [])
            existing_active_ids = set(
                QCFlag.objects.filter(evaluation=ev, status='flagged').values_list('question_id', flat=True)
            )

            seen_in_req = set()
            validated_items = []
            for item in flags_input:
                if not isinstance(item, dict) or not item.get('question_id'):
                    return Response({'error': 'Each flag must specify a valid question_id.'}, status=400)
                qid = str(item['question_id'])
                if qid not in parts_by_id:
                    return Response({'error': f'Question "{qid}" does not exist on the saved evaluation.'}, status=400)
                if qid in seen_in_req:
                    continue
                if qid in existing_active_ids:
                    return Response(
                        {'error': f'Question {parts_by_id[qid]["display_label"]} is already flagged for correction.'},
                        status=400,
                    )
                seen_in_req.add(qid)
                validated_items.append((qid, parts_by_id[qid], (item.get('message') or '').strip()))

            source_ver = _ensure_evaluation_version(
                ev, created_by=ev.teacher, reason='Submitted evaluation snapshot'
            )

            now_iso = timezone.now().isoformat()
            created_flags = []
            for qid, part_info, msg in validated_items:
                flag = QCFlag.objects.create(
                    evaluation=ev,
                    evaluation_version=ev.version,
                    source_version=source_ver,
                    question_id=qid,
                    display_label=part_info['display_label'],
                    message=msg,
                    status='flagged',
                    flagged_by=request.user,
                    assessor=ev.teacher,
                    marks_before=part_info['marks_obtained'],
                    status_history=[{
                        'status': 'flagged',
                        'label': 'Flagged for correction',
                        'at': now_iso,
                        'by_id': str(request.user.id),
                        'by_name': request.user.full_name,
                    }],
                )
                created_flags.append(flag)

            log_action(
                request, 'QC_FLAGGED', 'EvaluationResult', ev.pk,
                old_value={'version': ev.version, 'total_marks': ev.total_marks},
                new_value={
                    'evaluation_version': ev.version,
                    'sheet_id': ev.answer_sheet_id,
                    'assessor_id': ev.teacher_id,
                    'flagged_questions': [
                        {
                            'question_id': f.question_id,
                            'display_label': f.display_label,
                            'message': f.message,
                            'marks_before': f.marks_before,
                        }
                        for f in created_flags
                    ],
                },
                notes=f'Exam Dept flagged {len(created_flags)} question(s) on Sheet #{ev.answer_sheet_id} (v{ev.version}) for {ev.teacher.full_name}.',
            )

            labels_str = ', '.join(f.display_label for f in created_flags)
            Notification.objects.create(
                recipient=ev.teacher,
                event_type='QC_FLAGGED',
                bundle=ev.answer_sheet.bundle,
                message=f'QC flag raised on paper {ev.answer_sheet.token} ({labels_str}). Please review and submit correction.',
            )

        return Response({'flags': QCFlagSerializer(created_flags, many=True).data}, status=201)


class AssessorQCPapersView(APIView):
    """GET /api/evaluations/qc/my-papers/ — Original assessor's QC papers."""
    permission_classes = [IsTeacher]

    def get(self, request):
        evals = (
            EvaluationResult.objects
            .filter(teacher=request.user, role='assessor', is_final=True, qc_flags__isnull=False)
            .distinct()
            .select_related('answer_sheet', 'answer_sheet__bundle', 'answer_sheet__bundle__subject')
            .prefetch_related('qc_flags')
            .order_by('-last_edited_at')
        )

        results = []
        for ev in evals:
            flags = list(ev.qc_flags.all())
            active_flags = [f for f in flags if f.status == 'flagged']
            resolved_flags = [f for f in flags if f.status == 'correction_submitted']
            sheet = ev.answer_sheet
            bundle = sheet.bundle
            results.append({
                'evaluation_id': ev.id,
                'sheet_id': sheet.id,
                'token': sheet.token,
                'bundle_id': bundle.id,
                'bundle_number': bundle.bundle_number,
                'subject_code': bundle.subject.subject_code if bundle.subject else '',
                'subject_name': bundle.subject.subject_name if bundle.subject else '',
                'total_marks': ev.total_marks,
                'version': ev.version,
                'active_flag_count': len(active_flags),
                'resolved_flag_count': len(resolved_flags),
                'flags': QCFlagSerializer(flags, many=True).data,
            })

        return Response({'results': results})


class QCCorrectionSubmitView(APIView):
    """POST /api/evaluations/qc/papers/{sheet_id}/submit-correction/ — Original assessor submits QC correction."""
    permission_classes = [IsTeacher]

    def post(self, request, sheet_id):
        submitted_sections = request.data.get('section_results')
        if not isinstance(submitted_sections, list) or len(submitted_sections) == 0:
            return Response({'error': 'section_results is required.'}, status=400)

        has_positions = 'mark_positions' in request.data and request.data.get('mark_positions') is not None
        submitted_positions = request.data.get('mark_positions')
        if has_positions and not isinstance(submitted_positions, list):
            return Response({'error': 'mark_positions must be a list.'}, status=400)

        should_queue_pdf = False
        eval_id = None

        with transaction.atomic():
            try:
                ev = (
                    EvaluationResult.objects
                    .select_for_update()
                    .select_related('answer_sheet')
                    .get(answer_sheet_id=sheet_id, role='assessor', is_final=True)
                )
            except EvaluationResult.DoesNotExist:
                return Response({'error': 'Submitted evaluation not found.'}, status=404)

            if request.user != ev.teacher:
                return Response({'error': 'Only the original assessor can submit QC corrections.'}, status=403)

            active_flags = list(
                QCFlag.objects.select_for_update().filter(evaluation=ev, status='flagged')
            )
            if not active_flags:
                return Response({'error': 'No active QC flags pending correction.'}, status=400)

            if 'blank_pages' in request.data:
                if _clean_blank_pages(request.data.get('blank_pages')) != _clean_blank_pages(ev.blank_pages or []):
                    return Response({'error': 'Blank page tags cannot be modified during QC correction.'}, status=400)

            flagged_ids = {f.question_id for f in active_flags}
            _, saved_by_id = _extract_saved_parts(ev.section_results or [])
            _, sub_by_id = _extract_saved_parts(submitted_sections)

            if set(sub_by_id.keys()) != set(saved_by_id.keys()):
                return Response({'error': 'Submitted questions do not match the saved evaluation.'}, status=400)

            # Enforce mark restrictions on all unflagged parts + validate flagged values
            for pid, saved_part in saved_by_id.items():
                sub_part = sub_by_id[pid]
                if pid not in flagged_ids:
                    if not _marks_equal(saved_part['marks_obtained'], sub_part['marks_obtained']):
                        return Response(
                            {'error': f'Question {saved_part["display_label"]} is not flagged for QC correction and cannot be modified.'},
                            status=400,
                        )
                else:
                    val = sub_part['marks_obtained']
                    if val is not None:
                        if isinstance(val, bool) or not isinstance(val, (int, float)):
                            return Response({'error': f'Invalid mark for {saved_part["display_label"]}.'}, status=400)
                        if val < 0 or val > saved_part['max_marks']:
                            return Response(
                                {'error': f'Marks for {saved_part["display_label"]} must be between 0 and {saved_part["max_marks"]}.'},
                                status=400,
                            )

            # Enforce badge restrictions on unflagged parts
            alias_map = _build_part_alias_map(ev.section_results or [])
            saved_positions = list(ev.mark_positions or [])
            if has_positions:
                saved_badges = _normalize_badges_by_part(saved_positions, alias_map)
                sub_badges = _normalize_badges_by_part(submitted_positions, alias_map)
                for pid in (set(saved_badges.keys()) | set(sub_badges.keys())) - flagged_ids:
                    if saved_badges.get(pid, []) != sub_badges.get(pid, []):
                        return Response(
                            {'error': f'Badge for unflagged question ({pid}) cannot be modified.'},
                            status=400,
                        )

            # Snapshot the previous version before mutating
            _ensure_evaluation_version(ev, created_by=ev.teacher, reason='Submitted evaluation snapshot')
            services.create_evaluation_revision(ev, request.user, reason='QC correction')

            # Build new section_results copying untouched marks from saved version
            new_sections = deepcopy(ev.section_results or [])
            for q_idx, q in enumerate(new_sections):
                for sq_idx, sq in enumerate(q.get('sub_questions', [])):
                    for p_idx, p in enumerate(sq.get('parts', [])):
                        pid = p.get('part_id') or get_part_stable_id(q_idx, sq_idx, p_idx, p)
                        if pid in flagged_ids:
                            p['marks_obtained'] = sub_by_id[pid]['marks_obtained']

            scoring_res = compute_evaluation_score(new_sections)
            clean_sections = scoring_res['section_results']
            new_total = scoring_res['total_marks']
            excluded_ids = scoring_res['excluded_part_ids']

            # Build new mark_positions copying untouched badges verbatim
            if has_positions:
                untouched_badges = [
                    deepcopy(pos) for pos in saved_positions
                    if alias_map.get(str(pos.get('part_id') or pos.get('question_id')), str(pos.get('part_id') or pos.get('question_id'))) not in flagged_ids
                ]
                flagged_badges = [
                    deepcopy(pos) for pos in submitted_positions
                    if alias_map.get(str(pos.get('part_id') or pos.get('question_id')), str(pos.get('part_id') or pos.get('question_id'))) in flagged_ids
                ]
                new_positions = untouched_badges + flagged_badges
            else:
                new_positions = deepcopy(saved_positions)
                for pos in new_positions:
                    raw_pid = pos.get('part_id') or pos.get('question_id')
                    pid = alias_map.get(str(raw_pid), str(raw_pid))
                    if pid in flagged_ids:
                        pos['value'] = sub_by_id[pid]['marks_obtained']

            for pos in new_positions:
                raw_pid = pos.get('part_id') or pos.get('question_id')
                pid = alias_map.get(str(raw_pid), str(raw_pid))
                pos['is_extra'] = (pid in excluded_ids)

            new_positions = enrich_mark_positions(new_positions, clean_sections)

            old_version = ev.version or 1
            old_total = ev.total_marks
            old_pdf_path = ev.marked_pdf_path

            ev.version = old_version + 1
            ev.section_results = clean_sections
            ev.mark_positions = new_positions
            ev.total_marks = new_total
            ev.is_final = True
            should_queue_pdf = bool(new_positions or ev.blank_pages)
            ev.pdf_status = 'pending' if should_queue_pdf else 'skipped'
            ev.save()
            eval_id = ev.pk

            # Snapshot the newly created corrected version
            EvaluationVersion.objects.create(
                evaluation=ev,
                version_number=ev.version,
                section_results=deepcopy(clean_sections),
                mark_positions=deepcopy(new_positions),
                blank_pages=list(ev.blank_pages or []),
                total_marks=new_total,
                marked_pdf_path=None if should_queue_pdf else ev.marked_pdf_path,
                created_by=request.user,
                reason='QC correction',
            )

            now = timezone.now()
            now_iso = now.isoformat()
            flag_audit_details = []
            for flag in active_flags:
                new_mark = sub_by_id[flag.question_id]['marks_obtained']
                history = list(flag.status_history or [])
                history.append({
                    'status': 'correction_submitted',
                    'label': 'Correction submitted',
                    'at': now_iso,
                    'by_id': str(request.user.id),
                    'by_name': request.user.full_name,
                    'marks_after': new_mark,
                    'correction_version': ev.version,
                })
                flag.status = 'correction_submitted'
                flag.marks_after = new_mark
                flag.correction_evaluation = ev
                flag.correction_version = ev.version
                flag.resolved_at = now
                flag.status_history = history
                flag.save()
                flag_audit_details.append({
                    'flag_id': flag.id,
                    'question_id': flag.question_id,
                    'display_label': flag.display_label,
                    'marks_before': flag.marks_before,
                    'marks_after': new_mark,
                })

            log_action(
                request, 'QC_CORRECTED', 'EvaluationResult', ev.pk,
                old_value={
                    'version': old_version,
                    'total_marks': old_total,
                    'marked_pdf_path': old_pdf_path,
                },
                new_value={
                    'version': ev.version,
                    'total_marks': new_total,
                    'corrections': flag_audit_details,
                },
                notes=f'QC correction v{old_version} -> v{ev.version} by {request.user.full_name}. Total: {old_total} -> {new_total}.',
            )

        if should_queue_pdf and eval_id:
            from .pdf_worker import submit_pdf_task
            submit_pdf_task(eval_id)

        ev.refresh_from_db()
        return Response({
            'status': 'correction_submitted',
            'evaluation': EvaluationResultSerializer(ev).data,
            'flags': QCFlagSerializer(active_flags, many=True).data,
        })
