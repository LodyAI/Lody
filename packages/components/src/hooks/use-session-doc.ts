import { buildDraftUserHistoryEntry } from '@/lib/session-attachment-draft';
import type { SessionAttachmentDraft } from '@/lib/session-attachment-draft';
import { matchesSavedEdit } from '@/lib/session-send-status';
import { acceptSessionUserTurn } from '../lib/session-send-admission';
import {
  hasOwnerLease,
  projectSessionControls,
  projectedQueue,
  orderOwnerRows,
  removeOwnerRow,
  setOwnerEditing,
} from '@/lib/session-queue-owner';
import { replaceQueueItem } from '../lib/session-send-delivery';
import { extractCanonicalTurnRunConfig } from '../lib/workspace-accepted-inputs';
import {
  getCanonicalWorkspaceTransportProvider,
  isCanonicalUnsupportedError,
  type CanonicalWorkspaceAttachmentUpload,
  type CanonicalWorkspaceQuote,
} from '../providers/canonical-app-server-registry';
import i18next from 'i18next';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { arrayMove } from '@dnd-kit/sortable';
import {
  isSessionQueueRevision,
  getServerNow,
  getSessionRoomId,
  normalizeSessionInputBlocks,
  normalizeSessionTurnInputConfig,
  type MessageQueueItem,
  type MessageQueueItemInput,
  type QueuedMessageEditPatch,
  type RoostHistorySyncState,
} from '@lody/shared';
import type { SessionHistory, SessionHistoryInput, SessionId, SessionMeta } from '@lody/shared';
import { v4 as uuidv4 } from 'uuid';
import { useAtomValue, useStore } from 'jotai';
import { sessionMetaCacheAtom } from '@/atoms/doc-meta';
import { usePostHog } from '@/lib/posthog-context';
import { captureSessionChatEvent } from '@/lib/session-chat-analytics';
import {
  activeWorkspaceRuntimeAtom,
  type SessionDocInput,
  type SessionDocState,
  type SessionDocStore,
  type WorkspaceRuntime,
} from '@/atoms/runtime';
import { browserOnlineAtom } from '@/atoms/control-connection';
import type { RoomSyncState } from '@/lib/room-sync-state';
import { subscribeLatestOnAnimationFrame } from '@/lib/latest-frame-subscription';
import {
  isLatestAssistantForkBlockedByAgentSwitch,
  subscribeOnFrame,
  type ConversationView,
} from '@/lib/conversation-view';
import type { HistorySendDelivery } from '@/lib/session-send-delivery';

declare global {
  interface Window {
    currentMirror?: () => SessionDocState;
    currentSessionDoc?: unknown;
    sessionState?: SessionDocState;
  }
}

export type PushMessageQueueInput = Omit<
  MessageQueueItemInput,
  | '$cid'
  | 'timestamp'
  | 'userTurnId'
  | 'operationId'
  | 'isEditing'
  | 'editingStartedAt'
  | 'e2eeIntent'
> & {
  /** Signed by the send path itself in encrypted workspaces, never by the composer. */
  e2eeIntent?: string;
  isEditing?: boolean;
  editingStartedAt?: number;
  timestamp?: string;
  userTurnId?: string;
  operationId?: string;
  attachments?: SessionAttachmentDraft[];
};

export function canSaveQueuedEditCanonicallyOnCloud(args: {
  readonly inputConfig?: Record<string, unknown> | null;
  readonly inputBlocks: readonly unknown[];
  readonly attachments?: readonly { readonly ready?: unknown }[];
}): boolean {
  if (args.attachments?.some((item) => !item.ready)) return false;
  const raw = args.inputConfig;
  if (raw) {
    if (raw.agentRoleId === null || raw.modelId === null || raw.modeId === null) return false;
    if (raw.replyTo !== undefined && raw.replyTo !== null) return false;
    if (Array.isArray(raw.issuePRMentions) && raw.issuePRMentions.length > 0) return false;
    if (raw.customAcp !== undefined && raw.customAcp !== null) return false;
    if (raw.runtimeOverrides !== undefined && raw.runtimeOverrides !== null) return false;
  }
  for (const block of args.inputBlocks) {
    if (!block || typeof block !== 'object') return false;
    const rec = block as Record<string, unknown>;
    if (rec.type === 'text') {
      if (Array.isArray(rec.spans) && rec.spans.length > 0) return false;
      continue;
    }
    if (rec.type === 'image' || rec.type === 'file') continue;
    return false;
  }
  return true;
}

