import type {
  BotCollabActionErrorCode,
  BotCollabDecision,
  BotCollabRequestDoc,
  BotCollabRequestStatus,
  SessionBotRequestsResponse,
  WorkspaceBot,
} from '@lody/shared';
import type { TFunction } from 'i18next';
import { atom, useAtomValue, useStore } from 'jotai';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { machineOnlineStatusAtomFamily } from '@/atoms/presence';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { botRequestsRoom } from '@/lib/bot-flock-rooms';
import { toast } from '@/lib/toast';
import { writeWorkspaceBotCollabRequest } from '@/lib/workspace-catalog-write';

/**
 * Requests whose decision or withdrawal is on its way. Shared, so every surface shows the
 * same state and none of them can submit twice.
 */
const submittingBotCollabRequestsAtom = atom<ReadonlySet<string>>(new Set<string>());

export const useSubmittingBotCollabRequests = (): ReadonlySet<string> =>
  useAtomValue(submittingBotCollabRequestsAtom);

/** Marks the request as submitting, or returns `null` when something else already did. */
function beginSubmitting(
  store: ReturnType<typeof useStore>,
  requestId: string
): (() => void) | null {
  const submitting = store.get(submittingBotCollabRequestsAtom);
  if (submitting.has(requestId)) return null;
  store.set(submittingBotCollabRequestsAtom, new Set(submitting).add(requestId));
  return () => {
    const next = new Set(store.get(submittingBotCollabRequestsAtom));
    next.delete(requestId);
    store.set(submittingBotCollabRequestsAtom, next);
  };
}

function formatBotCollabActionError(args: {
  code: BotCollabActionErrorCode | undefined;
  machineName: string;
  t: TFunction;
}): string | undefined {
  const { code, machineName, t } = args;
  switch (code) {
    case 'already_handled':
      return t('bot.collab.actionError.alreadyHandled', 'Already handled on another device.');
    case 'withdrawn':
      return t('bot.collab.actionError.withdrawn', 'The sender withdrew this message.');
    case 'not_found':
      return t('bot.collab.actionError.notFound', 'This message no longer exists.');
    case 'not_owner':
      return t('bot.collab.actionError.notOwner', 'Only the assistant’s owner can do this.');
    case 'sync_failed':
      return t(
        'bot.collab.actionError.syncFailed',
        '{{name}} has not received this message yet. Try again shortly.',
        { name: machineName }
      );
    case 'wrong_host':
      return t(
        'bot.collab.actionError.wrongHost',
        'This assistant has moved to another computer. Refresh and try again.'
      );
    case 'runtime_unavailable':
      return t(
        'bot.collab.actionError.runtimeUnavailable',
        'This assistant cannot run on {{name}}. Check its settings.',
        { name: machineName }
      );
    case 'attachment_unavailable':
      return t(
        'bot.collab.actionError.attachmentUnavailable',
        'An attachment cannot be opened. Ask the sender to send it again.'
      );
    case 'draft_unavailable':
      return t(
        'bot.collab.actionError.draftUnavailable',
        'The draft is no longer available on {{name}}.',
        { name: machineName }
      );
    case 'reply_too_long':
      return t(
        'bot.collab.actionError.replyTooLong',
        'The reply is too long to send. Shorten it and try again.'
      );
    case 'machine_offline':
      return t(
        'bot.collab.actionError.machineOffline',
        '{{name}} is offline. Try again when it is back online.',
        { name: machineName }
      );
    case 'machine_outdated':
      return t('bot.collab.actionError.machineOutdated', 'Update Lody on {{name}} first.', {
        name: machineName,
      });
    case 'unconfirmed':
      return t(
        'bot.collab.actionError.unconfirmed',
        '{{name}} did not confirm this. The message is unchanged, so you can try again.',
        { name: machineName }
      );
    case undefined:
      return undefined;
  }
}

const CONFIRMATION_WAIT_MS = 20_000;

