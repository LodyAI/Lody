import type { ScheduleSummary } from '@lody/plugin-sdk/client';
import { renderIntakePrompt, type TriageSettings } from '@lody/shared/plugins/feedback-triage';
import { recipeZip, type Resource } from '../../../lib/workflow-sharing/portable';

export const FEEDBACK_TRIAGE_SCHEDULE_NAME = 'Feedback Triage Intake';

export function matchesFeedbackTriageIntakeSchedule(
  schedule: ScheduleSummary,
  settings: Pick<TriageSettings, 'targetProjectId'>
): boolean {
  return (
    (Boolean(settings.targetProjectId) && schedule.project?.projectId === settings.targetProjectId) ||
    (!schedule.project && schedule.title === FEEDBACK_TRIAGE_SCHEDULE_NAME)
  );
}

export function buildFeedbackTriageRecipeZip(options: {
  title?: string;
  author: string;
  settings: TriageSettings;
  projectRepo?: string;
  cronExpression?: string;
}): { resources: Resource[]; zipBytes: Uint8Array } {
  const title = options.title?.trim() || FEEDBACK_TRIAGE_SCHEDULE_NAME;
  const author = options.author.trim();
  const cronExpression = options.cronExpression?.trim() || '0 9 * * *';
  const prompt = renderIntakePrompt({
    ...options.settings,
    defaultRepo: options.settings.defaultRepo?.trim() || options.projectRepo?.trim() || '',
  });
  const resources: Resource[] = [
    {
      path: 'schedules/1.yaml',
      definition: {
        schemaVersion: 1,
        kind: 'schedule',
        name: FEEDBACK_TRIAGE_SCHEDULE_NAME,
        promptFile: '../texts/1.md',
        trigger: {
          kind: 'cron',
          expression: cronExpression,
        },
      },
      prompt,
    },
  ];
  return {
    resources,
    zipBytes: recipeZip(title, author, resources),
  };
}
