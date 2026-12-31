import * as stylex from '@stylexjs/stylex';
import {
  canManageWorkspaceBot,
  type BotCollabActionErrorCode,
  type BotCollabFailureCode,
  type BotCollabRequestAction,
  type BotCollabRequestDoc,
  type BotCollabRequestKind,
  type BotCollabRequestStatus,
  type SessionBotRequestsResponse,
  type WorkspaceBot,
} from '@lody/shared';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import type { TFunction } from 'i18next';
import { atom, useAtomValue, useStore } from 'jotai';
import { AlertCircle, Bell, Bot, CheckCircle2, Clock, Sparkles, XCircle } from 'lucide-react';
import { useCallback, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { machineOnlineStatusAtomFamily } from '@/atoms/presence';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { acquireBotRequestsRoom } from '@/lib/bot-flock-rooms';
import { toast } from '@/lib/toast';
import { writeWorkspaceBotCollabRequest } from '@/lib/workspace-catalog-write';
import type { ColleagueSendMode } from './bot-collab-request-send';
import { botSurface } from './bot-surface';

export type RequesterVisibleCollabStatus = Exclude<BotCollabRequestStatus, 'draft_ready'>;

const BOT_COLLAB_DISMISSED_STORAGE_KEY_PREFIX = 'lody:botCollabDismissed:v1:';
const MAX_DISMISSED_COLLAB_IDS = 500;
const MAX_DISMISSED_COLLAB_BOTS = 50;
const EMPTY_DISMISSED_IDS: ReadonlySet<string> = new Set();

const dismissedMemoryCache = new Map<string, ReadonlySet<string>>();
const dismissedListenersByBot = new Map<string, Set<() => void>>();

const botCollabDismissedStorageKey = (botId: string): string =>
  `${BOT_COLLAB_DISMISSED_STORAGE_KEY_PREFIX}${botId}`;

function setDismissedCacheEntry(botId: string, ids: ReadonlySet<string>): void {
  if (!dismissedMemoryCache.has(botId) && dismissedMemoryCache.size >= MAX_DISMISSED_COLLAB_BOTS) {
    const oldest = dismissedMemoryCache.keys().next();
    if (!oldest.done) {
      dismissedMemoryCache.delete(oldest.value);
    }
  }
  dismissedMemoryCache.set(botId, ids);
}

function hydrateDismissedFromStorage(botId: string): ReadonlySet<string> {
  if (typeof localStorage === 'undefined') return EMPTY_DISMISSED_IDS;
  try {
    const raw = localStorage.getItem(botCollabDismissedStorageKey(botId));
    if (!raw) return EMPTY_DISMISSED_IDS;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return EMPTY_DISMISSED_IDS;
    const ids = parsed.filter(
      (item): item is string => typeof item === 'string' && item.length > 0
    );
    return ids.length > 0 ? new Set(ids.slice(-MAX_DISMISSED_COLLAB_IDS)) : EMPTY_DISMISSED_IDS;
  } catch {
    return EMPTY_DISMISSED_IDS;
  }
}

function persistDismissedToStorage(botId: string, ids: ReadonlySet<string>): void {
  if (typeof localStorage === 'undefined') return;
  const storageKey = botCollabDismissedStorageKey(botId);
  try {
    if (ids.size === 0) {
      localStorage.removeItem(storageKey);
    } else {
      localStorage.setItem(
        storageKey,
        JSON.stringify(Array.from(ids).slice(-MAX_DISMISSED_COLLAB_IDS))
      );
    }
  } catch {
    /** Ignore unavailable or quota-full storage while keeping in-memory state. */
  }
}

function readDismissedBotCollabIds(botId: string): ReadonlySet<string> {
  if (!botId) return EMPTY_DISMISSED_IDS;
  const cached = dismissedMemoryCache.get(botId);
  if (cached) return cached;
  const hydrated = hydrateDismissedFromStorage(botId);
  if (hydrated !== EMPTY_DISMISSED_IDS || dismissedListenersByBot.has(botId)) {
    setDismissedCacheEntry(botId, hydrated);
  }
  return hydrated;
}

function dismissBotCollabRequests(
  botId: string,
  requestIds: readonly string[]
): ReadonlySet<string> {
  if (!botId) return EMPTY_DISMISSED_IDS;
  const current = readDismissedBotCollabIds(botId);
  let changed = false;
  const next = new Set(current);
  for (const id of requestIds) {
    const trimmed = id.trim();
    if (!trimmed || next.has(trimmed)) continue;
    next.add(trimmed);
    changed = true;
  }
  if (!changed) return current;
  const trimmedSet =
    next.size > MAX_DISMISSED_COLLAB_IDS
      ? new Set(Array.from(next).slice(-MAX_DISMISSED_COLLAB_IDS))
      : next;
  setDismissedCacheEntry(botId, trimmedSet);
  persistDismissedToStorage(botId, trimmedSet);
  const listeners = dismissedListenersByBot.get(botId);
  if (listeners) {
    for (const listener of listeners) {
      listener();
    }
  }
  return trimmedSet;
}

function subscribeBotCollabDismissed(botId: string, listener: () => void): () => void {
  if (!botId) return () => {};
  let listeners = dismissedListenersByBot.get(botId);
  if (!listeners) {
    listeners = new Set();
    dismissedListenersByBot.set(botId, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
    if (listeners && listeners.size === 0) {
      dismissedListenersByBot.delete(botId);
      if (dismissedMemoryCache.get(botId) === EMPTY_DISMISSED_IDS) {
        dismissedMemoryCache.delete(botId);
      }
    }
  };
}

/**
 * Bounded per-Bot store of colleague collaboration request IDs that the user
 * has confirmed/hidden from the Bot Task Board (and passive outgoing Inbox
 * notices), persisted in `localStorage` without mutating the shared two-party
 * Workspace Flock `botRequest` row.
 */
export function useBotCollabDismissed(botId: string | null | undefined): {
  dismissedIds: ReadonlySet<string>;
  dismissRequests: (requestIds: readonly string[]) => void;
} {
  const normalizedBotId = botId ?? '';
  const subscribe = useCallback(
    (listener: () => void) => subscribeBotCollabDismissed(normalizedBotId, listener),
    [normalizedBotId]
  );
  const getSnapshot = useCallback(
    () => readDismissedBotCollabIds(normalizedBotId),
    [normalizedBotId]
  );
  const dismissedIds = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_DISMISSED_IDS);
  const dismissRequests = useCallback(
    (requestIds: readonly string[]) => {
      dismissBotCollabRequests(normalizedBotId, requestIds);
    },
    [normalizedBotId]
  );
  return { dismissedIds, dismissRequests };
}

const styles = stylex.create({
  statusBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    paddingBlock: 2,
    paddingInline: space[2],
    borderRadius: radius.full,
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    fontWeight: 600,
    flexShrink: 0,
  },
  sendModeBanner: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    flexWrap: 'wrap',
    paddingBlock: 6,
    paddingInline: 10,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    color: colors.secondaryLabel,
  },
  sendModeLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  sendModeGroup: {
    display: 'inline-flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 4,
  },
  sendModePill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    height: 24,
    paddingInline: 8,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: radius.full,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    fontWeight: 500,
    cursor: 'pointer',
  },
  sendModePillActive: {
    backgroundColor: colors.elevatedBackground,
    borderColor: colors.separator,
    color: colors.label,
    fontWeight: 600,
  },
});

