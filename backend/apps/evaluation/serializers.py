from math import ceil
from rest_framework import serializers
from utils.scoring import compute_evaluation_score
from .models import (
    EvaluationResult, BundleAssignment, ModerationSample,
    ModerationPaperStatus, EvaluationRevision, Notification,
    CriticalAssessmentVerification, EvaluationVersion, QCFlag,
)


class EvaluationResultSerializer(serializers.ModelSerializer):
    """
    Serializer for EvaluationResult.
    Validates marks_obtained: 0 ≤ value ≤ max_marks for every question part.
    """
    teacher_name = serializers.CharField(source='teacher.full_name', read_only=True)
    answer_sheet_id = serializers.IntegerField(source='answer_sheet.id', read_only=True)
    answer_sheet_status = serializers.CharField(source='answer_sheet.status', read_only=True)
    excluded_part_ids = serializers.SerializerMethodField()

    class Meta:
        model = EvaluationResult
        fields = [
            'id', 'answer_sheet', 'answer_sheet_id', 'answer_sheet_status',
            'teacher', 'teacher_name',
            'role', 'version', 'is_final', 'comparison_locked',
            'section_results', 'total_marks', 'submitted_at', 'graded_at',
            'last_edited_at', 'pdf_version_at_grading',
            'was_amended', 'amended_at',
            # Badge fields
            'mark_positions', 'marked_pdf_path',
            'blank_pages',
            'pdf_status', 'pdf_error',
            'excluded_part_ids',
        ]
        read_only_fields = [
            'id', 'submitted_at', 'graded_at', 'last_edited_at',
            'teacher', 'total_marks', 'was_amended', 'amended_at',
            'marked_pdf_path', 'answer_sheet_status',
            'version', 'is_final', 'comparison_locked',
            'pdf_status', 'pdf_error',
            'excluded_part_ids',
        ]

    def get_excluded_part_ids(self, obj):
        # Asterisks / extra answer status is only visible after final submission
        if not getattr(obj, 'is_final', False):
            return []
        if hasattr(self, '_excluded_part_ids'):
            return self._excluded_part_ids
        res = compute_evaluation_score(obj.section_results or [])
        return sorted(list(res.get('excluded_part_ids', set())))

    def validate_blank_pages(self, value):
        """Page-level blank tags are a sorted, unique list of positive page numbers."""
        if value is None:
            return []
        if not isinstance(value, list):
            raise serializers.ValidationError('blank_pages must be a list of page numbers.')

        pages = set()
        for raw in value:
            if isinstance(raw, bool):
                raise serializers.ValidationError('blank_pages must contain page numbers, not true/false.')
            try:
                page = int(raw)
            except (TypeError, ValueError):
                raise serializers.ValidationError('blank_pages must contain whole page numbers.')
            if page < 1:
                raise serializers.ValidationError('blank_pages page numbers must be 1 or greater.')
            pages.add(page)

        return sorted(pages)

    def validate_section_results(self, value):
        """Validate marks_obtained for every part using the Q -> SQ -> Part schema."""
        if not isinstance(value, list) or len(value) == 0:
            raise serializers.ValidationError('section_results must be a non-empty list.')

        errors = {}

        for q in value:
            q_name = q.get('name', 'Unknown')
            if 'sub_questions' not in q or not isinstance(q['sub_questions'], list):
                raise serializers.ValidationError(f'Question "{q_name}" must have a "sub_questions" list.')

            for sq in q['sub_questions']:
                sq_name = sq.get('name', 'Unknown')
                if 'parts' not in sq or not isinstance(sq['parts'], list):
                    raise serializers.ValidationError(f'Sub-question "{q_name}{sq_name}" must have a "parts" list.')

                for p in sq['parts']:
                    p_name = p.get('name', '?')
                    max_marks = p.get('max_marks', 0)
                    marks_obtained = p.get('marks_obtained')

                    if marks_obtained is None:
                        continue

                    if not isinstance(marks_obtained, (int, float)):
                        errors[f'{q_name}{sq_name}.{p_name}'] = ['marks_obtained must be a number.']
                        continue

                    if marks_obtained < 0 or marks_obtained > max_marks:
                        errors[f'{q_name}{sq_name}.{p_name}'] = [f'must be between 0 and {max_marks}.']
                        continue

        if errors:
            raise serializers.ValidationError(errors)

        scoring_res = compute_evaluation_score(value)
        self._computed_total = scoring_res['total_marks']
        self._excluded_part_ids = sorted(list(scoring_res['excluded_part_ids']))
        return scoring_res['section_results']

    def create(self, validated_data):
        validated_data['total_marks'] = getattr(self, '_computed_total', 0)
        return super().create(validated_data)

    def update(self, instance, validated_data):
        if hasattr(self, '_computed_total'):
            validated_data['total_marks'] = self._computed_total
        return super().update(instance, validated_data)


