from django.conf import settings
from django.db import models


class EvaluationResult(models.Model):
    """
    Stores the grading result for a single answer sheet.
    Supports multiple evaluations per sheet (assessor + moderator).

    section_results JSON schema:
    [
        {
            "name": "Q1",
            "sub_questions": [
                {"name": "1a", "parts": [{"name": "i", "max_marks": 5, "marks_obtained": 4}]}
            ]
        }
    ]
    """
    ROLE_CHOICES = [
        ('assessor', 'Assessor'),
        ('moderator', 'Moderator'),
    ]

    answer_sheet = models.ForeignKey(
        'scanning.AnswerSheet', on_delete=models.CASCADE, related_name='evaluations'
    )
    teacher = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, related_name='evaluations'
    )
    role = models.CharField(max_length=20, choices=ROLE_CHOICES, default='assessor')
    version = models.PositiveIntegerField(default=1)
    is_final = models.BooleanField(default=False)
    comparison_locked = models.BooleanField(default=False)

    section_results = models.JSONField()
    total_marks = models.PositiveIntegerField()
    submitted_at = models.DateTimeField(auto_now_add=True)
    graded_at = models.DateTimeField(auto_now_add=True)
    last_edited_at = models.DateTimeField(auto_now=True)
    pdf_version_at_grading = models.PositiveIntegerField()
    was_amended = models.BooleanField(default=False)
    amended_at = models.DateTimeField(null=True, blank=True)

    # ── Mark badge positions ─────────────────────────────────────────────────
    mark_positions = models.JSONField(default=list)
    # List of badge dicts, e.g.:
    # [{"question_id": "Q1_1a_i", "value": 7, "page": 2,
    #   "x_percent": 42.5, "y_percent": 31.2}]
    # Positions stored as % of page dimensions → resolution-independent.

    marked_pdf_path = models.CharField(max_length=500, blank=True, null=True)
    # Path to annotated PDF relative to MEDIA_ROOT.
    # e.g. "answer_sheets/{bundle_id}/{token}_v2_marked.pdf"
    # The original AnswerSheet.pdf_file is NEVER modified.

    # Page-level blank page tags. These are completely separate from
    # section_results / mark_positions and never affect scoring.
    # Example: [1, 3]
    blank_pages = models.JSONField(default=list, blank=True)

    PDF_STATUS_CHOICES = [
        ('pending', 'Pending'),        # Marks saved, PDF generation not yet started
        ('processing', 'Processing'),  # Background worker is generating PDF
        ('completed', 'Completed'),    # Marked PDF ready on disk
        ('failed', 'Failed'),          # PDF generation failed
        ('skipped', 'Skipped'),        # No mark_positions → no PDF needed
    ]
    pdf_status = models.CharField(
        max_length=20, choices=PDF_STATUS_CHOICES, default='skipped',
        help_text='Background PDF generation status',
    )
    pdf_error = models.TextField(blank=True, default='',
        help_text='Error message if PDF generation failed',
    )
    # ── End mark badge fields ────────────────────────────────────────────────

    class Meta:
        db_table = 'evaluation_results'
        unique_together = ('answer_sheet', 'role')

    def __str__(self):
        return f"Evaluation ({self.role}) for Sheet #{self.answer_sheet_id} — {self.total_marks} marks"


class BundleAssignment(models.Model):
    """
    Assigns an assessor and moderator to a bundle for moderation workflow.
    One active assignment per bundle.
    """
    bundle = models.OneToOneField(
        'scanning.Bundle', on_delete=models.CASCADE, related_name='moderation_assignment'
    )
    assessor = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name='assessor_assignments'
    )
    moderator = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name='moderator_assignments'
    )
    moderation_completed = models.BooleanField(default=False)
    moderation_passed = models.BooleanField(default=False)
    moderation_requested_at = models.DateTimeField(null=True, blank=True)
    moderation_completed_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    # ── Critical Assessment (high-score auto-moderation) ─────────────────
    critical_assessment_triggered = models.BooleanField(default=False)
    critical_assessment_passed = models.BooleanField(default=False)

    class Meta:
        db_table = 'bundle_assignments'

    def clean(self):
        from django.core.exceptions import ValidationError
        if self.assessor_id == self.moderator_id:
            raise ValidationError('Assessor and moderator must be different teachers.')

    def __str__(self):
        return f"Assignment for Bundle #{self.bundle_id}"


