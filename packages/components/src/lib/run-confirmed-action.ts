import type { TFunction } from 'i18next';
import { toast } from '@/lib/toast';

let failureCount = 0;

/**
 * Runs what the user confirmed after its dialog has already closed. No dialog is
 * left to show a failure, so it reports as a toast whose Retry runs the same action
 * with the same input. Resolves whether the action succeeded.
 */
export async function runConfirmedAction(
  t: TFunction,
  run: () => void | Promise<void>,
  failureTitle?: string
): Promise<boolean> {
  try {
    await run();
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    toast.error(failureTitle ?? message, {
      description: failureTitle ? message : undefined,
      // Two failed actions can share a title; each keeps its own Retry.
      id: `confirmed-action:${++failureCount}`,
      action: {
        label: t('common.retry', 'Retry'),
        onClick: () => void runConfirmedAction(t, run, failureTitle),
      },
    });
    return false;
  }
}