export function isOwnPrimaryBotSession(
  bot: WorkspaceBot | null | undefined,
  sessionId: string | null | undefined,
  currentUserId: string | null | undefined
): boolean {
  return Boolean(
    bot &&
    bot.kind === 'primary' &&
    sessionId &&
    sessionId === bot.activeSessionId &&
    currentUserId &&
    canManageWorkspaceBot(bot, currentUserId)
  );
}

/** Decisions on their way to the Bot's host, so every surface shows the same state. */
const submittingBotCollabRequestsAtom = atom<ReadonlySet<string>>(new Set<string>());

export function useIsBotCollabRequestSubmitting(requestId: string): boolean {
  return useAtomValue(submittingBotCollabRequestsAtom).has(requestId);
}

export function formatBotCollabActionError(args: {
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
    const check = (rows: ReturnType<typeof acquireBotRequestsRoom>['snapshot']) => {
      const status = rows[request.toBotId]?.[request.requestId]?.status;
      if (status && status !== fromStatus) finish(true);
    };
    const lease = acquireBotRequestsRoom(runtime, check);
    release = lease.release;
    if (done) release();
    else check(lease.snapshot);
  });
}

/**
 * Sends the owner's decision to the computer that hosts the Bot, from any device.
 * Resolves `null` after telling the user why it was not applied; the request's own
 * state is then unchanged, or already shows what another device decided.
 */