export type UseSessionDocResult = {
  loadError?: boolean;
  /** Control-plane state (session, queue, preview, fork, cursor, runtime config). */
  doc: SessionDocState;
  /**
   * Windowed access to the turns; null until the store is loaded. Components
   * must read history only through this view.
   */
  history: ConversationView | null;
  historySync?: RoostHistorySyncState;
  addHistory: (
    history: Omit<SessionHistoryInput, 'id'> & { id?: string },
    options?: {
      delivery?: HistorySendDelivery;
      attachments?: SessionAttachmentDraft[];
      onAccepted?: () => void;
    }
  ) => Promise<{ entry: SessionHistory; accepted?: 'written' | 'pending' }>;
  pushMessageQueue: (
    item: PushMessageQueueInput,
    options?: { onAccepted?: () => void }
  ) => Promise<void>;
  /**
   * Save a composer edit of row `cid`: the same admission as a new queued
   * message (receipt, signature, attachment preparation), replacing the row
   * under its message id instead of appending one.
   */
  saveMessageQueueEdit: (
    cid: string,
    patch: QueuedMessageEditPatch,
    options?: {
      attachments?: SessionAttachmentDraft[];
      onAccepted?: () => void;
      canonicalLease?: {
        editToken: string;
        version: string;
        operationId?: string;
      };
    }
  ) => Promise<void>;
  removeMessageQueueItem: (target: string | MessageQueueItem) => Promise<void>;
  updateMessageQueueItem: (
    cid: string,
    updater: (item: MessageQueueItem) => MessageQueueItem
  ) => Promise<void>;
  reorderMessageQueueItem: (activeCid: string, overCid: string) => Promise<void>;
  updateHistoryEntry: (
    historyId: string,
    updater: (entry: SessionHistoryInput) => SessionHistoryInput
  ) => Promise<void>;
  /** Resolves when all pending local CRDT changes have been flushed to the server. */
  waitUntilSynced: () => Promise<void>;
  ready: boolean;
  synced: boolean;
  /** Raw room sync state; `synced` collapses this + browser online into a boolean. */
  syncState: RoomSyncState;
};

export type UseSessionDocOptions = {
  enabled?: boolean;
  syncEnabled?: boolean;
};

export type UseSessionDocSyncStateResult = {
  ready: boolean;
  synced: boolean;
  syncState: RoomSyncState;
  hasLocalHistory: boolean;
  forkBlockedByAgentSwitch: boolean;
};

type SessionHistoryHint = Pick<
  SessionMeta,
  'lastMessageAt' | 'latestUserMsgId' | 'lastHandledUserMsgId' | 'processingUserMsgId'
>;
const emptyHistorySync = () => undefined;
const ignoreHistorySync = () => () => {};
const SESSION_LOAD_RETRY_FIRST_MS = 250;
const SESSION_LOAD_RETRY_MAX_MS = 5_000;

function isTransientSessionLoadError(error: unknown): boolean {
  const message = String((error as Error | undefined)?.message ?? error);
  return message.includes('cloud_visibility_unavailable');
}

function nextSessionLoadRetryDelayMs(attempt: number): number {
  return Math.min(SESSION_LOAD_RETRY_FIRST_MS * 2 ** attempt, SESSION_LOAD_RETRY_MAX_MS);
}

export function sessionMetaSuggestsHistory(session: SessionHistoryHint | null | undefined) {
  return Boolean(
    session?.latestUserMsgId ||
    session?.lastHandledUserMsgId ||
    session?.processingUserMsgId ||
    typeof session?.lastMessageAt === 'number'
  );
}