class ModerationSampleSerializer(serializers.ModelSerializer):
    token = serializers.CharField(source='answer_sheet.token', read_only=True)
    sheet_id = serializers.IntegerField(source='answer_sheet.id', read_only=True)

    class Meta:
        model = ModerationSample
        fields = ['id', 'sheet_id', 'token', 'sample_type', 'selected_at']


class CriticalAssessmentVerificationSerializer(serializers.ModelSerializer):
    moderator_name = serializers.CharField(source='moderator.full_name', read_only=True)

    class Meta:
        model = CriticalAssessmentVerification
        fields = [
            'id', 'moderation_sample', 'moderator', 'moderator_name',
            'moderator_section_results', 'moderator_total',
            'changed_questions', 'submitted_at',
        ]
        read_only_fields = ['id', 'submitted_at']


class ModerationPaperStatusSerializer(serializers.ModelSerializer):
    paper_id = serializers.IntegerField(source='sample.answer_sheet_id', read_only=True)
    token = serializers.CharField(source='sample.answer_sheet.token', read_only=True)

    class Meta:
        model = ModerationPaperStatus
        fields = [
            'id', 'paper_id', 'token', 'status',
            'assessor_total', 'moderator_total', 'allowed_difference',
            'question_comparison', 'compared_at',
        ]


class BundleAssignmentSerializer(serializers.ModelSerializer):
    assessor_name = serializers.CharField(source='assessor.full_name', read_only=True)
    moderator_name = serializers.CharField(source='moderator.full_name', read_only=True)
    samples = ModerationSampleSerializer(many=True, read_only=True)
    sample_count = serializers.SerializerMethodField()

    class Meta:
        model = BundleAssignment
        fields = [
            'id', 'bundle', 'assessor', 'assessor_name',
            'moderator', 'moderator_name',
            'moderation_completed', 'moderation_passed',
            'moderation_requested_at', 'moderation_completed_at',
            'created_at', 'samples', 'sample_count',
        ]
        read_only_fields = [
            'id', 'created_at', 'moderation_completed', 'moderation_passed',
            'moderation_requested_at', 'moderation_completed_at',
        ]

    def get_sample_count(self, obj):
        return obj.samples.count()


class BundleAssignmentSummarySerializer(serializers.ModelSerializer):
    """Lightweight serializer for embedding in bundle lists — no nested samples."""
    assessor_name = serializers.CharField(source='assessor.full_name', read_only=True)
    moderator_name = serializers.CharField(source='moderator.full_name', read_only=True)

    class Meta:
        model = BundleAssignment
        fields = [
            'id', 'assessor', 'assessor_name',
            'moderator', 'moderator_name',
            'moderation_completed', 'moderation_passed',
            'moderation_requested_at', 'moderation_completed_at',
            'created_at',
        ]


class NotificationSerializer(serializers.ModelSerializer):
    class Meta:
        model = Notification
        fields = [
            'id', 'event_type', 'message', 'bundle',
            'is_read', 'created_at',
        ]
        read_only_fields = ['id', 'event_type', 'message', 'bundle', 'created_at']


class EvaluationRevisionSerializer(serializers.ModelSerializer):
    changed_by_name = serializers.CharField(source='changed_by.full_name', read_only=True)

    class Meta:
        model = EvaluationRevision
        fields = [
            'id', 'evaluation', 'previous_section_results', 'previous_total',
            'changed_by', 'changed_by_name', 'changed_at', 'reason',
        ]



class EvaluationVersionSerializer(serializers.ModelSerializer):
    created_by_name = serializers.CharField(source='created_by.full_name', read_only=True)

    class Meta:
        model = EvaluationVersion
        fields = [
            'id', 'evaluation', 'version_number',
            'section_results', 'mark_positions', 'blank_pages',
            'total_marks', 'marked_pdf_path',
            'created_by', 'created_by_name', 'created_at', 'reason',
        ]


class QCFlagSerializer(serializers.ModelSerializer):
    flagged_by_name = serializers.CharField(source='flagged_by.full_name', read_only=True)
    assessor_name = serializers.CharField(source='assessor.full_name', read_only=True)
    answer_sheet_id = serializers.IntegerField(source='evaluation.answer_sheet_id', read_only=True)
    status_display = serializers.CharField(source='get_status_display', read_only=True)

    class Meta:
        model = QCFlag
        fields = [
            'id', 'evaluation', 'evaluation_version', 'correction_version',
            'source_version', 'question_id', 'display_label',
            'message', 'status', 'status_display',
            'flagged_by', 'flagged_by_name',
            'assessor', 'assessor_name',
            'answer_sheet_id',
            'marks_before', 'marks_after', 'status_history',
            'correction_evaluation',
            'created_at', 'resolved_at',
        ]
        read_only_fields = [
            'id', 'evaluation_version', 'correction_version', 'source_version',
            'flagged_by', 'flagged_by_name',
            'assessor', 'assessor_name',
            'answer_sheet_id',
            'status', 'status_display', 'marks_after', 'status_history',
            'correction_evaluation',
            'created_at', 'resolved_at',
        ]