export function useSendBotCollabAction(): (
  bot: Pick<WorkspaceBot, 'machineId' | 'activeSessionId'>,
  action: BotCollabRequestAction
) => Promise<SessionBotRequestsResponse | null> {
  const { t } = useTranslation();
  const store = useStore();
  return useCallback(
    async (bot, action) => {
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

      const { requestId, toBotId } = action;
      const isDecision = action.kind !== 'read_draft';
      if (isDecision) {
        const submitting = store.get(submittingBotCollabRequestsAtom);
        if (submitting.has(requestId)) return null;
        store.set(submittingBotCollabRequestsAtom, new Set(submitting).add(requestId));
      }
      const fromStatus: BotCollabRequestStatus =
        action.kind === 'send_draft' || action.kind === 'cancel_draft' ? 'draft_ready' : 'pending';
      try {
        const reply = await runtime.requestMachineBotRequests(bot.machineId, {
          sessionId: bot.activeSessionId,
          action,
        });
        if (reply.ok) {
          // The answer can arrive before the synced row; hold the state until the row shows it.
          if (isDecision) {
            await waitForBotCollabRequestChange(runtime, { toBotId, requestId }, fromStatus, 5_000);
          }
          return reply;
        }
        if (reply.code === 'unconfirmed' && isDecision) {
          toast.info(t('bot.collab.confirming', 'Not sure this went through yet. Checking…'));
          if (await waitForBotCollabRequestChange(runtime, { toBotId, requestId }, fromStatus)) {
            return null;
          }
        }
        return fail(reply.code, reply.error);
      } catch (error) {
        return fail(undefined, error instanceof Error ? error.message : String(error));
      } finally {
        if (isDecision) {
          const next = new Set(store.get(submittingBotCollabRequestsAtom));
          next.delete(requestId);
          store.set(submittingBotCollabRequestsAtom, next);
        }
      }
    },
    [store, t]
  );
}

export async function cancelBotCollabRequest(
  runtime: WorkspaceRuntime,
  request: BotCollabRequestDoc,
  t: TFunction
): Promise<boolean> {
  if (request.status !== 'pending') return false;
  try {
    const now = Date.now();
    await writeWorkspaceBotCollabRequest(runtime, {
      ...request,
      status: 'cancelled',
      completedAt: now,
      updatedAt: now,
    });
    return true;
  } catch (error) {
    toast.error(
      t('bot.collab.cancelFailed', 'Failed to cancel request'),
      error instanceof Error ? { description: error.message } : undefined
    );
    return false;
  }
}