class ModerationSample(models.Model):
    """
    A paper selected for moderation — either randomly (20% sample) or
    automatically (high-score critical assessment ≥90%).
    """
    SAMPLE_TYPE_CHOICES = [
        ('random', 'Random Sample'),
        ('high_score', 'High Score'),
    ]

    bundle_assignment = models.ForeignKey(
        BundleAssignment, on_delete=models.CASCADE, related_name='samples'
    )
    answer_sheet = models.ForeignKey(
        'scanning.AnswerSheet', on_delete=models.CASCADE, related_name='moderation_samples'
    )
    sample_type = models.CharField(
        max_length=20, choices=SAMPLE_TYPE_CHOICES, default='random',
    )
    selected_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = 'moderation_samples'
        unique_together = ('bundle_assignment', 'answer_sheet')

    def __str__(self):
        return f"Mod sample ({self.sample_type}): Sheet #{self.answer_sheet_id} in Assignment #{self.bundle_assignment_id}"


class ModerationPaperStatus(models.Model):
    """
    Per-paper moderation comparison result.
    """
    PAPER_STATUS_CHOICES = [
        ('PENDING', 'Pending'),
        ('PASSED', 'Passed'),
        ('FAILED', 'Failed'),
    ]

    sample = models.OneToOneField(
        ModerationSample, on_delete=models.CASCADE, related_name='comparison_status'
    )
    status = models.CharField(max_length=20, choices=PAPER_STATUS_CHOICES, default='PENDING')
    assessor_total = models.IntegerField(null=True, blank=True)
    moderator_total = models.IntegerField(null=True, blank=True)
    allowed_difference = models.IntegerField(null=True, blank=True)
    question_comparison = models.JSONField(default=list)
    compared_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = 'moderation_paper_statuses'

    def __str__(self):
        return f"Status {self.status} for sample #{self.sample_id}"


class EvaluationRevision(models.Model):
    """
    Stores a snapshot of evaluation data before a correction is made.
    Automatically created before assessor edits failed moderation papers.
    """
    evaluation = models.ForeignKey(
        EvaluationResult, on_delete=models.CASCADE, related_name='revisions'
    )
    previous_section_results = models.JSONField()
    previous_total = models.IntegerField()
    changed_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True
    )
    changed_at = models.DateTimeField(auto_now_add=True)
    reason = models.CharField(max_length=200, blank=True, default='')

    class Meta:
        db_table = 'evaluation_revisions'
        ordering = ['-changed_at']

    def __str__(self):
        return f"Revision for Eval #{self.evaluation_id} at {self.changed_at}"


class Notification(models.Model):
    """
    Lightweight notification model for moderation workflow events.
    """
    EVENT_TYPES = [
        ('MODERATOR_EVAL_PENDING', 'Moderator Evaluation Pending'),
        ('COMPARISON_REQUESTED', 'Comparison Requested'),
        ('MODERATION_INCOMPLETE', 'Moderation Incomplete'),
        ('MODERATION_PASSED', 'Moderation Passed'),
        ('MODERATION_FAILED', 'Moderation Failed'),
        ('PAPERS_UNLOCKED', 'Papers Unlocked'),
        ('CRIT_ASSESS_PENDING', 'Critical Assessment Pending'),
        ('QC_FLAGGED', 'QC Flagged for Correction'),
    ]

    recipient = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name='notifications'
    )
    event_type = models.CharField(max_length=50, choices=EVENT_TYPES)
    message = models.TextField()
    bundle = models.ForeignKey(
        'scanning.Bundle', on_delete=models.CASCADE, null=True, blank=True
    )
    is_read = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = 'notifications'
        ordering = ['-created_at']

    def __str__(self):
        return f"[{self.event_type}] → {self.recipient_id}"


