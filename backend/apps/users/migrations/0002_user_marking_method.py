from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('users', '0001_initial'),
    ]

    operations = [
        migrations.AddField(
            model_name='user',
            name='marking_method',
            field=models.CharField(
                choices=[('increment', 'Increment'), ('quickmark', 'Quick Mark')],
                default='increment',
                help_text='Preferred marking technique, applied to every paper.',
                max_length=20,
            ),
        ),
    ]