export function useSessionDoc(
  sessionId: SessionId,
  options: UseSessionDocOptions = {}
): UseSessionDocResult {
  const enabled = options.enabled ?? true;
  const syncEnabled = options.syncEnabled ?? enabled;
  const store = useStore();
  const postHog = usePostHog();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const browserOnline = useAtomValue(browserOnlineAtom);
  const fallbackDoc = useMemo<SessionDocInput>(
    () => ({
      session: { id: sessionId },
      mq: [],
      inputQueue: [],
      inputQueueOffers: {},
      inputQueueHeads: {},
      inputQueueClaims: {},
      inputQueueReceipts: {},
      humanInputReceipts: {},
      rpcDispatchOriginals: {},
      queueDispatchOriginals: {},
      cancelRequest: undefined,
      forkOperation: undefined,
      notification: undefined,
      preview: undefined,
      externalHistoryCursor: undefined,
      acpRuntimeConfig: undefined,
      workItems: {},
      botConfig: undefined,
    }),
    [sessionId]
  );
  // An already-open store renders in the first commit: switching to a cached
  // conversation must not paint an empty frame while a promise settles.
  const [loadedStore, setLoadedStore] = useState<SessionDocStore | null>(
    () => (enabled && runtime?.peekSessionStore?.(sessionId)) || null
  );
  const [ready, setReady] = useState(() => loadedStore !== null);
  const [loadError, setLoadError] = useState(false);
  const [syncState, setSyncState] = useState<RoomSyncState>(
    () => loadedStore?.getSyncState() ?? 'idle'
  );
  const [state, setState] = useState<SessionDocState>(
    () => loadedStore?.getState() ?? (fallbackDoc as SessionDocState)
  );
  useEffect(() => {
    let cancelled = false;
    setLoadError(false);
    let acquiredStore = false;
    let unsubscribe: (() => void) | null = null;
    let unsubscribeSyncState: (() => void) | null = null;
    // Dev-only debug globals would pin the doc in production; track what this
    // effect instance published so cleanup only clears its own values.
    let debugStore: SessionDocStore | null = null;
    let debugSessionState: SessionDocState | null = null;
    const openStore = enabled && runtime ? runtime.peekSessionStore?.(sessionId) : undefined;
    if (openStore) {
      // Show the open store now; the acquire below only takes the reference.
      setLoadedStore(openStore);
      setState(openStore.getState());
      setSyncState(openStore.getSyncState());
      setReady(true);
    } else {
      setReady(false);
      setSyncState('idle');
      setState(fallbackDoc as SessionDocState);
    }

    if (!enabled) {
      setLoadedStore(null);
      return () => {};
    }

    if (!runtime) {
      setLoadedStore(null);
      return () => {};
    }

    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempts = 0;

    const clearRetryTimer = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const scheduleRetry = () => {
      if (cancelled || retryTimer !== null) return;
      const delay = nextSessionLoadRetryDelayMs(retryAttempts);
      retryAttempts += 1;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!cancelled) void loadStore();
      }, delay);
    };

    const onOnline = () => {
      if (cancelled || acquiredStore || retryTimer === null) return;
      clearRetryTimer();
      retryAttempts = 0;
      void loadStore();
    };

    const onlineTarget =
      typeof window !== 'undefined' && typeof window.addEventListener === 'function'
        ? window
        : null;
    onlineTarget?.addEventListener('online', onOnline);

    const loadStore = async () => {
      try {
        const store = await runtime.acquireSessionStore(sessionId);
        acquiredStore = true;
        clearRetryTimer();
        if (cancelled) {
          runtime.releaseSessionStoreRef(sessionId);
          acquiredStore = false;
          return;
        }
        if (import.meta.env.DEV) {
          debugStore = store;
          window.currentSessionDoc = store.doc;
          window.currentMirror = () => store.getState();
        }
        setLoadError(false);
        setLoadedStore(store);
        const initialState = store.getState();
        const initialSyncState = store.getSyncState();
        setState(initialState);
        setSyncState(initialSyncState);
        setReady(true);
        unsubscribeSyncState = store.subscribeSyncState((nextState) => {
          if (!cancelled) {
            setSyncState((prev) => (prev === nextState ? prev : nextState));
          }
        });
        unsubscribe = subscribeLatestOnAnimationFrame<SessionDocState>({
          subscribe: (listener) => store.subscribe(listener),
          initialValue: initialState,
          // Control-plane updates are small and rare; publish them right away.
          shouldDefer: () => false,
          onValue: (nextState) => {
            if (cancelled) return;
            setState((prev) => (prev === nextState ? prev : nextState));
            if (import.meta.env.DEV) {
              debugSessionState = nextState;
              window.sessionState = nextState;
            }
          },
        });
      } catch (error) {
        if (cancelled) return;
        if (isTransientSessionLoadError(error)) {
          scheduleRetry();
          return;
        }
        setLoadError(true);
        console.error('Failed to load session doc', { sessionId, error });
      }
    };

    void loadStore();

    return () => {
      cancelled = true;
      clearRetryTimer();
      onlineTarget?.removeEventListener('online', onOnline);
      if (unsubscribe) {
        unsubscribe();
      }
      if (unsubscribeSyncState) {
        unsubscribeSyncState();
      }
      if (import.meta.env.DEV) {
        // Identity-checked clears: a newer session's effect may already have
        // repointed these globals; never clobber that, but never leave a stale
        // doc pinned either.
        if (debugStore && window.currentSessionDoc === debugStore.doc) {
          window.currentSessionDoc = undefined;
          window.currentMirror = undefined;
        }
        if (debugSessionState && window.sessionState === debugSessionState) {
          window.sessionState = undefined;
        }
      }
      setLoadedStore(null);
      if (acquiredStore) {
        runtime.releaseSessionStoreRef(sessionId);
      }
    };
  }, [enabled, fallbackDoc, runtime, sessionId]);

  useEffect(() => {
    if (!enabled || !syncEnabled || !loadedStore) {
      return undefined;
    }
    return loadedStore.acquireSync();
  }, [enabled, loadedStore, syncEnabled]);

  const history = loadedStore?.history ?? null;
  const historyStore = enabled && loadedStore?.sessionId === sessionId ? loadedStore : null;
  const historySync = useSyncExternalStore(
    historyStore?.subscribeHistorySync ?? ignoreHistorySync,
    historyStore?.getHistorySync ?? emptyHistorySync,
    emptyHistorySync
  );

  const withStore = useCallback(
    async <T>(fn: (store: SessionDocStore) => Promise<T> | T): Promise<T> => {
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      // Always go through the ref-counted runtime helper. Do not shortcut via a
      // locally cached store: in-flight async callbacks can outlive unmount, at
      // which point the effect's ref is already released and the store may be
      // disposed + unloaded under us.
      return runtime.withSessionStore(sessionId, fn);
    },
    [runtime, sessionId]
  );

  const addHistory = useCallback(
    async (
      item: Omit<SessionHistoryInput, 'id'> & { id?: string },
      writeOptions?: {
        delivery?: HistorySendDelivery;
        attachments?: SessionAttachmentDraft[];
        onAccepted?: () => void;
      }
    ) => {
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      const delivery: HistorySendDelivery = writeOptions?.delivery ?? { kind: 'history' };
      const entry = { ...item, id: item.id ?? uuidv4() } as SessionHistory;
      if (entry.role === 'user') {
        const accepted = await acceptSessionUserTurn(
          runtime,
          sessionId,
          entry,
          delivery,
          undefined,
          undefined,
          writeOptions?.attachments,
          writeOptions?.onAccepted
        );
        const sessionMeta = store.get(sessionMetaCacheAtom)[getSessionRoomId(sessionId)];
        captureSessionChatEvent(postHog, {
          meta: sessionMeta,
          workspaceId: runtime.workspaceId,
          sessionId,
          isFirstMessage: false,
          items: entry.items,
          fallbackUserId: entry.userId,
        });
        return { entry, accepted };
      }
      if (delivery.kind === 'dispatch') {
        const inputConfig = normalizeSessionTurnInputConfig(entry.inputConfig);
        const userId = entry.userId?.trim();
        const timestamp = entry.timestamp?.trim();
        if (!userId || !timestamp || !inputConfig) {
          throw new Error(`Cannot dispatch invalid user history entry (sessionId=${sessionId})`);
        }
        await runtime.writer.appendSessionTurn(sessionId, entry, {
          userTurnId: entry.id,
          userId,
          timestamp,
          inputConfig: inputConfig as unknown as Record<string, unknown>,
        });
      } else {
        await runtime.writer.appendSessionHistory(sessionId, entry);
      }
      return { entry };
    },
    [postHog, runtime, sessionId, store]
  );

  const pushMessageQueue = useCallback(
    async (item: PushMessageQueueInput, writeOptions?: { onAccepted?: () => void }) => {
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      const userTurnId = item.userTurnId ?? uuidv4();
      const entry: Omit<MessageQueueItemInput, '$cid' | 'timestamp' | 'isEditing'> & {
        isEditing: boolean;
        timestamp: string;
      } = {
        ...item,
        isEditing: item.isEditing ?? false,
        editingStartedAt: item.editingStartedAt,
        userTurnId,
        operationId: item.operationId ?? `queue:${userTurnId}`,
        timestamp: item.timestamp ?? new Date(getServerNow()).toISOString(),
        e2eeIntent: item.e2eeIntent,
      };

      const inputConfig = normalizeSessionTurnInputConfig(entry.acpSessionConfig);
      const { attachments, ...wireEntry } = {
        ...entry,
        userTurnId,
        attachments: item.attachments,
      };
      const pendingTurn = buildDraftUserHistoryEntry(
        {
          userId: entry.userId,
          userName: entry.userName,
          inputBlocks: normalizeSessionInputBlocks(
            inputConfig?.inputBlocks,
            entry.acpSessionConfig?.prompt ?? (attachments?.length ? '' : entry.task)
          ),
          timestamp: entry.timestamp,
          inputConfig,
        },
        attachments
      );
      if (!pendingTurn) throw new Error('Queued message has no effective input');
      await acceptSessionUserTurn(
        runtime,
        sessionId,
        { ...pendingTurn, id: userTurnId } as SessionHistory,
        { kind: 'queue' },
        undefined,
        { ...wireEntry, userTurnId },
        attachments,
        writeOptions?.onAccepted
      );
      const sessionMeta = store.get(sessionMetaCacheAtom)[getSessionRoomId(sessionId)];
      captureSessionChatEvent(postHog, {
        meta: sessionMeta,
        workspaceId: runtime.workspaceId,
        sessionId,
        isFirstMessage: false,
        items: pendingTurn.items,
        fallbackUserId: entry.userId,
      });
    },
    [postHog, runtime, sessionId, store]
  );

  const isRoostSession = useCallback(async (): Promise<boolean> => {
    const cached = store.get(sessionMetaCacheAtom)[getSessionRoomId(sessionId)];
    if (cached) return cached.historyBackend === 'roost';
    if (!runtime?.repo?.getDocMeta) return false;
    const doc = await runtime.repo.getDocMeta(getSessionRoomId(sessionId));
    return (doc?.meta as SessionMeta | undefined)?.historyBackend === 'roost';
  }, [runtime, sessionId, store]);

  const saveMessageQueueEdit = useCallback<UseSessionDocResult['saveMessageQueueEdit']>(
    async (cid, patch, saveOptions) => {
      if (!runtime) throw new Error('Runtime not ready');
      const mq = await withStore((store) => projectedQueue(store.getState()));
      const current = mq.find((item) => item.$cid === cid);
      if (!current?.userTurnId) throw new Error('Queued message is no longer available');
      const userTurnId = current.userTurnId;
      const attachments = saveOptions?.attachments;
      const inputConfig = normalizeSessionTurnInputConfig(patch.acpSessionConfig);
      const canonicalInput = (await isRoostSession())
        ? (getCanonicalWorkspaceTransportProvider()?.createInputTransport?.(runtime.workspaceId) ??
          null)
        : null;
      const canonicalLease = saveOptions?.canonicalLease;

      if (!isSessionQueueRevision(cid) && canonicalLease && canonicalInput?.editQueuedItem) {
        const baseBlocks = normalizeSessionInputBlocks(
          inputConfig?.inputBlocks,
          patch.acpSessionConfig?.prompt ?? (attachments?.length ? '' : patch.task)
        );
        const readyAttachmentBlocks = (attachments ?? []).flatMap((item) =>
          item.ready ? [item.ready] : []
        );
        const inputBlocks = [...baseBlocks, ...readyAttachmentBlocks];
        const canUseCanonicalCloudSave =
          !canonicalInput.cloudDirectOnly ||
          canSaveQueuedEditCanonicallyOnCloud({
            inputConfig: inputConfig as Record<string, unknown> | undefined,
            inputBlocks,
            attachments,
          });
        if (!canUseCanonicalCloudSave) {
          await canonicalInput
            .editQueuedItem({
              sessionId,
              queueItemId: cid,
              inputId: userTurnId,
              action: 'cancel',
              editToken: canonicalLease.editToken,
            })
            .catch(() => undefined);
        } else {
          const text =
            typeof patch.acpSessionConfig?.prompt === 'string' &&
            patch.acpSessionConfig.prompt.length > 0
              ? patch.acpSessionConfig.prompt
              : inputBlocks
                  .flatMap((block) => (block.type === 'text' ? [block.text] : []))
                  .join('\n\n');
          const encoder = new TextEncoder();
          const quotes: CanonicalWorkspaceQuote[] = [];
          const seenQuoteIds = new Set<string>();
          let quoteBytesLeft = 8_192;
          for (const block of inputBlocks) {
            if (block.type !== 'text' || !Array.isArray(block.spans)) continue;
            for (const span of block.spans) {
              if (quotes.length >= 8) break;
              if (span.kind !== 'message_quote' || !span.target) continue;
              const quoteId = span.target.trim();
              if (
                !quoteId ||
                quoteId !== span.target ||
                encoder.encode(quoteId).byteLength > 256 ||
                seenQuoteIds.has(quoteId)
              ) {
                continue;
              }
              const quoteText = block.text.slice(span.start, span.end);
              const byteLen = encoder.encode(quoteText).byteLength;
              if (!quoteText.trim() || byteLen > quoteBytesLeft) continue;
              seenQuoteIds.add(quoteId);
              quoteBytesLeft -= byteLen;
              quotes.push({ id: quoteId, text: quoteText });
            }
          }
          const unprepared = (attachments ?? []).filter((item) => !item.ready);
          const runConfig = extractCanonicalTurnRunConfig(inputConfig);
          if (unprepared.length > 0) {
            const uploads: CanonicalWorkspaceAttachmentUpload[] = [];
            for (const attachment of unprepared) {
              if (!attachment.source) {
                throw new Error(
                  i18next.t('sessions.sendError', { defaultValue: 'Failed to stage attachment' }) ||
                    'Failed to stage attachment'
                );
              }
              const bytes = new Uint8Array(await attachment.source.arrayBuffer());
              const baseName = attachment.name.split(/[/\\]/).pop()?.trim() ?? '';
              uploads.push({
                kind: attachment.kind,
                fileName: baseName.length > 0 ? baseName : 'attachment',
                mimeType: attachment.mimeType?.trim() || 'application/octet-stream',
                sizeBytes: bytes.byteLength,
                bytes,
              });
            }
            await canonicalInput.stageAttachments({
              sessionId,
              inputId: userTurnId,
              text,
              mode: 'queue',
              ...(quotes.length > 0 ? { quotes } : {}),
              ...(runConfig !== undefined ? { runConfig } : {}),
              attachments: uploads,
            });
          }
          if (inputBlocks.length === 0 && unprepared.length === 0 && text.trim().length === 0) {
            throw new Error('Queued message has no effective input');
          }
          await canonicalInput.editQueuedItem({
            sessionId,
            queueItemId: cid,
            inputId: userTurnId,
            action: 'save',
            editToken: canonicalLease.editToken,
            expectedVersion: canonicalLease.version,
            operationId: canonicalLease.operationId ?? `queue-edit:${uuidv4()}`,
            text,
            ...(quotes.length > 0 ? { quotes } : {}),
            inputBlocks: inputBlocks as unknown as Record<string, unknown>[],
            ...(runConfig !== undefined ? { runConfig } : {}),
          });
          saveOptions?.onAccepted?.();
          return;
        }
      }

      const pendingTurn = buildDraftUserHistoryEntry(
        {
          userId: patch.userId,
          userName: patch.userName,
          inputBlocks: normalizeSessionInputBlocks(
            inputConfig?.inputBlocks,
            patch.acpSessionConfig?.prompt ?? (attachments?.length ? '' : patch.task)
          ),
          timestamp: current.timestamp,
          inputConfig,
        },
        attachments
      );
      if (!pendingTurn) throw new Error('Queued message has no effective input');
      await acceptSessionUserTurn(
        runtime,
        sessionId,
        { ...pendingTurn, id: userTurnId } as SessionHistory,
        { kind: 'queue' },
        undefined,
        { ...patch, userTurnId },
        attachments,
        saveOptions?.onAccepted,
        {
          cid,
          paused: current.paused,
          replaces: runtime.pendingSends
            ?.getSnapshot()
            .find((send) => send.sessionId === sessionId && matchesSavedEdit(send, current))?.id,
        }
      );
    },
    [isRoostSession, runtime, sessionId, withStore]
  );

  const removeMessageQueueItem = useCallback(
    async (target: string | MessageQueueItem) => {
      const cid = typeof target === 'string' ? target : target.$cid;
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      if (isSessionQueueRevision(cid)) return removeOwnerRow(runtime, sessionId, cid);
      if (
        typeof target === 'string' &&
        runtime.contentMode !== 'e2ee' &&
        (await isRoostSession())
      ) {
        const canonicalInput =
          getCanonicalWorkspaceTransportProvider()?.createInputTransport?.(runtime.workspaceId) ??
          null;
        if (canonicalInput?.withdrawQueuedItem) {
          const mq = await withStore((store) => (store.getState().mq ?? []) as MessageQueueItem[]);
          const current = mq.find((item) => item.$cid === cid);
          if (current?.userTurnId) {
            try {
              const result = await canonicalInput.withdrawQueuedItem({
                sessionId,
                queueItemId: cid,
                inputId: current.userTurnId,
              });
              if (result.outcome === 'withdrawn' || result.outcome === 'missing') {
                return;
              }
              if (result.outcome === 'started') {
                throw new Error(
                  i18next.t('sessions.queueWithdrawStarted', {
                    defaultValue: 'Queued message has already started',
                  }) || 'Queued message has already started'
                );
              }
              throw new Error(
                i18next.t('sessions.queueWithdrawUnconfirmed', {
                  defaultValue: 'Could not confirm queued message removal',
                }) || 'Could not confirm queued message removal'
              );
            } catch (error) {
              if (!isCanonicalUnsupportedError(error)) {
                throw error;
              }
            }
          }
        }
      }
      await runtime.writer.removeSessionMessage(sessionId, target);
    },
    [isRoostSession, runtime, sessionId, withStore]
  );

  const updateMessageQueueItem = useCallback(
    async (cid: string, updater: (item: MessageQueueItem) => MessageQueueItem) => {
      // Updaters may return the same reference to signal a no-op; in that case we
      // skip the CRDT write AND the messageQueueUpdatedAt bump so the dispatch
      // watcher isn't woken for a write that didn't change anything. The updater
      // is a function that can't cross the intent wire, so we apply it against the
      // current snapshot renderer-side and send only the fields it changed.
      const mq = await withStore((store) => projectedQueue(store.getState()));
      const idx = mq.findIndex((item) => item.$cid === cid);
      if (idx < 0) {
        return;
      }
      const row = mq[idx] as MessageQueueItem;
      // A successful lock can precede its mirror. Cancellation still
      // releases our lease instead of waiting for it to expire.
      const current =
        isSessionQueueRevision(cid) && runtime && hasOwnerLease(runtime, cid) && !row.isEditing
          ? { ...row, isEditing: true }
          : row;
      const next = updater(current);
      if (next === current) return;
      if (isSessionQueueRevision(cid)) {
        if (!runtime) throw new Error('Runtime not ready');
        return setOwnerEditing(runtime, sessionId, cid, !!next.isEditing);
      }
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      await replaceQueueItem(runtime, sessionId, cid, current, next);
    },
    [withStore, runtime, sessionId]
  );

  const reorderMessageQueueItem = useCallback(
    async (activeCid: string, overCid: string) => {
      if (activeCid === overCid) {
        return;
      }
      // Bind a drag to the order actually presented, even if a concurrent
      // edit or move lands before the async host command starts.
      const mq =
        state.inputQueue?.length ||
        isSessionQueueRevision(activeCid) ||
        isSessionQueueRevision(overCid)
          ? projectedQueue(state)
          : await withStore((store) => projectedQueue(store.getState()));
      const fromIndex = mq.findIndex((item) => item.$cid === activeCid);
      const toIndex = mq.findIndex((item) => item.$cid === overCid);
      if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) {
        return;
      }
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      // Full-order is idempotent and robust across the intent wire; compute the
      // resulting `$cid` order renderer-side.
      const nextOrder = arrayMove(mq, fromIndex, toIndex);
      const orderedItemIds = nextOrder.map((item) => item.$cid);
      if (orderedItemIds.some(isSessionQueueRevision)) {
        return orderOwnerRows(
          runtime,
          sessionId,
          mq.map((item) => item.$cid),
          orderedItemIds
        );
      }
      const canonicalInput =
        runtime.contentMode !== 'e2ee' && (await isRoostSession())
          ? (getCanonicalWorkspaceTransportProvider()?.createInputTransport?.(
              runtime.workspaceId
            ) ?? null)
          : null;
      const activeItem = mq[fromIndex] as MessageQueueItem;
      if (canonicalInput?.moveQueuedItem && activeItem.userTurnId) {
        const nextIndex = nextOrder.findIndex((item) => item.$cid === activeCid);
        const beforeQueueItemId =
          nextIndex >= 0 && nextIndex + 1 < nextOrder.length
            ? nextOrder[nextIndex + 1]!.$cid
            : null;
        try {
          await canonicalInput.moveQueuedItem({
            sessionId,
            queueItemId: activeCid,
            inputId: activeItem.userTurnId,
            ...(beforeQueueItemId !== null ? { beforeQueueItemId } : {}),
          });
          return;
        } catch (error) {
          if (!isCanonicalUnsupportedError(error)) {
            throw error;
          }
        }
      }
      await runtime.writer.reorderSessionMessages(sessionId, orderedItemIds);
    },
    [isRoostSession, withStore, runtime, sessionId, state]
  );

  const updateHistoryEntry = useCallback(
    async (historyId: string, updater: (entry: SessionHistoryInput) => SessionHistoryInput) => {
      // The updater is a function that can't cross the intent wire; resolve it to
      // the concrete replacement entry against the current turn and send that
      // through the writer seam. Preserve the "not found → no-op" short-circuit.
      const read = await withStore((store) => store.sessionData.history.readTurn(historyId));
      const current = read.state === 'ready' ? read.turn : undefined;
      if (!current) {
        return;
      }
      const nextEntry = updater(current as unknown as SessionHistoryInput);
      if (!runtime) {
        throw new Error('Runtime not ready');
      }
      await runtime.writer.updateSessionHistory(sessionId, historyId, nextEntry);
    },
    [withStore, runtime, sessionId]
  );

  const waitUntilSynced = useCallback(async () => {
    await withStore((store) => store.waitUntilSynced());
  }, [withStore]);

  const controls = useMemo(() => projectSessionControls(state), [state]);
  return {
    doc: controls,
    loadError,
    history,
    historySync,
    addHistory,
    pushMessageQueue,
    saveMessageQueueEdit,
    removeMessageQueueItem,
    updateMessageQueueItem,
    reorderMessageQueueItem,
    updateHistoryEntry,
    waitUntilSynced,
    ready,
    synced: browserOnline && syncState === 'synced',
    syncState,
  };
}

