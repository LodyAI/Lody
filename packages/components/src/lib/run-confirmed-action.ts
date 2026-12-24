import type { TFunction } from 'i18next';
import { toast } from '@/lib/toast';

let actionCount = 0;

export interface ConfirmedActionOptions {
  failureTitle?: string;
  /** Shown while the action runs. For remote work no other surface reports on. */
  pendingTitle?: string;
  /**
   * Puts the closed form back on screen with what the user typed, and why it
   * failed. Returning `false` means the form cannot open now; the toast then offers
   * Retry.
   */
  reopen?: (message: string) => boolean | void;
  /**
   * `false` for what must be confirmed again, such as deleting a workspace: a toast
   * is no place to repeat it with one click.
   */
  offerRetry?: boolean;
  /** Whether the surface that owns the form still exists. */
  canReopen?: () => boolean;
}

/**
 * Runs what the user confirmed after its dialog has already closed. No dialog is
 * left to show a failure, so it reports as a toast: Edit reopens the form with its
 * input when the caller can, otherwise Retry runs the same action with the same
 * input. Resolves whether the action succeeded.
 */
export async function runConfirmedAction(
  t: TFunction,
  run: () => void | Promise<void>,
  options: ConfirmedActionOptions = {}
): Promise<boolean> {
  const { failureTitle, pendingTitle, reopen, canReopen, offerRetry = true } = options;
  // Two actions can share a title; each keeps its own toast.
  const id = `confirmed-action:${++actionCount}`;
  if (pendingTitle) toast(pendingTitle, { id, duration: 0 });
  try {
    await run();
    if (pendingTitle) toast.dismiss(id);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const report = (editable: boolean) => {
      const retry = () => {
        toast.dismiss(id);
        void runConfirmedAction(t, run, options);
      };
      toast.error(failureTitle ?? message, {
        description: failureTitle ? message : undefined,
        id,
        // The toast is the only thing still holding the user's input.
        duration: editable || offerRetry ? 0 : undefined,
        action: editable
          ? {
              label: t('common.edit', 'Edit'),
              onClick: () => {
                if ((canReopen?.() ?? true) && reopen?.(message) !== false) toast.dismiss(id);
                else report(false);
              },
            }
          : offerRetry
            ? { label: t('common.retry', 'Retry'), onClick: retry }
            : undefined,
      });
    };
    report(reopen !== undefined && (canReopen?.() ?? true));
    return false;
  }
}