/** Whether the request leaves `fromStatus` in the synced table before the wait ends. */
export function waitForBotCollabRequestChange(
  runtime: WorkspaceRuntime,
  request: { readonly toBotId: string; readonly requestId: string },
  fromStatus: BotCollabRequestStatus,
  waitMs: number = CONFIRMATION_WAIT_MS
): Promise<boolean> {
  return new Promise((resolve) => {
    let release: () => void = () => {};
    let done = false;
    const finish = (changed: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      release();
      resolve(changed);
    };
    const timer = setTimeout(() => finish(false), waitMs);
    const room = botRequestsRoom(runtime);
    const check = () => {
      const status = room.getSnapshot()[request.toBotId]?.[request.requestId]?.status;
      if (status && status !== fromStatus) finish(true);
    };
    release = room.subscribe(check);
    check();
  });
}

/**
 * Sends the owner's decision to the computer that hosts the Bot, from any device.
 * Resolves `null` after telling the user why it was not applied; the request's own
 * state is then unchanged, or already shows what another device decided.
 */
export function useSendBotCollabAction(): (
  bot: Pick<WorkspaceBot, 'id' | 'machineId' | 'activeSessionId'>,
  requestId: string,
  decision: BotCollabDecision
) => Promise<SessionBotRequestsResponse | null> {
  const { t } = useTranslation();
  const store = useStore();
  return useCallback(
    async (bot, requestId, decision) => {
      const runtime = store.get(activeWorkspaceRuntimeAtom);
      const machineName =
        store.get(getMachineMetaByIdAtomFamily(bot.machineId))?.name?.trim() || bot.machineId;
      const fail = (code: BotCollabActionErrorCode | undefined, detail?: string): null => {
        const description =
          formatBotCollabActionError({ code, machineName, t }) ?? (detail || undefined);
        if (code === 'already_handled' || code === 'withdrawn') {
          toast.info(description ?? '');
        } else {
          toast.error(t('bot.collab.actionFailed', 'Action failed'), { description });
        }
        return null;
      };
      if (!runtime?.requestMachineBotRequests) return fail(undefined);
      if (
        bot.machineId !== store.get(localMachineIdAtom) &&
        store.get(machineOnlineStatusAtomFamily(bot.machineId)) === 'offline'
      ) {
        return fail('machine_offline');
      }

      const target = { toBotId: bot.id, requestId };
      const settles = decision.kind !== 'read_draft';
      const finish = settles ? beginSubmitting(store, requestId) : () => {};
      if (!finish) return null;
      const fromStatus: BotCollabRequestStatus =
        decision.kind === 'send_draft' || decision.kind === 'cancel_draft'
          ? 'draft_ready'
          : 'pending';
      try {
        const reply = await runtime.requestMachineBotRequests(bot.machineId, {
          sessionId: bot.activeSessionId,
          action: { ...decision, ...target },
        });
        if (reply.ok) {
          // The answer can arrive before the synced row; hold the state until the row shows it.
          if (settles) {
            await waitForBotCollabRequestChange(runtime, target, fromStatus, 5_000);
          }
          return reply;
        }
        if (reply.code === 'unconfirmed' && settles) {
          toast.info(t('bot.collab.confirming', 'Not sure this went through yet. Checking…'));
          if (await waitForBotCollabRequestChange(runtime, target, fromStatus)) {
            return null;
          }
        }
        return fail(reply.code, reply.error);
      } catch (error) {
        return fail(undefined, error instanceof Error ? error.message : String(error));
      } finally {
        finish();
      }
    },
    [store, t]
  );
}

/** Withdraws the user's own request while the colleague has not decided on it. */
export function useCancelBotCollabRequest(): {
  cancelRequest: (request: BotCollabRequestDoc) => Promise<void>;
  canCancel: boolean;
} {
  const { t } = useTranslation();
  const store = useStore();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const cancelRequest = useCallback(
    async (request: BotCollabRequestDoc) => {
      if (!runtime || request.status !== 'pending') return;
      const finish = beginSubmitting(store, request.id);
      if (!finish) return;
      try {
        const now = Date.now();
        await writeWorkspaceBotCollabRequest(runtime, {
          ...request,
          status: 'cancelled',
          completedAt: now,
          updatedAt: now,
        });
      } catch (error) {
        toast.error(
          t('bot.collab.cancelFailed', 'Failed to cancel request'),
          error instanceof Error ? { description: error.message } : undefined
        );
      } finally {
        finish();
      }
    },
    [runtime, store, t]
  );
  return { cancelRequest, canCancel: Boolean(runtime) };
}