type SessionDocSyncStateFields = {
  ready: boolean;
  syncState: RoomSyncState;
  hasLocalHistory: boolean;
  forkBlockedByAgentSwitch: boolean;
};

type SessionDocSyncStateSnapshot = SessionDocSyncStateFields & {
  sessionId: SessionId;
  runtime: WorkspaceRuntime | null;
  enabled: boolean;
};

function readSessionDocSyncStateFields(
  store: SessionDocStore | null | undefined
): SessionDocSyncStateFields {
  if (!store) {
    return {
      ready: false,
      syncState: 'idle',
      hasLocalHistory: false,
      forkBlockedByAgentSwitch: false,
    };
  }
  return {
    ready: true,
    syncState: store.getSyncState(),
    hasLocalHistory: store.history.turnCount > 0,
    forkBlockedByAgentSwitch: isLatestAssistantForkBlockedByAgentSwitch(store.history),
  };
}

function sameSessionDocSyncStateSnapshot(
  prev: SessionDocSyncStateSnapshot,
  next: SessionDocSyncStateSnapshot
): boolean {
  return (
    prev.sessionId === next.sessionId &&
    prev.runtime === next.runtime &&
    prev.enabled === next.enabled &&
    prev.ready === next.ready &&
    prev.syncState === next.syncState &&
    prev.hasLocalHistory === next.hasLocalHistory &&
    prev.forkBlockedByAgentSwitch === next.forkBlockedByAgentSwitch
  );
}

