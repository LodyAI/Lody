import * as stylex from '@stylexjs/stylex';
import {
  canManageWorkspaceBot,
  type BotCollabRequestAction,
  type BotCollabRequestDoc,
  type BotCollabRequestKind,
  type BotCollabRequestStatus,
  type LocalSessionControlRequest,
  type LocalSessionControlResponse,
  type SessionBotRequestsResponse,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import type { TFunction } from 'i18next';
import { useAtomValue } from 'jotai';
import { AlertCircle, Bell, CheckCircle2, Clock, Sparkles, XCircle } from 'lucide-react';
import { useCallback, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { sendLocalSessionControl } from '@/lib/electron-ipc-client';
import { toast } from '@/lib/toast';
import { writeWorkspaceBotCollabRequest } from '@/lib/workspace-catalog-write';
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
  sendModeTarget: {
    fontWeight: 600,
    color: colors.label,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  sendModeGroup: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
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

export async function sendBotSessionControl<
  TResponseType extends LocalSessionControlResponse['type'],
>(
  request: LocalSessionControlRequest,
  responseType: TResponseType
): Promise<
  | { ok: true; response: Extract<LocalSessionControlResponse, { type: TResponseType }> }
  | { ok: false; error?: string }
> {
  try {
    const res = await sendLocalSessionControl(request);
    if (!res.ok) return { ok: false, error: res.error };
    const response = Array.isArray(res.responses)
      ? res.responses.find(
          (item): item is Extract<LocalSessionControlResponse, { type: TResponseType }> =>
            item.type === responseType
        )
      : undefined;
    if (!response) return { ok: false };
    return { ok: true, response };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function sendBotCollabRequestAction(args: {
  bot: Pick<WorkspaceBot, 'machineId' | 'activeSessionId'>;
  workspaceId: WorkspaceId;
  action: BotCollabRequestAction;
  t: TFunction;
}): Promise<SessionBotRequestsResponse | null> {
  const { bot, workspaceId, action, t } = args;
  const result = await sendBotSessionControl(
    {
      type: 'session/bot-requests',
      machineId: bot.machineId,
      workspaceId,
      sessionId: bot.activeSessionId,
      action,
    },
    'session/bot-requests_response'
  );
  if (!result.ok) {
    toast.error(t('bot.collab.actionFailed', 'Action failed'), {
      description: result.error,
    });
    return null;
  }
  if (!result.response.ok) {
    toast.error(t('bot.collab.actionFailed', 'Action failed'), {
      description: result.response.error,
    });
    return null;
  }
  return result.response;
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
  kind,
  onChange,
}: {
  targetName: string;
  kind: BotCollabRequestKind;
  onChange: (next: BotCollabRequestKind) => void;
}) {
  const { t } = useTranslation();
  const isNotify = kind === 'notify';
  return (
    <div {...stylex.props(styles.sendModeBanner)} data-bot-collab-send-mode={kind}>
      <div {...stylex.props(styles.sendModeLeft)}>
        <span {...stylex.props(styles.sendModeTarget)}>
          {t('bot.collab.sendModeTo', 'To {{name}}', { name: targetName })}
        </span>
        <span>
          {isNotify
            ? t('bot.collab.sendModeNotifyHint', 'Notice only')
            : t('bot.collab.sendModeRequestHint', 'Needs approval')}
        </span>
      </div>
      <div {...stylex.props(styles.sendModeGroup)} role="group">
        <button
          type="button"
          aria-pressed={isNotify}
          data-bot-collab-mode="notify"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onChange('notify')}
          {...stylex.props(styles.sendModePill, isNotify && styles.sendModePillActive)}
        >
          <Bell size={11} aria-hidden="true" />
          {t('bot.collab.sendModeNotify', 'Notify')}
        </button>
        <button
          type="button"
          aria-pressed={!isNotify}
          data-bot-collab-mode="request"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onChange('request')}
          {...stylex.props(styles.sendModePill, !isNotify && styles.sendModePillActive)}
        >
          <Sparkles size={11} aria-hidden="true" />
          {t('bot.collab.sendModeRequest', 'Request help')}
        </button>
      </div>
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

export function formatCollabOutcomeCopy(args: {
  status: RequesterVisibleCollabStatus;
  kind?: BotCollabRequestKind;
  isIncoming: boolean;
  targetName: string;
  replyText?: string | null;
  rejectionReason?: string | null;
  errorText?: string | null;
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