class CriticalAssessmentVerification(models.Model):
    """
    Stores the moderator's changes on a high-score paper during critical assessment.
    Does NOT generate a new PDF — just records what changed.
    """
    moderation_sample = models.OneToOneField(
        ModerationSample, on_delete=models.CASCADE, related_name='critical_verification',
    )
    moderator = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.PROTECT,
        related_name='critical_verifications',
    )
    moderator_section_results = models.JSONField()
    moderator_total = models.PositiveIntegerField()
    changed_questions = models.JSONField(default=dict)
    submitted_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = 'critical_assessment_verification'

    def __str__(self):
        return f"Critical verification for sample #{self.moderation_sample_id}"



class EvaluationVersion(models.Model):
    """
    Immutable snapshot of an EvaluationResult at a specific version number.
    Preserves the original evaluation and its marked PDF when QC corrections
    create new versions.
    """
    evaluation = models.ForeignKey(
        EvaluationResult, on_delete=models.CASCADE, related_name='versions',
    )
    version_number = models.PositiveIntegerField()
    section_results = models.JSONField()
    mark_positions = models.JSONField(default=list)
    blank_pages = models.JSONField(default=list, blank=True)
    total_marks = models.PositiveIntegerField()
    marked_pdf_path = models.CharField(max_length=500, blank=True, null=True)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
    )
    created_at = models.DateTimeField(auto_now_add=True)
    reason = models.CharField(max_length=200, blank=True, default='')

    class Meta:
        db_table = 'evaluation_versions'
        unique_together = ('evaluation', 'version_number')
        ordering = ['-version_number']

    def __str__(self):
        return f"Eval #{self.evaluation_id} v{self.version_number} ({self.total_marks} marks)"


class QCFlag(models.Model):
    """
    A question-level Quality Check flag raised by the Exam Department
    against a submitted evaluation. Each flag authorises the original
    assessor to correct exactly the specified question part.

    Lifecycle:
        flagged  → correction_submitted
    A new flag is needed for every subsequent edit.
    """
    STATUS_CHOICES = [
        ('flagged', 'Flagged for correction'),
        ('correction_submitted', 'Correction submitted'),
    ]

    evaluation = models.ForeignKey(
        EvaluationResult, on_delete=models.CASCADE, related_name='qc_flags',
    )
    evaluation_version = models.PositiveIntegerField(default=1)
    correction_version = models.PositiveIntegerField(null=True, blank=True)
    source_version = models.ForeignKey(
        EvaluationVersion, on_delete=models.SET_NULL, null=True, blank=True,
        related_name='qc_flags',
    )
    # Frozen identifiers tied to the saved paper (scheme-independent).
    # question_id  = part_id (stable key, e.g. "part_q0_sq0_p0")
    # display_label = human label snapshot, e.g. "Q2(B)(1)"
    question_id = models.CharField(max_length=200)
    display_label = models.CharField(max_length=200, blank=True, default='')

    message = models.TextField(blank=True, default='')
    status = models.CharField(max_length=30, choices=STATUS_CHOICES, default='flagged')

    flagged_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True,
        related_name='qc_flags_created',
    )
    assessor = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True,
        related_name='qc_flags_assigned',
    )

    # Marks snapshot at flag time
    marks_before = models.JSONField(null=True, blank=True)
    marks_after = models.JSONField(null=True, blank=True)
    status_history = models.JSONField(default=list, blank=True)

    # Link to the correction version created when the assessor submits
    correction_evaluation = models.ForeignKey(
        EvaluationResult, on_delete=models.SET_NULL, null=True, blank=True,
        related_name='qc_correction_source',
    )

    created_at = models.DateTimeField(auto_now_add=True)
    resolved_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = 'qc_flags'
        ordering = ['-created_at']

    def __str__(self):
        return f"QC flag {self.question_id} on Eval #{self.evaluation_id} [{self.status}]"