export function useSessionDocSyncState(
  sessionId: SessionId,
  options: UseSessionDocOptions = {}
): UseSessionDocSyncStateResult {
  const enabled = options.enabled ?? true;
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const browserOnline = useAtomValue(browserOnlineAtom);
  // Peek any already-open store synchronously so switching between cached
  // sessions or tabs does not flash a 1-frame reset of sync/fork state.
  const peekedStore = enabled ? (runtime?.peekSessionStore?.(sessionId) ?? null) : null;
  const [snapshot, setSnapshot] = useState<SessionDocSyncStateSnapshot>(() => ({
    sessionId,
    runtime,
    enabled,
    ...readSessionDocSyncStateFields(peekedStore),
  }));

  useEffect(() => {
    let cancelled = false;
    let acquiredStore = false;
    let releaseSync: (() => void) | null = null;
    let unsubscribeStore: (() => void) | null = null;
    let unsubscribeSyncState: (() => void) | null = null;

    const openStore = enabled ? (runtime?.peekSessionStore?.(sessionId) ?? null) : null;
    const initialSnapshot: SessionDocSyncStateSnapshot = {
      sessionId,
      runtime,
      enabled,
      ...readSessionDocSyncStateFields(openStore),
    };
    setSnapshot((prev) =>
      sameSessionDocSyncStateSnapshot(prev, initialSnapshot) ? prev : initialSnapshot
    );

    if (!enabled || !runtime) {
      return () => {};
    }

    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempts = 0;

    const clearRetryTimer = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const scheduleRetry = () => {
      if (cancelled || retryTimer !== null) return;
      const delay = nextSessionLoadRetryDelayMs(retryAttempts);
      retryAttempts += 1;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!cancelled) void loadSyncState();
      }, delay);
    };

    const onOnline = () => {
      if (cancelled || acquiredStore || retryTimer === null) return;
      clearRetryTimer();
      retryAttempts = 0;
      void loadSyncState();
    };

    const onlineTarget =
      typeof window !== 'undefined' && typeof window.addEventListener === 'function'
        ? window
        : null;
    onlineTarget?.addEventListener('online', onOnline);

    const loadSyncState = async () => {
      try {
        const store = await runtime.acquireSessionStore(sessionId);
        acquiredStore = true;
        clearRetryTimer();
        if (cancelled) {
          runtime.releaseSessionStoreRef(sessionId);
          acquiredStore = false;
          return;
        }

        const commitFromStore = () => {
          const next: SessionDocSyncStateSnapshot = {
            sessionId,
            runtime,
            enabled,
            ...readSessionDocSyncStateFields(store),
          };
          setSnapshot((prev) => (sameSessionDocSyncStateSnapshot(prev, next) ? prev : next));
        };
        commitFromStore();
        releaseSync = store.acquireSync();
        unsubscribeStore = subscribeOnFrame(
          (listener) => store.history.subscribe(listener),
          () => {
            if (!cancelled) {
              commitFromStore();
            }
          }
        );
        unsubscribeSyncState = store.subscribeSyncState((nextState) => {
          if (!cancelled) {
            setSnapshot((prev) =>
              prev.sessionId === sessionId &&
              prev.runtime === runtime &&
              prev.enabled === enabled &&
              prev.syncState === nextState
                ? prev
                : { ...prev, sessionId, runtime, enabled, syncState: nextState }
            );
          }
        });
      } catch (error) {
        if (cancelled) return;
        if (isTransientSessionLoadError(error)) {
          scheduleRetry();
          return;
        }
        console.error('Failed to load session doc sync state', { sessionId, error });
      }
    };

    void loadSyncState();

    return () => {
      cancelled = true;
      clearRetryTimer();
      onlineTarget?.removeEventListener('online', onOnline);
      if (unsubscribeSyncState) {
        unsubscribeSyncState();
      }
      if (unsubscribeStore) {
        unsubscribeStore();
      }
      if (releaseSync) {
        releaseSync();
      }
      if (acquiredStore) {
        runtime.releaseSessionStoreRef(sessionId);
      }
    };
  }, [enabled, runtime, sessionId]);

  const effective =
    snapshot.sessionId === sessionId && snapshot.runtime === runtime && snapshot.enabled === enabled
      ? snapshot
      : readSessionDocSyncStateFields(peekedStore);

  return {
    ready: effective.ready,
    syncState: effective.syncState,
    synced: browserOnline && effective.syncState === 'synced',
    hasLocalHistory: effective.hasLocalHistory,
    forkBlockedByAgentSwitch: effective.forkBlockedByAgentSwitch,
  };
}
