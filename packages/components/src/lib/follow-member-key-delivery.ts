import type { TFunction } from 'i18next';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { managementFailureKind } from './e2ee-actionable-failure';
import { toast } from './toast';

/** A key usually arrives within seconds, so nothing that says it is on its way may outlive it. */
export const KEY_SENDING_POLL_MS = 500;
const FAILED_MS = 5_000;
/** How often a failure is read again; then its toast waits for Retry. */
const MAX_FAILED = 120;
/** Reads that may fail in a row before the workspace counts as closed here. */
const MAX_UNREAD = 20;

/** Maps a member key-delivery retry failure to its i18n message key. */
export function memberKeyRetryErrorKey(error: unknown): string {
  const kind = managementFailureKind(error);
  return `e2ee.team.keyRetryError.${kind === 'conflict' ? 'generic' : kind}`;
}

/**
 * Follows the workspace key of a member who was just let in, in one toast: this device has
 * to stay open until the key is out, then the member has joined. The toast mirrors the
 * host, so it settles whoever retries a delivery that failed: the host by itself, Settings,
 * or the toast. It outlives the surface that asked.
 */
export async function followMemberKeyDelivery(input: {
  t: TFunction;
  sameLogin: () => boolean;
  runtime: Partial<Pick<E2eeWorkspaceRuntime, 'memberKeyDeliveries' | 'retryMemberKeyDelivery'>>;
  workspaceId: string;
  requestId: string;
  /** The toast that already asks to keep Lody open. */
  toastId: string;
  /** What to say once the key is out, and while it is not. */
  joined: string;
  notYet: string;
}): Promise<void> {
  const { t, sameLogin, runtime, workspaceId, requestId, toastId, joined, notYet } = input;
  const view = { failed: false, retrying: false, following: true };
  const showSending = () => {
    view.failed = false;
    toast(t('e2ee.joinRequest.keepOpen'), { id: toastId, duration: 0 });
  };
  const showFailed = (reason: string) => {
    view.failed = true;
    toast.error(notYet, {
      id: toastId,
      description: t(reason),
      duration: 0,
      action: runtime.retryMemberKeyDelivery && {
        label: t('e2ee.team.keyRetry'),
        onClick: () => void retry(),
      },
    });
  };
  const retry = async () => {
    if (view.retrying || !sameLogin()) return;
    view.retrying = true;
    showSending();
    try {
      await runtime.retryMemberKeyDelivery!(workspaceId, requestId);
      if (!view.following && sameLogin()) void followMemberKeyDelivery(input);
    } catch (error) {
      if (sameLogin()) showFailed(memberKeyRetryErrorKey(error));
    } finally {
      view.retrying = false;
    }
  };
  let unread = 0;
  let failures = 0;
  while (runtime.memberKeyDeliveries) {
    if (!sameLogin()) return;
    const items = await runtime.memberKeyDeliveries(workspaceId).then(
      (result) => result.items,
      () => null
    );
    if (!sameLogin()) return;
    const state =
      items && (items.find((item) => item.requestId === requestId)?.state ?? 'delivered');
    if (state === 'delivered') break;
    unread = state ? 0 : unread + 1;
    if (unread === MAX_UNREAD) {
      toast.dismiss(toastId);
      return;
    }
    if (state === 'failed') {
      if (!view.failed && !view.retrying) showFailed('e2ee.team.keyFailed');
      if (++failures === MAX_FAILED) {
        view.following = false;
        return;
      }
    } else if (state && view.failed) showSending();
    await new Promise((resolve) =>
      setTimeout(resolve, view.failed ? FAILED_MS : KEY_SENDING_POLL_MS)
    );
  }
  if (sameLogin()) toast.success(joined, { id: toastId });
}