export function useCancelBotCollabRequest(): {
  cancelRequest: (request: BotCollabRequestDoc) => Promise<boolean>;
  cancellingId: string | null;
  canCancel: boolean;
} {
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const cancellingIdRef = useRef<string | null>(null);

  const cancelRequest = useCallback(
    async (request: BotCollabRequestDoc): Promise<boolean> => {
      if (!runtime || request.status !== 'pending' || cancellingIdRef.current === request.id) {
        return false;
      }
      cancellingIdRef.current = request.id;
      setCancellingId(request.id);
      try {
        return await cancelBotCollabRequest(runtime, request, t);
      } finally {
        if (cancellingIdRef.current === request.id) {
          cancellingIdRef.current = null;
        }
        setCancellingId((prev) => (prev === request.id ? null : prev));
      }
    },
    [runtime, t]
  );

  return { cancelRequest, cancellingId, canCancel: Boolean(runtime) };
}

export function BotCollabSendModeBanner({
  targetName,
  mode,
  modes = ['notify', 'request', 'assistant'],
  willAttachText = false,
  onChange,
}: {
  targetName: string;
  mode: ColleagueSendMode;
  modes?: readonly ColleagueSendMode[];
  /** The text is long enough to travel as a file. */
  willAttachText?: boolean;
  onChange: (next: ColleagueSendMode) => void;
}) {
  const { t } = useTranslation();
  const options: Record<ColleagueSendMode, { label: string; icon: typeof Bell }> = {
    notify: { label: t('bot.collab.sendModeNotify', 'Notify'), icon: Bell },
    request: { label: t('bot.collab.sendModeRequest', 'Request help'), icon: Sparkles },
    assistant: {
      label: t('bot.collab.sendModeAssistant', 'Let my assistant handle it'),
      icon: Bot,
    },
  };
  return (
    <div {...stylex.props(styles.sendModeBanner)} data-bot-collab-send-mode={mode}>
      <div {...stylex.props(styles.sendModeLeft)}>
        <span>
          {mode === 'assistant'
            ? t('bot.collab.sendModeAssistantHint', 'Only your assistant receives this')
            : willAttachText
              ? t(
                  'bot.collab.sendModeFileHint',
                  '{{name}} receives the full text as an attachment',
                  {
                    name: targetName,
                  }
                )
              : t('bot.collab.sendModeWholeHint', '{{name}} receives this whole message', {
                  name: targetName,
                })}
        </span>
      </div>
      <div
        {...stylex.props(styles.sendModeGroup)}
        role="group"
        aria-label={t('bot.collab.sendModeTo', 'To {{name}}', { name: targetName })}
      >
        {modes.map((option) => {
          const { label, icon: Icon } = options[option];
          return (
            <button
              key={option}
              type="button"
              aria-pressed={mode === option}
              data-bot-collab-mode={option}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onChange(option)}
              {...stylex.props(styles.sendModePill, mode === option && styles.sendModePillActive)}
            >
              <Icon size={11} aria-hidden="true" />
              {label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Shown when a message names several people, which only the user's own assistant can handle. */
export function BotCollabMultipleTargetsHint() {
  const { t } = useTranslation();
  return (
    <div {...stylex.props(styles.sendModeBanner)} data-bot-collab-send-mode="multiple">
      {t(
        'bot.collab.sendModeMultiple',
        'You can message one colleague at a time. Your assistant will handle this.'
      )}
    </div>
  );
}

export function BotCollabStatusBadge({
  status,
  kind = 'request',
  hasReply = true,
  isIncoming = false,
}: {
  status: RequesterVisibleCollabStatus;
  kind?: BotCollabRequestKind;
  hasReply?: boolean;
  isIncoming?: boolean;
}) {
  const { t } = useTranslation();
  switch (status) {
    case 'pending':
      return kind === 'notify' ? (
        <span {...stylex.props(styles.statusBadge, botSurface.toneAccent)}>
          <Bell size={11} aria-hidden="true" />
          {isIncoming
            ? t('bot.collab.statusNotifyIncoming', 'New')
            : t('bot.collab.statusNotifyPending', 'Sent')}
        </span>
      ) : (
        <span {...stylex.props(styles.statusBadge, botSurface.toneWarning)}>
          <Clock size={11} aria-hidden="true" />
          {t('bot.collab.statusPending', 'Pending')}
        </span>
      );
    case 'running':
      return (
        <span {...stylex.props(styles.statusBadge, botSurface.toneAccent)}>
          <Spinner size="small" />
          {t('bot.collab.statusRunning', 'In progress')}
        </span>
      );
    case 'completed':
      return (
        <span {...stylex.props(styles.statusBadge, botSurface.toneSuccess)}>
          <CheckCircle2 size={11} aria-hidden="true" />
          {kind === 'notify' && !hasReply
            ? t('bot.collab.statusAcknowledged', 'Seen')
            : t('bot.collab.statusCompleted', 'Replied')}
        </span>
      );
    case 'rejected':
      return (
        <span {...stylex.props(styles.statusBadge, botSurface.toneDanger)}>
          <XCircle size={11} aria-hidden="true" />
          {t('bot.collab.statusRejected', 'Declined')}
        </span>
      );
    case 'failed':
      return (
        <span {...stylex.props(styles.statusBadge, botSurface.toneDanger)}>
          <AlertCircle size={11} aria-hidden="true" />
          {t('bot.collab.statusFailed', 'Failed')}
        </span>
      );
    case 'cancelled':
      return (
        <span {...stylex.props(styles.statusBadge, botSurface.toneMuted)}>
          {t('bot.collab.statusCancelled', 'Cancelled')}
        </span>
      );
  }
}

function formatBotCollabFailure(
  code: BotCollabFailureCode | undefined,
  t: TFunction
): string | undefined {
  switch (code) {
    case 'cancelled':
      return t('bot.collab.failure.cancelled', 'The reply was stopped before it finished.');
    case 'generation_failed':
      return t('bot.collab.failure.generationFailed', 'The assistant ran into an error.');
    case 'empty_reply':
      return t('bot.collab.failure.emptyReply', 'The assistant finished without a reply.');
    case 'attachment_unavailable':
      return t('bot.collab.failure.attachmentUnavailable', 'An attachment could not be opened.');
    case undefined:
      return undefined;
  }
}

export function formatCollabOutcomeCopy(args: {
  status: RequesterVisibleCollabStatus;
  kind?: BotCollabRequestKind;
  isIncoming: boolean;
  targetName: string;
  replyText?: string | null;
  rejectionReason?: string | null;
  errorText?: string | null;
  errorCode?: BotCollabFailureCode;
  includeDefaults?: boolean;
  t: TFunction;
}): string | null {
  const {
    status,
    kind = 'request',
    isIncoming,
    targetName,
    replyText,
    rejectionReason,
    errorText,
    errorCode,
    includeDefaults = true,
    t,
  } = args;
  if (status === 'completed') {
    if (!replyText) {
      return kind === 'notify' && isIncoming && includeDefaults
        ? t('bot.collab.incomingAcknowledgedDefault', 'Marked as seen.')
        : null;
    }
    return isIncoming ? `${t('bot.collab.sentReplyLabel', 'Replied')}: ${replyText}` : replyText;
  }
  if (status === 'rejected') {
    if (isIncoming) {
      return rejectionReason
        ? t('bot.collab.incomingRejectedWithReason', 'You declined: {{reason}}', {
            reason: rejectionReason,
          })
        : t('bot.collab.incomingRejectedDefault', 'You declined this request.');
    }
    return rejectionReason
      ? t('bot.collab.rejectedWithReason', '{{name}} declined: {{reason}}', {
          name: targetName,
          reason: rejectionReason,
        })
      : t('bot.collab.rejectedDefault', '{{name}} declined this request.', { name: targetName });
  }
  if (status === 'failed') {
    return (
      formatBotCollabFailure(errorCode, t) ||
      errorText ||
      (includeDefaults
        ? t('bot.collab.failedDefault', 'The request could not be completed.')
        : null)
    );
  }
  if (status === 'cancelled' && includeDefaults) {
    return t('bot.collab.cancelledDefault', 'You cancelled this.');
  }
  return null;
}
