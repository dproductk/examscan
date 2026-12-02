"""
Rebuild marked PDFs so every badge keeps its question label.

Older evaluations stored only a question id on each mark position, so their
generated PDFs show a bare number such as ``2`` instead of ``Q1(A)(1) · 2``.
This command rebuilds those PDFs from the same stored positions, filling in
labels from ``section_results`` and saving the labels back to the evaluation.

Examples:
    python manage.py regenerate_marked_pdfs --dry-run
    python manage.py regenerate_marked_pdfs --only-missing-labels
    python manage.py regenerate_marked_pdfs --evaluation-id 33 --evaluation-id 34
"""

import os

from django.conf import settings
from django.core.management.base import BaseCommand

from apps.evaluation.models import EvaluationResult, EvaluationVersion
from apps.evaluation.pdf_annotator import annotate_pdf
from utils.badge_labels import enrich_mark_positions


class Command(BaseCommand):
    help = 'Rebuild saved marked PDFs with question labels in the badges.'

    def add_arguments(self, parser):
        parser.add_argument(
            '--evaluation-id',
            action='append',
            type=int,
            dest='evaluation_ids',
            help='Only rebuild this evaluation id. Can be repeated.',
        )
        parser.add_argument(
            '--only-missing-labels',
            action='store_true',
            help='Only rebuild papers whose stored badges have no label.',
        )
        parser.add_argument(
            '--dry-run',
            action='store_true',
            help='Show what would be rebuilt without writing files.',
        )

    def handle(self, *args, **options):
        evaluation_ids = options.get('evaluation_ids')
        only_missing = options.get('only_missing_labels')
        dry_run = options.get('dry_run')

        queryset = (
            EvaluationResult.objects
            .select_related('answer_sheet', 'answer_sheet__bundle')
            .filter(role='assessor')
            .order_by('pk')
        )
        if evaluation_ids:
            queryset = queryset.filter(pk__in=evaluation_ids)
        else:
            queryset = queryset.filter(is_final=True)

        rebuilt = 0
        skipped = 0
        failed = 0

        for result in queryset.iterator():
            stored_badges = result.mark_positions or []
            badges = enrich_mark_positions(stored_badges, result.section_results or [])
            blank_pages = result.blank_pages or []

            if not badges and not blank_pages:
                skipped += 1
                continue

            if only_missing and not any(
                isinstance(badge, dict) and not badge.get('label')
                for badge in stored_badges
            ):
                skipped += 1
                continue

            sheet = result.answer_sheet
            if not sheet.pdf_file:
                failed += 1
                self.stderr.write(
                    f'Evaluation {result.pk}: original PDF file is missing.'
                )
                continue

            version_num = result.version or 1
            pdf_filename = (
                f'{sheet.token}_v2_marked.pdf'
                if version_num <= 1
                else f'{sheet.token}_v2_marked_v{version_num}.pdf'
            )
            output_pdf_path = os.path.join(
                settings.MEDIA_ROOT, 'answer_sheets',
                str(sheet.bundle_id), pdf_filename,
            )

            if dry_run:
                self.stdout.write(
                    f'[dry-run] Evaluation {result.pk}: would rebuild '
                    f'{len(badges)} badge(s), {len(blank_pages)} blank page(s) '
                    f'-> {output_pdf_path}'
                )
                rebuilt += 1
                continue

            try:
                original_pdf_path = sheet.pdf_file.path
                annotate_pdf(
                    original_pdf_path=original_pdf_path,
                    mark_positions=badges,
                    output_pdf_path=output_pdf_path,
                    section_results=result.section_results,
                    blank_pages=blank_pages,
                )

                marked_pdf_rel = os.path.relpath(output_pdf_path, settings.MEDIA_ROOT)
                result.mark_positions = badges
                result.marked_pdf_path = marked_pdf_rel
                result.pdf_status = 'completed'
                result.pdf_error = ''
                result.save(update_fields=[
                    'mark_positions', 'marked_pdf_path', 'pdf_status', 'pdf_error',
                ])

                EvaluationVersion.objects.filter(
                    evaluation=result, version_number=version_num,
                ).update(marked_pdf_path=marked_pdf_rel)

                rebuilt += 1
                self.stdout.write(
                    f'Evaluation {result.pk}: rebuilt {len(badges)} badge(s), '
                    f'{len(blank_pages)} blank page(s).'
                )
            except Exception as exc:
                failed += 1
                result.pdf_status = 'failed'
                result.pdf_error = str(exc)[:500]
                result.save(update_fields=['pdf_status', 'pdf_error'])
                self.stderr.write(f'Evaluation {result.pk}: FAILED - {exc}')

        prefix = 'Would rebuild' if dry_run else 'Rebuilt'
        self.stdout.write(self.style.SUCCESS(
            f'{prefix} {rebuilt} paper(s). Skipped {skipped}. Failed {failed}.'
        ))
