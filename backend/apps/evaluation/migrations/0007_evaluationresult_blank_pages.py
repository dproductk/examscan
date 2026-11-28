from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('evaluation', '0006_bundleassignment_critical_assessment_passed_and_more'),
    ]

    operations = [
        migrations.AddField(
            model_name='evaluationresult',
            name='blank_pages',
            field=models.JSONField(blank=True, default=list),
        ),
    ]
