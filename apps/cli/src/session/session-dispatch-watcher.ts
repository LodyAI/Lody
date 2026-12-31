import { isMissingHistoryUserTurn } from '@lody/shared';
import { createDaemonLossTasks } from '@/lib/e2ee/client-loss-observer';
import { turnNotificationAudience } from '@/lib/notifications/turn-notification-audience';
import { MemoryBindingSchema } from '@lody/shared';
import type { RepoTransportRoomStatus, RepoWatchHandle } from 'loro-repo';
import { Effect, Fiber } from 'effect';
import {
  buildMissingEmail,
  buildPendingUserHistoryEntry,
  buildSessionTurnInputConfig,
  getServerNow,
  normalizeSessionTurnInputConfig,
  getSessionRoomId,
  isAgentIdentityDifferent,
  isBotWatchdogTurn,
  isSessionCancelRequestMarker,
  type ChatFailedReason,
  isLoroRepoDocDeleted,
  isSessionDocRoomId,
  type AcpConfigOptionValue,
  type AgentConfigId,
  type MachineId,
  SESSION_DOC_PREFIX,
  SessionCreateRequestValidated,
  type ProjectRef,
  type SessionChatRequestValidated,
  type SessionHistoryInput,
  type SessionId,
  type SessionLaunchConfig,
  type SessionMeta,
  SessionStatusFactory,
  type SessionTurnInputConfig,
  type WorkspaceId,
  normalizeMcpServerIdSelection,
  getPendingUserTurnActivationId,
  hasPendingUserTurnActivation,
  readMessageAuthor,
} from '@lody/shared';
import type { Logger } from '@/utils/logger';
import type { TonboHoldHandle } from '@/lib/tonbo-hold';
import { formatErrorMessage } from '@/utils/format-error';
import { startTraceSpan, traceAsync } from '@/utils/trace-span';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { subscribeSessionChanges } from '@/lib/loro/doc';
import {
  SessionExecutionService,
  setTurnIdle,
  settleSessionInput,
  type SessionDispatchSource,
} from './session-execution-service';
import { dispatchAuthority, terminalDispatchPatch } from './turn-settlement';
import {
  extractPromptPreviewFromInputBlocks,
  normalizeSessionInputBlocks,
} from './session-execution-helpers';
import type { SessionUserResolver, SessionUserProfile } from './session-user-resolver';
import {
  findNextDispatchableUserTurn,
  findLastHistoryEntry,
  isActivationAwaitingHistory,
  isTerminalInputStatus,
  resolveDispatchTurnInput,
  resolveDispatchAcpSessionId,
  resolveResumableAcpSessionId,
  resolveSessionCancelAction,
  isImportFencedQueueItem,
  resolveSessionDispatchAction,
  shouldWatchSession,
  type SessionDispatchSnapshot,
} from './session-dispatch-logic';
import {
  verifyMachineAccessWithRetry,
  type MachineAccessDenyReason,
  type MachineAccessVerification,
} from './session-access-retry';
import { resolveSessionLaunchConfig } from './session-launch-config-resolver';
import type { SessionAccessPolicyService } from './session-access-policy';
import { mapWithConcurrency } from '@/lib/bounded-concurrency';
import { listAliveRoomIds } from '@/lib/loro/repo-existence';
import {
  createSessionBackend,
  pauseQueuedDrafts,
  queuedInputId,
  type SessionBackend,
} from './session-backend';
import { sameDispatchEntry, type SessionDispatchEntry } from './session-dispatch-history';

const SESSION_RECONCILE_CONCURRENCY = 4;

type SessionUserResolverLike = Pick<SessionUserResolver, 'resolve' | 'clear'>;

type SessionDispatchWatcherDeps = {
  reconcileLocalImages?: (
    sessionId: SessionId,
    doc: SessionDocumentHandle,
    turnId: string | undefined
  ) => Promise<void>;
  /** Encrypted turn execution is admitted only by its verified-device gate. */
  encryptedWorkspace?: boolean;
  /** Encrypted only: who this turn runs as. A row's `userId` stays display data. */
  resolveEncryptedRequester?: (intent: {
    workspaceId: string;
    sessionId: string;
    userTurnId: string;
    inputConfig?: unknown;
  }) => Promise<{ state: 'pending' | 'denied' } | { userId?: string }>;
  /** Encrypted only: new execution evidence arrived, for one session document
   * (its room ID) or, without one, for every waiting turn (ledger or key update). */
  subscribeExecutionEvidence?: (listener: (roomId?: string) => void) => () => void;
  /** Encrypted only: a message cancelled before it started must never start later. */
  retireEncryptedInput?: (intent: { sessionId: string; userTurnId: string }) => Promise<void>;
  logger: Logger;
  machineId: MachineId;
  workspaceId: WorkspaceId;
  currentUserId?: string;
  workspaceDocument: LoroDocumentManager;
  executionService: SessionExecutionService;
  // Required: resolving the requesting user's real name/email is what keeps a
  // dispatched turn's commits attributed to the user who started the session
  // instead of the daemon host's git config.
  userResolver: SessionUserResolverLike;
  accessPolicy?: SessionAccessPolicyService;
  // Three-way result (allowed / definitive deny / indeterminate). The
  // indeterminate case is what keeps a transient outage from dropping the turn —
  // see {@link verifyMachineAccessWithRetry}.
  canUseMachine: (args: {
    sessionId: SessionId;
    requesterUserId: string;
    // Provided when the session targets a local project, so the backend can
    // additionally enforce per-project sharing for non-owner requesters.
    localProjectId?: string;
    // Set by the background owner re-verification (P5/D11): implementations
    // must skip any local owner fast-path and consult the real backend, so an
    // online revocation is actually observed (and the optimistic-allow snapshot
    // refreshed/cleared) instead of being masked by the structural owner allow.
    forceBackendVerification?: boolean;
  }) => Promise<MachineAccessVerification>;
  // P5/D11 optimistic-allow snapshot bookkeeping, driven by the background
  // owner re-verification only: 'allowed' (confirmed online) refreshes the
  // cached owner allow — the sole writer of `verifiedAt` — and 'denied'
  // (definitive online deny) clears it, so the next dispatch falls back to the
  // remote three-state check. Indeterminate verdicts never reach this.
  recordOwnerAccessSnapshot?: (verdict: 'allowed' | 'denied') => Promise<void>;
  // Member counterpart: every backend verdict for a requester who is not the
  // machine owner refreshes ('allowed') or clears ('denied') that requester's
  // TTL-bounded cached allow. Indeterminate verdicts never reach this.
  recordMemberAccessSnapshot?: (input: {
    requesterUserId: string;
    localProjectId?: string;
    verdict: 'allowed' | 'denied';
  }) => Promise<void>;
  // Optional so existing callers/tests can omit it. When provided, a definitive
  // access denial surfaces a visible chat_failed notice instead of silently
  // marking the turn failed (which the web UI renders as "Delivered").
  recordChatFailure?: (
    sessionDoc: SessionDocumentHandle,
    reason: ChatFailedReason,
    message?: string
  ) => Promise<void>;
  // Startup bootstrap runs after the workspace is already considered started.
  // This hook lets callers keep post-bootstrap cleanup/recovery out of the
  // workspace startup await chain.
  onStartupBootstrapComplete?: () => void;
  // Optional machine-level escalation. Invoked once when access verification
  // keeps failing with an auth-looking error (likely an invalid/revoked token),
  // so a sustained problem is surfaced rather than silently retried forever.
  onFatalAuthFailure?: (error: Error) => void;
  /** Returns true while this daemon owns a live in-flight permission/question prompt for the session. */
  hasPendingPermissionRequest?: (sessionId: SessionId) => boolean;
  tonboHold?: TonboHoldHandle;
};

/** A running per-turn admission retry: access or missing execution evidence. */
type AccessRetryHandle = {
  turnId: string;
  fiber: Fiber.Fiber<void, never>;
  /** A turn waiting for execution evidence, which new evidence wakes at once. */
  evidence?: true;
  /** The session document's version when the wait began; any later change ends it. */
  version?: string;
};
const retiredInputKey = (sessionId: SessionId, userTurnId: string) =>
  JSON.stringify([sessionId, userTurnId]);

/** Comparable document version; undefined when the handle exposes none. */
const sessionDocVersion = (sessionDoc: SessionDocumentHandle): string | undefined => {
  const doc = (
    sessionDoc as { handle?: { doc?: { version(): { toJSON(): Map<unknown, unknown> } } } }
  ).handle?.doc;
  return doc ? JSON.stringify([...doc.version().toJSON()].sort()) : undefined;
};
/** Fallback recheck for a waiting encrypted turn: doubles from 1 s, capped at 5 min
 * (owner decision 2026-11-10). Evidence events are the primary trigger. */
const EVIDENCE_RETRY_FIRST_MS = 1_000;
const EVIDENCE_RETRY_MAX_MS = 5 * 60_000;
const AUTOMATION_ADMISSION_RETRY_MAX_MS = 30_000;

type WatchedSession = {
  unsubscribe: () => void;
};

type SessionReconcileOptions = {
  /** Keep startup's global concurrency bound around the initial room work. */
  awaitInitialChecks?: boolean;
  /** Reject work queued by an earlier start/stop lifecycle. */
  lifecycleGeneration?: number;
};

type ControlKind = 'cancel' | 'settlement';
type ControlCheck = {
  attempt: number;
  fiber?: Fiber.Fiber<void, never>;
  work?: Promise<boolean>;
  queued?: boolean;
};
type SessionCheckOptions = {
  /** Resolve after room/history probing, before a potentially long agent turn. */
  resolveAfterInitialProbe?: boolean;
  /** A metadata event may already own this session; bootstrap need not duplicate it. */
  reuseExistingCheck?: boolean;
  lifecycleGeneration?: number;
};

type InitialProbeObserver = {
  complete: () => void;
  fail: (error: unknown) => void;
};

type InitialProbeRecord = {
  promise: Promise<void>;
  observer: InitialProbeObserver;
  /** The whole-check chain promise this probe belongs to (resolves after any agent turn). */
  chain: Promise<void>;
  lifecycleGeneration: number | undefined;
  started: boolean;
  settled: boolean;
};

type SessionReconcileLane = 'metadata' | 'bootstrap';

type SessionReconcileWaiter = {
  lane: SessionReconcileLane;
  resolve: () => void;
};

type LifecycleCancelSubscriber = {
  generation: number;
  cancel: () => void;
};

/** A user turn pushed over Machine RPC ahead of history CRDT sync. */
export type SessionRpcTurnOffer = {
  inputOrigin?: 'human' | 'agent';
  sessionId: SessionId;
  userTurnId: string;
  userId: string;
  timestamp: string;
  inputConfig: SessionTurnInputConfig;
};

export type SessionRpcTurnOfferDisposition =
  | 'accepted'
  | 'duplicate'
  | 'already-terminal'
  | 'not-owned'
  | 'error';

type StashedRpcTurn = {
  entry: SessionHistoryInput;
  expiresAtMs: number;
};

type SessionReconcilePhase =
  | 'read-doc-meta'
  | 'evaluate-ownership'
  | 'evaluate-active-watch'
  | 'open-session-doc'
  | 'subscribe-session-doc'
  | 'enqueue-session-checks';

type SessionDocumentHandle = Awaited<ReturnType<LoroDocumentManager['getOrCreateSessionDoc']>>;

const isConfigOptionValueRecord = (
  value: unknown
): value is Record<string, AcpConfigOptionValue> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  return Object.values(value as Record<string, unknown>).every(
    (item) => typeof item === 'string' || typeof item === 'boolean'
  );
};

/**
 * ## Session Dispatch Watcher — Behavioral Design
 *
 * This class watches CRDT session documents and dispatches user messages to the
 * execution service. It is the bridge between "a user typed something on the web"
 * and "the CLI agent starts working."
 *
 * ### Event Sources (inputs)
 *
 * Three event sources trigger dispatch checks:
 *
 * 1. **Metadata watch** (`repo.watch('doc-metadata')`) — fires when any session's
 *    CRDT metadata changes (e.g. new session created, status updated, cancel requested).
 *    This is the primary trigger for new sessions and cancel requests.
 *
 * 2. **Session subscription** (`sessionDoc.subscribeAll()`) — fires when a session
 *    doc's content changes (e.g. new user message synced from the web client).
 *    This handles follow-up messages on already-watched sessions.
 *
 * 3. **RPC turn push** (`offerRpcTurn`, wired from the `session/dispatch-turn`
 *    Machine RPC) — the web client pushes the full turn payload ahead of history
 *    CRDT sync. The payload is stashed as a third turn source (history → queue →
 *    stash) and a dispatch check is enqueued; the RPC response is a delivery ACK
 *    only. The session doc stays the durable source of truth — an RPC loss just
 *    falls back to sources 1/2. Turns executed from the stash before their
 *    history entry syncs are reconciled by `maybeRepairAlreadyHandledTurn` so the
 *    late-arriving `pending` entry is repaired instead of dispatched twice.
 *
 * ### Dispatch Decision Tree
 *
 * When a check is triggered for a session, `maybeHandleSession` evaluates this
 * decision tree (all inputs are read fresh each time):
 *
 * ```
 * 1. Guard: not owned by this machine, or archived?
 *    └─ yes → noop (not our responsibility)
 *
 * 2. Guard: active turn is still creating/restoring its ACP session?
 *    └─ yes → noop (wait for it to finish)
 *
 * 3. Status is running / initializing / requestPermission?
 *    ├─ AND has active turn owner → noop (actively working, don't interrupt)
 *    └─ AND no active turn owner  → RESET status to idle
 *       (Stale status from a previous CRA crash. Without reset, the session
 *        would be permanently stuck. After reset, fall through to step 4.)
 *
 * 4. Find a dispatchable user turn in history:
 *    - A turn is "dispatchable" if:
 *      • status is 'pending', 'seen', or 'processing' (new status field), OR
 *      • read === false (legacy field), OR
 *      • id matches meta.processingUserMsgId (interrupted processing), OR
 *      • id matches meta.latestUserMsgId but NOT meta.lastHandledUserMsgId
 *    - If no turn found in history, try promoting from the message queue (I/O)
 *      via `SessionDocument.appendUserTurn`, which publishes the pointer too.
 *    - If still nothing AND the pointer's entry is genuinely absent, wait for
 *      remote sync and retry (the race where metadata arrives before session doc
 *      content syncs from the web client). A pointer whose entry is already
 *      terminal is settled instead — history has answered, so waiting cannot.
 *    └─ pending meta still has no history turn after 5m → negatively acknowledge
 *       that exact turn id and unload the session doc
 *
 * 5. Dispatch the turn:
 *    ├─ No reusable session AND no acpSessionId → startSession (create)
 *    └─ Otherwise                              → continueSession (chat)
 * ```
 *
 * ### Cancel Decision Tree
 *
 * Cancel checks run on a separate chain from dispatch checks (so a cancel can
 * proceed even while a dispatch is in-flight):
 *
 * ```
 * 1. Guard: not owned / archived / no lastCanceledTurn → noop
 * 2. Guard: lastCanceledTurn === already-seen marker   → noop (deduplicate)
 * 3. New marker: await its matching control-document payload.
 * 4. Execute cancel, record the marker as seen.
 * ```
 *
 * ### Concurrency Model
 *
 * Each session serializes dispatch, Stop and terminal history repair independently.
 * - `sessionCheckChains` — at most one `maybeHandleSession` runs per session at a time.
 *   If multiple events fire while a check is in progress, exactly one follow-up check
 *   runs after it completes (coalescing): `enqueueSessionCheck` reuses the queued,
 *   not-yet-started check instead of appending another one. This matters because
 *   the dispatch branch awaits the whole agent turn, and the session mirror fires
 *   once per commit while the agent streams output — a long turn would otherwise
 *   leave hundreds of backlogged checks, each re-reading the full history
 *   (~130 ms on a 13 MB doc), and drain them back-to-back on microtasks without
 *   ever yielding to timers (observed: 42 s of event-loop starvation). A check that
 *   follows another one in the chain also yields one macrotask first, so even a
 *   real drain cannot starve timers or the Loro heartbeat.
 * - `controlChecks` — Stop and repair each coalesce one follow-up read. Neither
 *   waits for dispatch to finish reading an optional history projection.
 *
 * ### Turn-Finding Retry Strategy
 *
 * `findOrAwaitDispatchableTurn` only waits when metadata explicitly names work:
 *
 * ```
 * Phase 1 (local): check history → try queue promotion → RPC stash
 * Phase 2 (pending meta): keep the history room joined and wait up to 5m
 * Otherwise: return idle; metadata/RPC events reactivate the session later
 * ```
 *
 * ### User-Visible Dispatch Recovery Contract
 *
 * A web send is committed through two CRDT surfaces: session metadata and session
 * history. Metadata can sync first (`latestUserMsgId` / `processingUserMsgId`
 * says there is work), while the History CRDT entry for that user turn is still
 * missing locally. The CLI must not start a prompt until it can read the actual
 * history turn because the turn carries the prompt blocks, user id, config, and
 * queue semantics. This creates a visible gap where the message can look "seen"
 * by the machine, but the machine is not yet allowed to enter Working.
 *
 * The user expectation for that gap is:
 * - if the machine is online and has access, the session should enter Working
 *   as soon as the matching history turn arrives;
 * - if the history turn never arrives, the UI should receive one clear delivery
 *   failure within a bounded time instead of waiting forever;
 * - a failed recovery must not permanently poison the session: sending a fresh
 *   message should write a fresh pending pointer and wake the CLI again.
 *
 * To satisfy that contract, explicit pending metadata gets one five-minute
 * history-sync window. During that window we keep the SessionDoc joined and
 * listen for both mirror updates and transport room status. On a room disconnect
 * or error, we make one jittered `rejoinDocRoom()` attempt. The wait is passive:
 * we do not mutate `session.status` while waiting because non-idle status writes
 * can still be mistaken for durable activity by legacy readers; live UI should
 * rely on ephemeral presence for the "Working" indicator. We also
 * do not repeatedly unload and recreate the document: that makes the observed
 * state harder to reason about, churns subscriptions, and was the source of
 * confusing "message could not be delivered" failures when metadata won the
 * sync race.
 *
 * If the five-minute window expires, we mark dispatch recovery unhealthy,
 * preserve the producer/executor pointers and `lastHandledUserMsgId`, record the
 * exact id in the retained missing-history acknowledgement map, and unload the session doc. Watch
 * activation and turn selection ignore a pointer only while it equals that
 * negative acknowledgement. A future send publishes a different id (and clears
 * the marker), which naturally wakes dispatch again. Preserving the pointers is
 * essential: clearing either one after an awaited refresh can overwrite a newer
 * activation or processing claim from another peer.
 * The tradeoff is that a genuinely late History CRDT update after the timeout
 * is never dispatched: the marker is permanent for that exact turn, and the
 * renderer derives a visible "not delivered" label for it from the marker plus
 * its non-terminal status (no CLI repair write, no schema change). Recovery is
 * a fresh send — the row's "not delivered" label opens a confirmation dialog
 * that re-sends the same content as a brand-new message (new turn id). The
 * renderer retains the marker and supersedes the abandoned entry to
 * `canceled`.
 *
 * Sessions without an explicit activation signal stay metadata-only. History is
 * a turn-selection source after activation, not a startup activation index.
 */
export class SessionDispatchWatcher {
  private readonly clientLossTasks = createDaemonLossTasks();
  inspectClientLoss() {
    return {
      stopped: !this.started && this.lifecycleGeneration > 0,
      pending: this.clientLossTasks.size,
    };
  }

  /** Sessions this watcher is actively monitoring (keyed by sessionId → unsubscribe handle). */
  private readonly watchedSessions = new Map<SessionId, WatchedSession>();

  /**
   * Per-session serialized promise chains for dispatch checks.
   * Ensures at most one `maybeHandleSession` call runs per session at a time.
   * New events that arrive during an in-flight check are coalesced into a single follow-up.
   */
  private readonly sessionCheckChains = new Map<SessionId, Promise<void>>();
  private readonly sessionInitialProbes = new Map<SessionId, Set<InitialProbeRecord>>();

  /**
   * Tracks the last Stop marker processed per session (legacy markers are turn IDs).
   * RPC and the durable control payload share one request; a new Stop for the same execution
   * has a new request identity.
   */
  private readonly cancelSeenTurn = new Map<SessionId, string>();
  private readonly controlChecks = {
    cancel: new Map<SessionId, ControlCheck>(),
    settlement: new Map<SessionId, ControlCheck>(),
  };

  /**
   * User turns pushed via `session/dispatch-turn` RPC, keyed by userTurnId.
   * A third turn source for dispatch (after history and the message queue):
   * the payload lets a turn start before the session-doc history CRDT syncs.
   * Entries are dropped when the history copy arrives, when the turn is handed
   * to the execution service, or when the TTL lapses.
   */
  private readonly rpcTurnStash = new Map<SessionId, Map<string, StashedRpcTurn>>();

  /** How the currently found turn payload reached us, keyed `${sessionId}:${turnId}`. */
  private readonly turnSourceHints = new Map<string, SessionDispatchSource>();

  /** Subscribers that make every CRDT wait preemptible when an RPC turn lands. */
  private readonly rpcTurnOfferSubscribers = new Map<SessionId, Set<() => void>>();

  private static readonly RPC_TURN_STASH_TTL_MS = 10 * 60_000;

  /**
   * Per-session verify-with-retry fibers for transient access-verification
   * failures. Present only while a turn is being re-verified in the background;
   * interrupted on success, definitive denial, supersession by a newer turn, or
   * when the session stops needing an active watch.
   */
  private readonly accessFibers = new Map<SessionId, AccessRetryHandle>();
  private readonly evidenceRetryAttempts = new Map<
    SessionId,
    { turnId: string; attempts: number }
  >();
  private detachExecutionEvidence: (() => void) | null = null;
  /** Canceled inputs being retired or already retired in the execution journal. */
  private readonly retiredInputs = new Set<string>();

  private metadataWatchHandle: RepoWatchHandle | null = null;
  private readonly userResolver: SessionUserResolverLike;
  private detachMetaRoomSyncedListener: (() => void) | null = null;
  private bootstrapChain: Promise<void> = Promise.resolve();
  private readonly pendingBootstrapReasons = new Set<string>();
  private bootstrapDrainScheduled = false;
  private metadataReconcileChain: Promise<void> = Promise.resolve();
  private readonly pendingMetadataSessionIds = new Set<SessionId>();
  private metadataReconcileDrainScheduled = false;
  private wakeMetadataReconcile?: () => void;
  private activeSessionReconciles = 0;
  private activeBootstrapReconciles = 0;
  private readonly sessionReconcileWaiters: SessionReconcileWaiter[] = [];
  private startupBootstrapTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private lifecycleGeneration = 0;
  private readonly lifecycleCancelSubscribers = new Set<LifecycleCancelSubscriber>();

  constructor(private readonly deps: SessionDispatchWatcherDeps) {
    this.userResolver = deps.userResolver;
  }

  /**
   * Start watching for session dispatch opportunities.
   *
   * Workspace startup should not join session rooms synchronously. Register the
   * live metadata watcher first, then run startup reconciliation in the
   * background so a bad session doc cannot prevent the workspace from starting.
   */
  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.lifecycleGeneration += 1;
    this.started = true;

    this.detachMetaRoomSyncedListener = this.deps.workspaceDocument.onMetaRoomSynced((reason) => {
      if (!this.started) {
        return;
      }
      this.enqueueBootstrap(`meta-room-synced:${reason}`);
    });
    this.metadataWatchHandle = this.deps.workspaceDocument.repo.watch(
      (event) => {
        if (event.kind !== 'doc-metadata' || !isSessionDocRoomId(event.docId)) {
          return;
        }
        const sessionId = event.docId.slice(SESSION_DOC_PREFIX.length) as SessionId;
        this.enqueueMetadataReconcile(sessionId);
      },
      { kinds: ['doc-metadata'] }
    );
    this.startupBootstrapTimer = setTimeout(() => {
      this.startupBootstrapTimer = null;
      if (this.started) {
        this.enqueueBootstrap('startup');
      }
    }, 0);
    this.startupBootstrapTimer.unref?.();
  }

  stop(): void {
    this.started = false;
    this.lifecycleGeneration += 1;
    for (const subscriber of this.lifecycleCancelSubscribers) {
      subscriber.cancel();
    }
    this.lifecycleCancelSubscribers.clear();
    if (this.startupBootstrapTimer) {
      clearTimeout(this.startupBootstrapTimer);
      this.startupBootstrapTimer = null;
    }
    this.metadataWatchHandle?.unsubscribe();
    this.metadataWatchHandle = null;
    this.detachMetaRoomSyncedListener?.();
    this.detachMetaRoomSyncedListener = null;
    for (const watched of this.watchedSessions.values()) {
      watched.unsubscribe();
    }
    this.watchedSessions.clear();
    for (const probes of this.sessionInitialProbes.values()) {
      for (const probe of probes) {
        probe.observer.complete();
      }
    }
    this.sessionInitialProbes.clear();
    this.sessionCheckChains.clear();
    for (const kind of ['cancel', 'settlement'] as const)
      for (const id of this.controlChecks[kind].keys()) this.clearControlCheck(id, kind);
    this.cancelSeenTurn.clear();
    this.rpcTurnStash.clear();
    this.turnSourceHints.clear();
    this.rpcTurnOfferSubscribers.clear();
    this.pendingBootstrapReasons.clear();
    this.pendingMetadataSessionIds.clear();
    for (const sessionId of [...this.accessFibers.keys()]) {
      this.interruptAccessRetry(sessionId);
    }
    this.detachExecutionEvidence?.();
    this.detachExecutionEvidence = null;
    this.evidenceRetryAttempts.clear();
    this.userResolver.clear();
  }

  recheckPendingAccess(reason: string): void {
    const sessionIds = new Set<SessionId>([
      ...this.watchedSessions.keys(),
      ...this.accessFibers.keys(),
    ]);
    for (const sessionId of Array.from(this.accessFibers.keys())) {
      this.interruptAccessRetry(sessionId);
    }
    this.enqueueBootstrap(`access-recheck:${reason}`);
    for (const sessionId of sessionIds) {
      void this.enqueueSessionCheck(sessionId);
    }
  }

  private isLifecycleActive(lifecycleGeneration?: number): boolean {
    return (
      lifecycleGeneration === undefined ||
      (this.started && lifecycleGeneration === this.lifecycleGeneration)
    );
  }

  private subscribeToLifecycleCancel(
    lifecycleGeneration: number | undefined,
    cancel: () => void
  ): () => void {
    if (lifecycleGeneration === undefined) {
      return () => {};
    }
    if (!this.isLifecycleActive(lifecycleGeneration)) {
      cancel();
      return () => {};
    }
    const subscriber = { generation: lifecycleGeneration, cancel };
    this.lifecycleCancelSubscribers.add(subscriber);
    return () => {
      this.lifecycleCancelSubscribers.delete(subscriber);
    };
  }

  /**
   * Enqueue a dispatch check for a session. Multiple calls while a check is in-flight
   * are coalesced: exactly one follow-up check will run after the current one finishes.
   *
   * Every check reads meta and history fresh when it starts, so a check that is
   * queued but has not started yet already covers any trigger that arrives
   * before it. Such calls return the queued check's promises instead of
   * appending a new link, which bounds the post-turn backlog to one check no
   * matter how many mirror commits fired during the turn. Callers that await
   * the result keep their contract: `resolveAfterInitialProbe` still resolves
   * once that check's probe finishes, and the default still resolves once the
   * whole check (including a dispatched turn) finishes.
   */
  enqueueSessionCheck(sessionId: SessionId, options: SessionCheckOptions = {}): Promise<void> {
    // Tests may drive an as-yet-unstarted watcher directly (generation 0). Once
    // a production watcher has ever started, every check is generation-bound,
    // including RPC/access callbacks that happen to enqueue after stop().
    const lifecycleGeneration =
      options.lifecycleGeneration ??
      (this.lifecycleGeneration > 0 ? this.lifecycleGeneration : undefined);
    const existing = this.sessionCheckChains.get(sessionId);
    // A previous dispatch can still be waiting on its projection. Repair
    // known outcomes even if the next check is coalesced behind that wait.
    if (existing && this.started && this.isLifecycleActive(lifecycleGeneration))
      this.enqueueControlCheck(sessionId, 'settlement', lifecycleGeneration);
    if (options.reuseExistingCheck === true && existing !== undefined) {
      const probes = this.sessionInitialProbes.get(sessionId);
      const activeProbe = [...(probes ?? [])].find((probe) => probe.started && !probe.settled);
      if (activeProbe) {
        return activeProbe.promise;
      }
      // If the chain has not started yet, its first probe is the reconcile's
      // initial work. If a settled probe is still running post-probe agent work,
      // any later check is a follow-up event, not part of this activation slot.
      const hasRunningPostProbe = [...(probes ?? [])].some(
        (probe) => probe.started && probe.settled
      );
      if (hasRunningPostProbe) {
        return Promise.resolve();
      }
      const firstQueuedProbe = [...(probes ?? [])].find((probe) => !probe.settled);
      return firstQueuedProbe?.promise ?? existing;
    }
    if (existing !== undefined) {
      const queued = [...(this.sessionInitialProbes.get(sessionId) ?? [])].find(
        (probe) => !probe.started && probe.lifecycleGeneration === lifecycleGeneration
      );
      if (queued) {
        return options.resolveAfterInitialProbe === true ? queued.promise : queued.chain;
      }
    }

    const previous = existing ?? Promise.resolve();
    let resolveProbe!: () => void;
    let rejectProbe!: (error: unknown) => void;
    let probeSettled = false;
    const probe = new Promise<void>((resolve, reject) => {
      resolveProbe = resolve;
      rejectProbe = reject;
    });
    let probeRecord!: InitialProbeRecord;
    const initialProbe: InitialProbeObserver = {
      complete: () => {
        if (probeSettled) {
          return;
        }
        probeSettled = true;
        probeRecord.settled = true;
        resolveProbe();
      },
      fail: (error) => {
        if (probeSettled) {
          return;
        }
        probeSettled = true;
        probeRecord.settled = true;
        rejectProbe(error);
      },
    };
    probeRecord = {
      promise: probe,
      observer: initialProbe,
      chain: Promise.resolve(),
      lifecycleGeneration,
      started: false,
      settled: false,
    };
    let probes = this.sessionInitialProbes.get(sessionId);
    if (!probes) {
      probes = new Set();
      this.sessionInitialProbes.set(sessionId, probes);
    }
    probes.add(probeRecord);
    const next = previous
      .catch(() => {})
      .then(async () => {
        if (existing !== undefined) {
          // This check follows another one in the chain. Every await inside a
          // check settles on in-memory objects (microtasks), so a drain would
          // otherwise run back-to-back without ever reaching the timer phase.
          // Triggers that land during this yield still coalesce into this check.
          await SessionDispatchWatcher.yieldToEventLoop();
        }
        probeRecord.started = true;
        await this.maybeHandleSession(sessionId, initialProbe, lifecycleGeneration);
      })
      .finally(() => {
        initialProbe.complete();
        const currentProbes = this.sessionInitialProbes.get(sessionId);
        currentProbes?.delete(probeRecord);
        if (currentProbes?.size === 0) {
          this.sessionInitialProbes.delete(sessionId);
        }
        if (this.sessionCheckChains.get(sessionId) === next) {
          this.sessionCheckChains.delete(sessionId);
        }
      });
    probeRecord.chain = next;
    this.sessionCheckChains.set(sessionId, next);
    void this.clientLossTasks.track(next);
    // The maps own these promises even when an event handler intentionally
    // ignores the returned handle. Attach observers to avoid unhandled rejects;
    // callers that await either promise still receive the original rejection.
    void next.catch(() => undefined);
    void probe.catch(() => undefined);
    return options.resolveAfterInitialProbe === true ? probe : next;
  }

  /**
   * Accept a user turn pushed over Machine RPC (`session/dispatch-turn`).
   *
   * Ack-then-execute: this only validates, stashes the payload, wakes any
   * in-flight history-sync wait, and enqueues a normal dispatch check — the
   * caller's RPC response is a delivery ACK, never an execution result. The
   * turn still flows through the per-session serialized check chain with all
   * of its guards (ownership, active turn, access verification), so the RPC
   * path can never double-dispatch against the CRDT path. Idempotent by
   * `userTurnId`.
   */
  async offerRpcTurn(offer: SessionRpcTurnOffer): Promise<SessionRpcTurnOfferDisposition> {
    const { sessionId, userTurnId } = offer;
    this.deps.tonboHold?.markActivity('rpc-user-turn');
    const span = startTraceSpan(this.deps.logger, 'dispatch.offer_rpc_turn', {
      sessionId,
      userTurnId,
    });
    const finish = (
      disposition: SessionRpcTurnOfferDisposition
    ): SessionRpcTurnOfferDisposition => {
      span.end({ disposition });
      return disposition;
    };
    try {
      const record = await this.deps.workspaceDocument.repo.getDocMeta(getSessionRoomId(sessionId));
      const meta = isLoroRepoDocDeleted(record)
        ? undefined
        : (record?.meta as SessionMeta | undefined);
      // A missing meta is fine: the RPC envelope already targeted this machine
      // explicitly, and the meta pointer may simply not have synced yet. The
      // dispatch check re-verifies ownership once meta lands.
      if (meta?.isArchived || (meta?.machineId && meta.machineId !== this.deps.machineId)) {
        return finish('not-owned');
      }
      if (
        (this.deps.encryptedWorkspace &&
          this.retiredInputs.has(retiredInputKey(sessionId, userTurnId))) ||
        meta?.lastHandledUserMsgId === userTurnId ||
        this.deps.executionService.getTerminalUserTurnStatusWithoutEntry?.(sessionId, userTurnId)
      ) {
        return finish('already-terminal');
      }
      if (this.deps.executionService.getActiveUserTurnId?.(sessionId) === userTurnId) {
        return finish('duplicate');
      }

      const inputBlocks = normalizeSessionInputBlocks(
        offer.inputConfig.inputBlocks,
        offer.inputConfig.prompt ?? ''
      );
      const pendingEntry = buildPendingUserHistoryEntry({
        userId: offer.userId,
        inputBlocks,
        timestamp: offer.timestamp,
        inputConfig: offer.inputConfig,
      });
      if (!pendingEntry) {
        return finish('error');
      }

      // An encrypted offer's `userId` is a label; dispatch accepts it under the verified one.
      if (offer.inputOrigin === 'human' && !this.deps.encryptedWorkspace) {
        const accepted = await this.deps.executionService.acceptInboxHumanInput?.({
          sessionId,
          inputId: userTurnId,
          userId: offer.userId,
          config: offer.inputConfig,
        });
        if (accepted === false) return finish('error');
      } else if (
        (await this.deps.executionService.canStageRpcInput?.(sessionId, userTurnId)) === false
      ) {
        return finish('error');
      }

      // Sweep expired entries across all sessions on every accept. A turn that
      // is accepted before its session meta ever syncs is never re-peeked (the
      // dispatch check returns early on missing meta), so without this sweep its
      // payload would outlive the TTL forever. Sweeping on the write path bounds
      // total retention to turns accepted within one TTL window.
      this.sweepExpiredRpcTurns();

      let stash = this.rpcTurnStash.get(sessionId);
      if (!stash) {
        stash = new Map();
        this.rpcTurnStash.set(sessionId, stash);
      }
      const wasStashed = stash.has(userTurnId);
      stash.set(userTurnId, {
        entry: { ...pendingEntry, id: userTurnId },
        expiresAtMs: Date.now() + SessionDispatchWatcher.RPC_TURN_STASH_TTL_MS,
      });

      this.deps.logger.debug(
        `[${sessionId}] RPC turn ${userTurnId} stashed for dispatch (duplicate=${wasStashed})`
      );
      this.activateRpcTurn(sessionId);
      return finish(wasStashed ? 'duplicate' : 'accepted');
    } catch (error) {
      span.fail(error, { disposition: 'error' });
      this.deps.logger.error(
        `[${sessionId}] Failed to accept RPC turn ${userTurnId}: ${formatErrorMessage(error)}`
      );
      return 'error';
    }
  }

  hasPendingDispatch(sessionId: SessionId): boolean {
    this.sweepExpiredRpcTurns();
    return (this.rpcTurnStash.get(sessionId)?.size ?? 0) > 0 || this.accessFibers.has(sessionId);
  }

  /** True when dispatch work exists beyond one precisely identified admitted input. */
  hasPendingDispatchOtherThan(sessionId: SessionId, turnId: string): boolean {
    this.sweepExpiredRpcTurns();
    const stash = this.rpcTurnStash.get(sessionId);
    if (stash && [...stash.keys()].some((candidate) => candidate !== turnId)) return true;
    const access = this.accessFibers.get(sessionId);
    return access !== undefined && access.turnId !== turnId;
  }

  /** Drop expired stashed RPC turns across all sessions (bounded cleanup). */
  private sweepExpiredRpcTurns(): void {
    const now = Date.now();
    for (const [sessionId, stash] of this.rpcTurnStash) {
      for (const [userTurnId, stashed] of stash) {
        if (stashed.expiresAtMs <= now) {
          stash.delete(userTurnId);
        }
      }
      if (stash.size === 0) {
        this.rpcTurnStash.delete(sessionId);
      }
    }
  }

  /**
   * Peek the oldest live stashed RPC turn for a session. Entries that expired
   * or already reached a terminal state are dropped instead of returned, so a
   * finished turn cannot re-enter dispatch from the stash. Terminal means:
   * advanced past by `lastHandledUserMsgId`, recorded terminal in memory
   * (handled/denied while stashed), or carrying a terminal history status —
   * e.g. the renderer superseding an undelivered turn to `canceled` when its
   * content is resent as a new message.
   *
   * An entry with a retained missing-history acknowledgement stays stashed but
   * is never returned: the negative acknowledgement is PERMANENT for that
   * exact turn, including after another timeout, so no turn source may dispatch it — a
   * duplicate RPC offer must not resurrect the turn. Recovery is a fresh send
   * with a new turn id (the conversation's resend entry), never a revival.
   */
  private peekStashedRpcTurn(
    sessionId: SessionId,
    meta: SessionMeta,
    history: SessionDispatchEntry[] = []
  ): SessionHistoryInput | null {
    const stash = this.rpcTurnStash.get(sessionId);
    if (!stash) {
      return null;
    }
    const now = Date.now();
    for (const [userTurnId, stashed] of stash) {
      const isTerminal =
        meta.lastHandledUserMsgId === userTurnId ||
        this.deps.executionService.getTerminalUserTurnStatusWithoutEntry?.(
          sessionId,
          userTurnId
        ) !== undefined ||
        !isActivationAwaitingHistory(history, userTurnId);
      if (stashed.expiresAtMs <= now || isTerminal) {
        stash.delete(userTurnId);
        continue;
      }
      if (isMissingHistoryUserTurn(meta, userTurnId)) {
        continue;
      }
      this.turnSourceHints.set(`${sessionId}:${userTurnId}`, 'rpc');
      return stashed.entry;
    }
    if (stash.size === 0) {
      this.rpcTurnStash.delete(sessionId);
    }
    return null;
  }

  /** Called under the same lease as promotion and visible turn admission. */
  async retireWithdrawnInput(sessionId: SessionId, userTurnId: string): Promise<void> {
    this.retiredInputs.add(retiredInputKey(sessionId, userTurnId));
    this.consumeStashedRpcTurn(sessionId, userTurnId);
    this.takeTurnSourceHint(sessionId, userTurnId);
    if (this.accessFibers.get(sessionId)?.turnId === userTurnId)
      this.interruptAccessRetry(sessionId);
    if (this.evidenceRetryAttempts.get(sessionId)?.turnId === userTurnId)
      this.evidenceRetryAttempts.delete(sessionId);
    await this.deps.retireEncryptedInput?.({ sessionId, userTurnId });
  }

  /** Forget a stashed RPC offer whose input was withdrawn before it started. */
  discardRpcTurn(sessionId: SessionId, userTurnId: string): void {
    this.consumeStashedRpcTurn(sessionId, userTurnId);
  }

  private consumeStashedRpcTurn(sessionId: SessionId, userTurnId: string): void {
    const stash = this.rpcTurnStash.get(sessionId);
    if (!stash) {
      return;
    }
    stash.delete(userTurnId);
    if (stash.size === 0) {
      this.rpcTurnStash.delete(sessionId);
    }
  }

  private activateRpcTurn(sessionId: SessionId): void {
    this.rpcTurnOfferSubscribers.get(sessionId)?.forEach((notify) => notify());
    void this.enqueueSessionCheck(sessionId);
  }

  private subscribeToRpcTurnOffers(sessionId: SessionId, subscriber: () => void): () => void {
    let subscribers = this.rpcTurnOfferSubscribers.get(sessionId);
    if (!subscribers) {
      subscribers = new Set();
      this.rpcTurnOfferSubscribers.set(sessionId, subscribers);
    }
    subscribers.add(subscriber);

    return () => {
      const current = this.rpcTurnOfferSubscribers.get(sessionId);
      current?.delete(subscriber);
      if (current?.size === 0) {
        this.rpcTurnOfferSubscribers.delete(sessionId);
      }
    };
  }

  private takeTurnSourceHint(sessionId: SessionId, userTurnId: string): SessionDispatchSource {
    const key = `${sessionId}:${userTurnId}`;
    const hint = this.turnSourceHints.get(key);
    this.turnSourceHints.delete(key);
    return hint ?? 'crdt';
  }

  private peekTurnSourceHint(sessionId: SessionId, userTurnId: string): SessionDispatchSource {
    const key = `${sessionId}:${userTurnId}`;
    return this.turnSourceHints.get(key) ?? 'crdt';
  }

  /** A wake during a read can carry the last missing turn or a newer Stop.
   * Keep one follow-up per kind, including when the dispatch chain is stuck. */
  private enqueueControlCheck(
    sessionId: SessionId,
    kind: ControlKind,
    generation?: number,
    opened?: SessionDocumentHandle
  ) {
    const checks = this.controlChecks[kind];
    const state = checks.get(sessionId) ?? { attempt: 0 };
    if (state.queued) return state.work;
    const service = this.deps.executionService;
    if (
      kind === 'settlement' &&
      !state.work &&
      (!service.hasPendingTurnHistory?.(sessionId) ||
        service.getExecutionSnapshot(sessionId).hasActiveTurn)
    ) {
      this.clearControlCheck(sessionId, kind);
      return;
    }
    checks.set(sessionId, state);
    state.queued = true;
    const current = () => checks.get(sessionId) === state && this.isLifecycleActive(generation);
    const check = async (changed: boolean) => {
      state.queued = false;
      if (!current()) return false;
      let retry = false;
      try {
        if (kind === 'cancel') {
          await this.maybeHandleCancelRequest(sessionId, generation);
          return false;
        }
        const doc = opened ?? (await this.deps.workspaceDocument.getOrCreateSessionDoc(sessionId));
        if (!opened) {
          const meta = await doc.getMetaState();
          if (meta?.machineId !== this.deps.machineId || meta.isArchived) return false;
        }
        if (!current()) return false;
        const progress = await service.repairTurnHistory(sessionId, doc);
        retry = progress === 'retry';
        return changed || progress !== 'unchanged';
      } catch (error) {
        retry = true;
        const reason = kind === 'cancel' ? 'Stop not confirmed' : 'Turn history repair deferred';
        if (current())
          this.deps.logger.warn(`[${sessionId}] ${reason}: ${formatErrorMessage(error)}`);
        if (kind === 'settlement') throw error;
        return false;
      } finally {
        if (current() && !state.queued) {
          state.work = undefined;
          if (retry && generation !== undefined) this.retryControl(sessionId, generation, kind);
          else this.clearControlCheck(sessionId, kind);
        }
      }
    };
    const prior = state.work?.catch(() => false) ?? Promise.resolve(false);
    state.work = this.clientLossTasks.track(prior.then(check));
    void state.work.catch(() => {});
    return state.work;
  }

  private clearControlCheck(sessionId: SessionId, kind: ControlKind) {
    const retries = this.controlChecks[kind];
    const retry = retries.get(sessionId);
    retries.delete(sessionId);
    if (retry?.fiber) void Effect.runPromise(Fiber.interrupt(retry.fiber)).catch(() => {});
  }

  /** Control delivery must recover even if history dispatch never wakes again. */
  private retryControl(sessionId: SessionId, generation: number, kind: ControlKind) {
    const retries = this.controlChecks[kind];
    const retry = retries.get(sessionId);
    if (!retry || retry.fiber) return;
    const delay = Math.min(250 * 2 ** retry.attempt, 5000);
    retry.attempt = Math.min(retry.attempt + 1, 5);
    retry.fiber = Effect.runFork(
      Effect.sleep(delay).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (retries.get(sessionId) !== retry) return;
            retry.fiber = undefined;
            if (kind === 'cancel') void this.enqueueControlCheck(sessionId, 'cancel', generation);
            else void this.enqueueSessionCheck(sessionId, { lifecycleGeneration: generation });
          })
        )
      )
    );
  }

  /** Scan known session existence in the background and reconcile sessions independently. */
  private enqueueBootstrap(reason: string): void {
    this.pendingBootstrapReasons.add(reason);
    this.scheduleBootstrapDrain();
  }

  /**
   * Fold metadata bursts by session and reconcile them with the same four-way
   * bound used by bootstrap. Remote meta catch-up can publish thousands
   * of events in one turn; opening every activated SessionDocument at once would
   * otherwise monopolize the event loop and retain all of their cloud rooms.
   */
  private enqueueMetadataReconcile(sessionId: SessionId): void {
    // Reinsert so a fresh event moves ahead of stale catch-up work already in
    // the queue. The drain takes from the newest end as slots become free.
    this.pendingMetadataSessionIds.delete(sessionId);
    this.pendingMetadataSessionIds.add(sessionId);
    this.wakeMetadataReconcile?.();
    this.scheduleMetadataReconcileDrain();
  }

  private scheduleMetadataReconcileDrain(): void {
    if (this.metadataReconcileDrainScheduled) {
      return;
    }
    this.metadataReconcileDrainScheduled = true;
    const lifecycleGeneration = this.lifecycleGeneration;
    const next = this.metadataReconcileChain
      .catch(() => {})
      .then(async () => {
        const running = new Set<Promise<void>>();
        const isActive = () => this.started && lifecycleGeneration === this.lifecycleGeneration;
        while (isActive() && (this.pendingMetadataSessionIds.size > 0 || running.size > 0)) {
          while (
            this.pendingMetadataSessionIds.size > 0 &&
            running.size < SESSION_RECONCILE_CONCURRENCY
          ) {
            const sessionId = [...this.pendingMetadataSessionIds].at(-1);
            if (!sessionId) break;
            this.pendingMetadataSessionIds.delete(sessionId);
            const task = this.withSessionReconcileSlot('metadata', async () => {
              await this.reconcileSessionWatch(sessionId, 'metadata-watch', {
                awaitInitialChecks: true,
                lifecycleGeneration,
              });
            })
              .catch(() => undefined)
              .finally(() => running.delete(task));
            running.add(task);
          }
          await Promise.race([
            ...running,
            new Promise<void>((resolve) => {
              this.wakeMetadataReconcile = resolve;
            }),
          ]);
          this.wakeMetadataReconcile = undefined;
        }
        await Promise.all(running);
      })
      .finally(() => {
        this.metadataReconcileDrainScheduled = false;
        if (this.started && this.pendingMetadataSessionIds.size > 0) {
          this.scheduleMetadataReconcileDrain();
        }
      });
    this.metadataReconcileChain = next;
    void this.clientLossTasks.track(next);
  }

  private scheduleBootstrapDrain(): void {
    if (this.bootstrapDrainScheduled) {
      return;
    }
    this.bootstrapDrainScheduled = true;
    const lifecycleGeneration = this.lifecycleGeneration;
    const next = this.bootstrapChain
      .catch(() => {})
      .then(async () => {
        if (
          !this.started ||
          lifecycleGeneration !== this.lifecycleGeneration ||
          this.pendingBootstrapReasons.size === 0
        ) {
          return;
        }

        const reasons = [...this.pendingBootstrapReasons];
        this.pendingBootstrapReasons.clear();
        const scanReason =
          reasons.length === 1 ? (reasons[0] ?? 'unknown') : `coalesced:${reasons.join(',')}`;
        await this.bootstrapOwnedSessions(scanReason, lifecycleGeneration);
        if (
          reasons.includes('startup') &&
          this.started &&
          lifecycleGeneration === this.lifecycleGeneration
        ) {
          this.deps.onStartupBootstrapComplete?.();
        }
      })
      .catch((error: unknown) => {
        this.deps.logger.error(
          `[dispatch] Owned-session bootstrap drain failed: ${formatErrorMessage(error, {
            includeStack: true,
          })}`
        );
      })
      .finally(() => {
        this.bootstrapDrainScheduled = false;
        if (this.started && this.pendingBootstrapReasons.size > 0) {
          this.scheduleBootstrapDrain();
        }
      });
    this.bootstrapChain = next;
    void this.clientLossTasks.track(next);
  }

  private async bootstrapOwnedSessions(reason: string, lifecycleGeneration: number): Promise<void> {
    const isActive = () => this.started && lifecycleGeneration === this.lifecycleGeneration;
    if (!isActive()) {
      return;
    }

    this.deps.logger.debug(`[dispatch] Scanning owned sessions (reason=${reason})`);

    let sessionRoomIds: string[];
    try {
      sessionRoomIds = await listAliveRoomIds(this.deps.workspaceDocument, isSessionDocRoomId);
    } catch (error) {
      this.deps.logger.error(
        `[dispatch] Failed to scan owned sessions (reason=${reason}): ${formatErrorMessage(error, {
          includeStack: true,
        })}`
      );
      return;
    }

    this.deps.logger.debug(
      `[dispatch] Found ${sessionRoomIds.length} session room(s) during owned-session scan (reason=${reason})`
    );

    if (!isActive()) {
      return;
    }

    const reconcileFailures = await mapWithConcurrency(
      sessionRoomIds,
      SESSION_RECONCILE_CONCURRENCY,
      async (roomId) => {
        if (!isActive()) {
          return false;
        }
        const sessionId = roomId.slice(SESSION_DOC_PREFIX.length) as SessionId;
        try {
          await this.withSessionReconcileSlot('bootstrap', async () => {
            await this.reconcileSessionWatch(sessionId, `bootstrap:${reason}`, {
              awaitInitialChecks: true,
              lifecycleGeneration,
            });
          });
          return false;
        } catch {
          return true;
        }
      }
    );
    const failedCount = reconcileFailures.filter(Boolean).length;

    if (failedCount > 0) {
      this.deps.logger.warn(
        `[dispatch] Owned-session bootstrap completed with ${failedCount}/${sessionRoomIds.length} session reconcile failure(s) (reason=${reason})`
      );
    }
  }

  /**
   * Share one global initial-room-work budget across metadata and bootstrap.
   * Bootstrap may consume at most three slots so a live activation can always
   * enter the fourth instead of waiting behind a five-minute history probe.
   */
  private async withSessionReconcileSlot<T>(
    lane: SessionReconcileLane,
    task: () => Promise<T>
  ): Promise<T> {
    await this.acquireSessionReconcileSlot(lane);
    try {
      return await task();
    } finally {
      this.releaseSessionReconcileSlot(lane);
    }
  }

  private acquireSessionReconcileSlot(lane: SessionReconcileLane): Promise<void> {
    if (this.canAcquireSessionReconcileSlot(lane)) {
      this.markSessionReconcileSlotAcquired(lane);
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.sessionReconcileWaiters.push({ lane, resolve });
    });
  }

  private canAcquireSessionReconcileSlot(lane: SessionReconcileLane): boolean {
    return (
      this.activeSessionReconciles < SESSION_RECONCILE_CONCURRENCY &&
      (lane === 'metadata' || this.activeBootstrapReconciles < SESSION_RECONCILE_CONCURRENCY - 1)
    );
  }

  private markSessionReconcileSlotAcquired(lane: SessionReconcileLane): void {
    this.activeSessionReconciles += 1;
    if (lane === 'bootstrap') {
      this.activeBootstrapReconciles += 1;
    }
  }

  private releaseSessionReconcileSlot(lane: SessionReconcileLane): void {
    this.activeSessionReconciles -= 1;
    if (lane === 'bootstrap') {
      this.activeBootstrapReconciles -= 1;
    }
    this.drainSessionReconcileWaiters();
  }

  private drainSessionReconcileWaiters(): void {
    while (this.activeSessionReconciles < SESSION_RECONCILE_CONCURRENCY) {
      let waiterIndex = this.sessionReconcileWaiters.findIndex(
        (waiter) => waiter.lane === 'metadata'
      );
      if (waiterIndex < 0 && this.activeBootstrapReconciles < SESSION_RECONCILE_CONCURRENCY - 1) {
        waiterIndex = this.sessionReconcileWaiters.findIndex(
          (waiter) => waiter.lane === 'bootstrap'
        );
      }
      if (waiterIndex < 0) {
        return;
      }
      const [waiter] = this.sessionReconcileWaiters.splice(waiterIndex, 1);
      if (!waiter) {
        return;
      }
      this.markSessionReconcileSlotAcquired(waiter.lane);
      waiter.resolve();
    }
  }

  /**
   * Reconcile whether we should be watching a given session.
   *
   * Called on metadata changes and during bootstrap. Uses a lazy strategy:
   * - If not owned by this machine or archived → stop watching
   * - If owned but idle with no pending work → don't join / unwatch if watching
   * - If owned and has pending work (dispatch, cancel, active status) → join room
   *
   * This avoids eagerly joining rooms for all owned sessions on startup.
   * The metadata watch will notify us when an idle session gets new work,
   * at which point we lazily join its room.
   */
  private async reconcileSessionWatch(
    sessionId: SessionId,
    trigger: string,
    options: SessionReconcileOptions = {}
  ): Promise<void> {
    const lifecycleGeneration = options.lifecycleGeneration ?? this.lifecycleGeneration;
    const isActive = () => this.started && this.lifecycleGeneration === lifecycleGeneration;
    if (!isActive()) {
      return;
    }
    const roomId = getSessionRoomId(sessionId);
    let phase: SessionReconcilePhase = 'read-doc-meta';
    try {
      const record = await this.deps.workspaceDocument.repo.getDocMeta(roomId);
      if (!isActive()) {
        return;
      }
      const docDeleted = isLoroRepoDocDeleted(record);
      const meta = docDeleted ? undefined : (record?.meta as SessionMeta | undefined);

      phase = 'evaluate-ownership';
      const isOwned = meta?.machineId === this.deps.machineId && !meta?.isArchived;
      if (!isOwned) {
        const watched = this.watchedSessions.get(sessionId);
        watched?.unsubscribe();
        this.watchedSessions.delete(sessionId);
        this.clearControlCheck(sessionId, 'cancel');
        this.clearControlCheck(sessionId, 'settlement');
        this.cancelSeenTurn.delete(sessionId);
        // Absent metadata is "unknown", not "foreign": a freshly created
        // session's RPC turn can arrive before its meta syncs to this machine.
        // Keep the TTL-bounded stash so the metadata watch dispatches it once
        // the meta lands; only a definitive verdict — deleted doc, another
        // machine's session, or an archived one — drops the stashed turn.
        if (meta || docDeleted) {
          this.rpcTurnStash.delete(sessionId);
        }
        this.interruptAccessRetry(sessionId);
        return;
      }

      // Only join the room if the session has pending work. Idle sessions with
      // no outstanding dispatch/cancel are left unwatched — the metadata watch
      // will call us again when new activity arrives.
      phase = 'evaluate-active-watch';
      if (!this.sessionNeedsActiveWatch(meta)) {
        const watched = this.watchedSessions.get(sessionId);
        if (watched) {
          watched.unsubscribe();
          this.watchedSessions.delete(sessionId);
          this.deps.logger.debug(`[${sessionId}] Unwatching idle session (no pending work)`);
        }
        // A session with no pending work has nothing to retry. If a turn were still
        // waiting on access verification, its activation would keep
        // sessionNeedsActiveWatch() true and we would not reach here.
        this.interruptAccessRetry(sessionId);
        return;
      }

      if (!this.watchedSessions.has(sessionId)) {
        phase = 'open-session-doc';
        const sessionDoc = await this.deps.workspaceDocument.getOrCreateSessionDoc(sessionId);
        if (!isActive()) {
          return;
        }
        phase = 'subscribe-session-doc';
        // Bootstrap and live metadata can race on the same session. Re-check
        // after the awaited open so only one subscription is installed.
        if (!this.watchedSessions.has(sessionId)) {
          const unsubscribe = subscribeSessionChanges(sessionDoc, () => {
            if (isActive()) {
              void this.enqueueControlCheck(sessionId, 'cancel', lifecycleGeneration);
              void this.enqueueSessionCheck(sessionId, { lifecycleGeneration });
            }
          });
          this.watchedSessions.set(sessionId, { unsubscribe });
        }
      }

      if (!isActive()) {
        return;
      }
      phase = 'enqueue-session-checks';
      const cancelCheck = this.enqueueControlCheck(sessionId, 'cancel', lifecycleGeneration);
      const awaitInitialChecks = options.awaitInitialChecks === true;
      const sessionCheck = this.enqueueSessionCheck(
        sessionId,
        awaitInitialChecks
          ? {
              resolveAfterInitialProbe: true,
              reuseExistingCheck: true,
              lifecycleGeneration,
            }
          : { lifecycleGeneration }
      );
      if (awaitInitialChecks) {
        await Promise.all([cancelCheck, sessionCheck]);
      }
    } catch (error) {
      this.deps.logger.error(
        `[dispatch] Failed to reconcile session watch (sessionId=${sessionId}, roomId=${roomId}, trigger=${trigger}, phase=${phase}): ${formatErrorMessage(
          error,
          { includeStack: true }
        )}`
      );
      throw error;
    }
  }

  /**
   * Determine whether a session needs an active room connection based on its metadata.
   *
   * Returns true if the session is actively running, has a pending dispatch,
   * has an interrupted turn (crash recovery), or has an unprocessed cancel request.
   *
   * Metadata is the activation index. An idle session without a handled marker
   * is still idle unless one of the durable or process-local activation signals
   * says otherwise; opening history to infer work would fan out across every
   * historical room on startup.
   */
  private sessionNeedsActiveWatch(meta: SessionMeta): boolean {
    if (
      meta.historyBackend === 'roost' &&
      this.deps.executionService.hasPendingTurnHistory?.(meta.id)
    )
      return true;
    return shouldWatchSession({
      meta,
      hasUnprocessedCancelRequest: Boolean(
        typeof meta.lastCanceledTurn === 'string' &&
        meta.lastCanceledTurn.length > 0 &&
        meta.lastCanceledTurn !== this.cancelSeenTurn.get(meta.id) &&
        meta.lastCanceledTurn !== meta.lastAppliedCancelRequest
      ),
      hasRpcTurnOffer: (this.rpcTurnStash.get(meta.id)?.size ?? 0) > 0,
      hasAccessRetry: this.accessFibers.has(meta.id),
    });
  }

  /**
   * Core dispatch logic — thin I/O shell around pure decision functions.
   *
   * 1. Gather snapshot (I/O: read meta, check in-memory state)
   * 2. Call `resolveSessionDispatchAction` (pure decision)
   * 3. Execute the returned action (I/O: reset status / start session / continue session)
   *
   * For `reset-stale-status`: execute the reset, then re-evaluate with updated snapshot.
   * For `no-dispatchable-turn`: attempt queue promotion and remote-sync retry.
   */
  private async maybeHandleSession(
    sessionId: SessionId,
    initialProbe?: InitialProbeObserver,
    lifecycleGeneration?: number
  ): Promise<void> {
    const span = startTraceSpan(this.deps.logger, 'dispatch.maybe_handle_session', { sessionId });
    let outcome = 'unknown';
    const isActive = () =>
      lifecycleGeneration === undefined ||
      (this.started && lifecycleGeneration === this.lifecycleGeneration);
    const ensureActive = () => {
      if (!isActive()) {
        throw new Error(`Session dispatch watcher lifecycle ended (${sessionId})`);
      }
    };
    try {
      if (!isActive()) {
        outcome = 'stale-lifecycle';
        return;
      }
      const sessionDoc = await traceAsync(
        this.deps.logger,
        'dispatch.open_session_doc',
        { sessionId },
        async () => await this.deps.workspaceDocument.getOrCreateSessionDoc(sessionId)
      );
      if (!isActive()) {
        outcome = 'stale-lifecycle';
        return;
      }
      let meta = await traceAsync(
        this.deps.logger,
        'dispatch.read_meta',
        { sessionId },
        async () => await sessionDoc.getMetaState()
      );
      if (!isActive()) {
        outcome = 'stale-lifecycle';
        return;
      }
      if (!meta) {
        outcome = 'no-meta';
        return;
      }

      if (
        meta.machineId === this.deps.machineId &&
        !meta.isArchived &&
        (await this.enqueueControlCheck(sessionId, 'settlement', lifecycleGeneration, sessionDoc))
      ) {
        ensureActive();
        meta = await sessionDoc.getMetaState();
        if (!meta) return;
        ensureActive();
      }
      await this.deps.reconcileLocalImages?.(sessionId, sessionDoc, meta.latestUserMsgId);
      ensureActive();

      const snapshot = {
        meta,
        history: [] as SessionHistoryInput[], // deferred — only needed after guard checks
        ...this.deps.executionService.getExecutionSnapshot(sessionId),
        hasPendingPermissionRequest: this.deps.hasPendingPermissionRequest?.(sessionId) ?? false,
      };

      const guardAction = resolveSessionDispatchAction(
        snapshot,
        this.deps.machineId,
        this.deps.workspaceId
      );

      if (guardAction.type === 'noop') {
        outcome = `guard-noop-${guardAction.reason}`;
        if (guardAction.reason === 'release-blocked') {
          // This input is waiting on an unconfirmed release: ask for recovery and
          // re-check once the slot is free, instead of waiting for another trigger.
          void this.deps.executionService.requestReleaseRecovery?.(sessionId).then((released) => {
            if (released) void this.enqueueSessionCheck(sessionId);
          });
        }
        return;
      }

      if (guardAction.type === 'reset-stale-status') {
        const releaseConflict =
          this.deps.executionService.tryAcquireSessionRewriteConflictLease(sessionId);
        if (!releaseConflict) {
          outcome = 'stale-reset-blocked-by-rewrite';
          return;
        }
        this.deps.logger.debug(
          `[${sessionId}] Resetting stale '${guardAction.statusType}' status to idle (no active turn owner)`
        );
        try {
          await traceAsync(
            this.deps.logger,
            'dispatch.reset_stale_status',
            { sessionId, statusType: guardAction.statusType },
            async () => await sessionDoc.setStatus(SessionStatusFactory.idle())
          );
        } finally {
          releaseConflict();
        }
        if (!isActive()) {
          outcome = 'stale-lifecycle';
          return;
        }
        // Fall through to turn-finding below (status is now idle)
      }

      const nextUserTurn = await traceAsync(
        this.deps.logger,
        'dispatch.find_or_await_turn',
        { sessionId },
        async () =>
          await this.findOrAwaitDispatchableTurn(sessionId, sessionDoc, meta, lifecycleGeneration)
      );
      initialProbe?.complete();
      if (!isActive()) {
        outcome = 'stale-lifecycle';
        return;
      }
      if (!nextUserTurn) {
        if (hasPendingUserTurnActivation(meta)) {
          outcome = 'missing-history';
          await this.markMissingUserTurnRecovery(sessionId, sessionDoc, meta);
        } else {
          outcome = 'no-dispatchable-turn';
          await this.markMessageQueueSignalChecked(sessionDoc, meta);
        }
        return;
      }
      // The wait above can take up to 5 minutes. Session state may have changed
      // (archived, reassigned, another path created a session, etc.).
      const freshMeta = await traceAsync(
        this.deps.logger,
        'dispatch.read_fresh_meta',
        { sessionId, userTurnId: nextUserTurn.id },
        async () => await sessionDoc.getMetaState()
      );
      if (!isActive()) {
        outcome = 'stale-lifecycle';
        return;
      }
      if (!freshMeta) {
        outcome = 'no-fresh-meta';
        return;
      }
      const dispatchSnapshot: SessionDispatchSnapshot = {
        meta: { ...freshMeta, status: { type: 'idle' as const } },
        history: [nextUserTurn],
        ...this.deps.executionService.getExecutionSnapshot(sessionId),
      };
      const dispatchAction = resolveSessionDispatchAction(
        dispatchSnapshot,
        this.deps.machineId,
        this.deps.workspaceId
      );

      if (dispatchAction.type !== 'dispatch') {
        outcome = `fresh-action-${dispatchAction.type}`;
        return;
      }

      const requesterUserId = nextUserTurn.userId ?? freshMeta.userId;
      const localProjectId =
        freshMeta.project?.kind === 'local' ? freshMeta.project.localProjectId : undefined;
      const encryptedRequester = await this.deps.resolveEncryptedRequester?.({
        workspaceId: this.deps.workspaceId,
        sessionId,
        userTurnId: nextUserTurn.id,
        inputConfig: nextUserTurn.inputConfig,
      });
      ensureActive();
      const isRetired = () =>
        !!this.deps.encryptedWorkspace &&
        this.retiredInputs.has(retiredInputKey(sessionId, nextUserTurn.id));
      if (isRetired()) {
        outcome = 'input-retired';
        return;
      }
      if (encryptedRequester && 'state' in encryptedRequester) {
        if (encryptedRequester.state === 'pending') {
          outcome = 'execution-deferred';
          this.forkExecutionEvidenceRetry(
            sessionId,
            nextUserTurn.id,
            sessionDocVersion(sessionDoc)
          );
          return;
        }
      }
      const verifiedRequesterUserId =
        encryptedRequester && 'userId' in encryptedRequester
          ? encryptedRequester.userId
          : undefined;

      // A background verify-with-retry fiber already owns this turn (from a prior
      // indeterminate result). Don't re-verify on every mirror tick — the fiber
      // re-enqueues a dispatch check once it reaches a definitive answer.
      const inFlight = this.accessFibers.get(sessionId);
      if (inFlight?.turnId === nextUserTurn.id) {
        // A turn waiting for evidence rechecks now once its document changed since the
        // wait began (owner decision 2026-11-10). Its own writes precede that version, so
        // an unchanged document cannot loop; an access verification keeps its owner.
        const changed =
          inFlight.evidence &&
          inFlight.version !== undefined &&
          inFlight.version !== sessionDocVersion(sessionDoc);
        if (!changed) {
          outcome = 'access-retry-in-flight';
          return;
        }
        this.interruptAccessRetry(sessionId);
      }

      // Access verification, launch-config resolution, user resolution, and
      // request construction are independent DAG nodes once the dispatch turn is
      // known. Start them from a named promise node instead of stacking awaits on
      // the dispatch critical path. Optional branches get no-op catch handlers so
      // an early return on access denial cannot surface an unhandled rejection;
      // awaiting them later still rethrows the original error.
      // Keep this area modeled as a DAG; see context/cli-prompt-hot-path.md.
      const dispatchTurnPromise = Promise.resolve({
        freshMeta,
        nextUserTurn,
        requesterUserId,
        localProjectId,
      });
      const launchConfigPromise = dispatchTurnPromise.then((turn) =>
        traceAsync(
          this.deps.logger,
          'dispatch.resolve_launch_config',
          { sessionId, userTurnId: turn.nextUserTurn.id },
          async () =>
            await this.resolveSessionLaunchConfig(
              turn.freshMeta,
              turn.nextUserTurn.inputConfig?.agentConfigId
            )
        )
      );
      void launchConfigPromise.catch(() => undefined);
      const userResolution = this.startUserResolution(sessionId, nextUserTurn.id, requesterUserId);
      const userForRequestPromise = dispatchTurnPromise.then((turn) =>
        this.resolveUserForRequest({
          meta: turn.freshMeta,
          requesterUserId: turn.requesterUserId,
          userResolution,
        })
      );
      void userForRequestPromise.catch(() => undefined);

      const requestPromise = Promise.all([
        dispatchTurnPromise,
        launchConfigPromise,
        userForRequestPromise,
      ]).then(async ([turn, launchConfig, user]) => {
        ensureActive();
        if (dispatchAction.mode === 'create') {
          const result = {
            mode: 'create' as const,
            request: await traceAsync(
              this.deps.logger,
              'dispatch.build_create_request',
              { sessionId, userTurnId: turn.nextUserTurn.id },
              async () =>
                await this.buildCreateRequestFromHistoryEntry(
                  turn.freshMeta,
                  turn.nextUserTurn,
                  launchConfig,
                  user,
                  verifiedRequesterUserId
                )
            ),
          };
          ensureActive();
          return result;
        }
        const result = {
          mode: 'continue' as const,
          request: await traceAsync(
            this.deps.logger,
            'dispatch.build_chat_request',
            { sessionId, userTurnId: turn.nextUserTurn.id },
            async () =>
              await this.buildChatRequestFromHistoryEntry(
                turn.freshMeta,
                turn.nextUserTurn,
                launchConfig,
                user,
                verifiedRequesterUserId
              )
          ),
        };
        ensureActive();
        return result;
      });
      void requestPromise.catch(() => undefined);

      const accessPromise = dispatchTurnPromise.then(async (turn) => {
        ensureActive();
        // Account labels cannot authorize or reject encrypted execution. This
        // only reaches the service's mandatory signer/ledger + journal gate.
        if (this.deps.encryptedWorkspace) return { outcome: 'allowed' as const };
        const access = await traceAsync(
          this.deps.logger,
          'dispatch.verify_machine_access',
          { sessionId, userTurnId: turn.nextUserTurn.id },
          async () =>
            await this.deps.canUseMachine({
              sessionId,
              requesterUserId: turn.requesterUserId,
              localProjectId: turn.localProjectId,
            })
        );
        ensureActive();
        return access;
      });
      let executionAccessPromise: Promise<MachineAccessVerification> = accessPromise;
      let ownerRecheckStarted = false;
      // A member's dispatch-path verification is always a real backend call, so
      // its verdict maintains the member cache whether or not dispatch waits on it.
      this.recordMemberAccessVerdict(sessionId, requesterUserId, localProjectId, accessPromise);
      // Local-first access gate (P5/R1): the catalog policy is offline-authoritative
      // for owner-cached allow and for remote_missing workspaces; only a `remote`
      // outcome falls through to the pre-started backend verify DAG node, so the
      // dominant "owner sending to their own machine" case skips the blocking wait
      // while still using the prepared-turn execution path.
      const localAccess = this.deps.encryptedWorkspace
        ? ({ outcome: 'allow' } as const)
        : this.deps.accessPolicy && this.deps.currentUserId
          ? await Effect.runPromise(
              this.deps.accessPolicy.decide({
                workspaceId: this.deps.workspaceId,
                currentUserId: this.deps.currentUserId,
                requesterUserId,
                machineId: this.deps.machineId,
                ...(localProjectId ? { localProjectId } : {}),
              })
            )
          : ({ outcome: 'remote' } as const);
      if (!isActive()) {
        outcome = 'stale-lifecycle';
        return;
      }
      if (localAccess.outcome === 'deny') {
        outcome = 'access-denied';
        this.interruptAccessRetry(sessionId);
        await this.markDispatchAccessDenied(
          sessionId,
          sessionDoc,
          nextUserTurn.id,
          localAccess.reason
        );
        void accessPromise.catch(() => undefined);
        return;
      }
      if (localAccess.outcome === 'allow') {
        // Cached fast path: dispatch immediately. For the owner, the pre-started
        // verify is discarded (its owner fast-path answer carries no new
        // information) and the REAL backend re-verification runs in the
        // background instead. For a member, the pre-started verify already is
        // that backend check and refreshes/clears the member entry. Either way an
        // online revocation sends the NEXT dispatch back to remote verification.
        this.interruptAccessRetry(sessionId);
        void accessPromise.catch(() => undefined);
        this.fireOwnerAccessRecheck(sessionId, requesterUserId, localProjectId);
        ownerRecheckStarted = true;
        executionAccessPromise = Promise.resolve({ outcome: 'allowed' as const });
      } else {
        void accessPromise.catch(() => undefined);
      }

      const dispatchSource = this.peekTurnSourceHint(sessionId, nextUserTurn.id);
      // Promotion released its rewrite lease. Only a queue handoff on this
      // machine pays for the tail read. Preserve outstanding crash recovery.
      if (dispatchSource === 'queue') {
        await this.deps.executionService
          .closeDeadAssistantTurn?.(sessionId, {
            requireSettledUserTurn: true,
          })
          .catch((error: unknown) => {
            this.deps.logger.warn(
              `[${sessionId}] Failed to close previous assistant: ${formatErrorMessage(error)}`
            );
          });
        ensureActive();
      }
      this.deps.tonboHold?.markActivity('user-turn');
      outcome = `dispatch-prepared-${dispatchAction.mode}-${dispatchSource}`;
      ensureActive();
      await traceAsync(
        this.deps.logger,
        'dispatch.execution_prepared_session',
        { sessionId, userTurnId: nextUserTurn.id, dispatchSource, mode: dispatchAction.mode },
        async () =>
          await this.deps.executionService.dispatchPreparedSessionTurn({
            sessionId,
            sessionDoc,
            userTurnId: nextUserTurn.id,
            invocation: {
              sourceTurnId: nextUserTurn.id,
              requesterUserId: verifiedRequesterUserId ?? nextUserTurn.userId,
              inputConfig: nextUserTurn.inputConfig ?? {},
              botWatchdog:
                dispatchSource !== 'rpc' && isBotWatchdogTurn(freshMeta, nextUserTurn.id),
              notificationAudience:
                dispatchSource === 'rpc'
                  ? { kind: 'unknown' }
                  : turnNotificationAudience(nextUserTurn.author),
            },
            dispatchSource,
            isRetired,
            accessPromise: executionAccessPromise,
            requestPromise,
            onExecutionDeferred: (wait) => {
              if (isActive() && !isRetired())
                this.forkExecutionEvidenceRetry(
                  sessionId,
                  nextUserTurn.id,
                  sessionDocVersion(sessionDoc),
                  wait === 'automation-admission'
                    ? AUTOMATION_ADMISSION_RETRY_MAX_MS
                    : EVIDENCE_RETRY_MAX_MS
                );
            },
            onAccessAllowed: async () => {
              ensureActive();
              this.interruptAccessRetry(sessionId);
              this.takeTurnSourceHint(sessionId, nextUserTurn.id);
              this.consumeStashedRpcTurn(sessionId, nextUserTurn.id);
              if (!ownerRecheckStarted) {
                this.fireOwnerAccessRecheck(sessionId, requesterUserId, localProjectId);
              }
            },
            onAccessDenied: async (access) => {
              ensureActive();
              // Definitive: the backend gave a real authorization answer.
              // Retrying will not change it, so fail the turn visibly.
              outcome = 'access-denied';
              this.interruptAccessRetry(sessionId);
              await this.markDispatchAccessDenied(
                sessionId,
                sessionDoc,
                nextUserTurn.id,
                access.reason
              );
            },
            onAccessIndeterminate: async () => {
              ensureActive();
              // Could not verify (network blip / backend unreachable /
              // auth-looking error). Leave the turn pending and let the retry
              // fiber re-enqueue once it reaches a definitive answer.
              outcome = 'access-indeterminate';
              this.forkAccessRetry(sessionId, sessionDoc, nextUserTurn.id, {
                requesterUserId,
                localProjectId,
              });
            },
          })
      );
    } catch (error) {
      if (!isActive()) {
        initialProbe?.complete();
        outcome = 'stale-lifecycle';
        return;
      }
      initialProbe?.fail(error);
      span.fail(error, { outcome: 'error' });
      throw error;
    } finally {
      initialProbe?.complete();
      span.end({ outcome });
    }
  }

  /**
   * P5/D11 background owner re-verification. An owner-allowed dispatch never
   * blocks on the backend, but the optimistic-allow snapshot must track real
   * backend verdicts: a confirmed online allow (re)writes it — the only source
   * of `verifiedAt` — and a definitive deny clears it, so the next dispatch
   * falls back to remote verification. `indeterminate` (offline / network
   * blip) writes nothing, preserving the snapshot write discipline: no online
   * verdict, no snapshot change. Fire-and-forget: a failed recheck just leaves
   * the snapshot as-is and never affects the already-dispatched turn.
   */
  private fireOwnerAccessRecheck(
    sessionId: SessionId,
    requesterUserId: string,
    localProjectId?: string
  ): void {
    const record = this.deps.recordOwnerAccessSnapshot;
    // The snapshot only ever represents "the current user owns this machine";
    // rechecks for foreign requesters must not touch it.
    if (this.deps.encryptedWorkspace || !record || requesterUserId !== this.deps.currentUserId) {
      return;
    }
    void (async () => {
      const verdict = await this.deps.canUseMachine({
        sessionId,
        requesterUserId,
        localProjectId,
        forceBackendVerification: true,
      });
      if (verdict.outcome === 'allowed') {
        await record('allowed');
      } else if (verdict.outcome === 'denied') {
        await record('denied');
      }
    })().catch((error: unknown) => {
      this.deps.logger.debug(
        `[${sessionId}] Background owner access recheck failed: ${formatErrorMessage(error)}`
      );
    });
  }

  /**
   * Maintain the member optimistic-allow cache from a backend verdict for a
   * requester who is not the machine owner. Only definitive verdicts write;
   * fire-and-forget like the owner recheck, so it never affects dispatch.
   */
  private recordMemberAccessVerdict(
    sessionId: SessionId,
    requesterUserId: string,
    localProjectId: string | undefined,
    verdict: Promise<MachineAccessVerification>
  ): void {
    const record = this.deps.recordMemberAccessSnapshot;
    if (
      this.deps.encryptedWorkspace ||
      !record ||
      !this.deps.currentUserId ||
      requesterUserId === this.deps.currentUserId
    ) {
      void verdict.catch(() => undefined);
      return;
    }
    void (async () => {
      const access = await verdict;
      if (access.outcome === 'indeterminate') return;
      await record({
        requesterUserId,
        ...(localProjectId ? { localProjectId } : {}),
        verdict: access.outcome,
      });
    })().catch((error: unknown) => {
      this.deps.logger.debug(
        `[${sessionId}] Failed to record member access verdict: ${formatErrorMessage(error)}`
      );
    });
  }

  private forkExecutionEvidenceRetry(
    sessionId: SessionId,
    turnId: string,
    version?: string,
    maxDelayMs = EVIDENCE_RETRY_MAX_MS
  ): void {
    this.interruptAccessRetry(sessionId);
    const previous = this.evidenceRetryAttempts.get(sessionId);
    const attempts = previous?.turnId === turnId ? Math.min(previous.attempts + 1, 16) : 0;
    this.evidenceRetryAttempts.set(sessionId, { turnId, attempts });
    if (!this.detachExecutionEvidence && this.deps.subscribeExecutionEvidence)
      this.detachExecutionEvidence = this.deps.subscribeExecutionEvidence((roomId) =>
        this.wakeExecutionEvidence(roomId)
      );
    const delay = Math.min(EVIDENCE_RETRY_FIRST_MS * 2 ** attempts, maxDelayMs);
    const program = Effect.sleep(delay).pipe(
      Effect.andThen(
        Effect.sync(() => {
          this.clearAccessFiberIf(sessionId, turnId);
          void this.enqueueSessionCheck(sessionId);
        })
      )
    );
    // Share the existing per-session admission-retry owner and its lifecycle
    // cancellation. Never wake the withdrawn Inbox in a tight release loop.
    this.accessFibers.set(sessionId, {
      turnId,
      fiber: Effect.runFork(program),
      evidence: true,
      ...(version !== undefined ? { version } : {}),
    });
  }

  /** Recheck waiting turns now instead of at their fallback timer. */
  private wakeExecutionEvidence(roomId?: string): void {
    for (const [sessionId, handle] of [...this.accessFibers]) {
      if (!handle.evidence) continue;
      if (roomId !== undefined && roomId !== getSessionRoomId(sessionId)) continue;
      this.interruptAccessRetry(sessionId);
      void this.enqueueSessionCheck(sessionId);
    }
  }

  /**
   * Fork a background verify-with-retry for a transient access failure on `turnId`.
   *
   * Writes NOTHING to the session doc: the turn stays `pending` (and therefore
   * dispatchable), so the message is never dropped and the web UI keeps showing
   * "Sending" until we either dispatch it or get a definitive deny. On CLI restart
   * the still-pending turn is simply re-picked.
   *
   * The backoff policy, jitter, per-attempt timeout, and auth escalation all live
   * in {@link verifyMachineAccessWithRetry} (declarative + TestClock-tested). This
   * fiber only wires its outcome back into the watcher:
   * - allowed → re-enqueue a normal dispatch check (verification now passes fast,
   *   and the inline path dispatches with fresh metadata),
   * - denied → mark the turn failed with a visible notice.
   * Interruption (supersession / unwatch / stop) just stops the fiber.
   *
   * Mirrors the forked-fiber lifecycle already used for turns in
   * `session-execution-service.ts` (Effect.runFork + Fiber.interrupt).
   */
  private forkAccessRetry(
    sessionId: SessionId,
    sessionDoc: SessionDocumentHandle,
    turnId: string,
    verifyArgs: { requesterUserId: string; localProjectId?: string }
  ): void {
    // A newer turn supersedes any stale retry for this session.
    this.interruptAccessRetry(sessionId);

    const program = verifyMachineAccessWithRetry({
      verify: () =>
        this.deps.canUseMachine({
          sessionId,
          requesterUserId: verifyArgs.requesterUserId,
          localProjectId: verifyArgs.localProjectId,
        }),
      onAuthEscalation: () => {
        this.deps.logger.error(
          `[${sessionId}] Access verification keeps failing with an auth error; escalating`
        );
        this.deps.onFatalAuthFailure?.(
          new Error(`Machine access verification keeps failing with an auth error (${sessionId})`)
        );
      },
    }).pipe(
      Effect.flatMap(() =>
        Effect.sync(() => {
          this.recordMemberAccessVerdict(
            sessionId,
            verifyArgs.requesterUserId,
            verifyArgs.localProjectId,
            Promise.resolve({ outcome: 'allowed' })
          );
          // Clear the handle BEFORE re-enqueuing so the re-check's dedup guard
          // passes and the inline path actually dispatches (no stall).
          this.clearAccessFiberIf(sessionId, turnId);
          void this.enqueueSessionCheck(sessionId);
        })
      ),
      Effect.catchTag('AccessDenied', (denied) =>
        Effect.promise(async () => {
          this.clearAccessFiberIf(sessionId, turnId);
          this.recordMemberAccessVerdict(
            sessionId,
            verifyArgs.requesterUserId,
            verifyArgs.localProjectId,
            Promise.resolve({ outcome: 'denied', reason: denied.reason })
          );
          await this.markDispatchAccessDenied(sessionId, sessionDoc, turnId, denied.reason).catch(
            (error: unknown) => {
              this.deps.logger.error(
                `[${sessionId}] Failed to mark turn failed after access denial: ${formatErrorMessage(error)}`
              );
            }
          );
        })
      )
    );

    this.deps.logger.debug(
      `[${sessionId}] Access verification indeterminate; keeping turn ${turnId} pending and retrying in the background`
    );
    const fiber = Effect.runFork(program);
    this.accessFibers.set(sessionId, { turnId, fiber });
  }

  /** Remove the access-retry handle for a session iff it still tracks `turnId`. */
  private clearAccessFiberIf(sessionId: SessionId, turnId: string): void {
    if (this.accessFibers.get(sessionId)?.turnId === turnId) {
      this.accessFibers.delete(sessionId);
    }
  }

  /** Interrupt and forget any running access-retry fiber for a session. */
  private interruptAccessRetry(sessionId: SessionId): void {
    const handle = this.accessFibers.get(sessionId);
    if (!handle) {
      return;
    }
    this.accessFibers.delete(sessionId);
    void Effect.runPromise(Fiber.interrupt(handle.fiber)).catch(() => {});
  }

  private getAccessDeniedMessage(reason: MachineAccessDenyReason): string {
    switch (reason) {
      case 'requester_not_member':
        return 'The requester is not a member of this workspace.';
      case 'machine_not_registered':
        return 'This machine is not registered for workspace access.';
      case 'not_visible':
        return 'This machine is private to its owner.';
      case 'project_not_shared':
        return 'This local project is not shared with the team.';
    }
    return 'Machine access was denied.';
  }

  private async markMessageQueueSignalChecked(
    sessionDoc: Awaited<ReturnType<LoroDocumentManager['getOrCreateSessionDoc']>>,
    meta: SessionMeta
  ): Promise<void> {
    const updatedAt = meta.messageQueueUpdatedAt ?? 0;
    if (updatedAt <= (meta.messageQueueCheckedAt ?? 0)) {
      return;
    }
    // Metadata can arrive before its control-document mutation. An empty local
    // queue is not evidence that this signal's content has arrived. Older writers
    // have no causal receipt: retain their activation until a versioned update,
    // archive or watcher shutdown, rather than silently stranding a late row.
    const receipt = meta.messageQueueUpdateVersion;
    if (
      !receipt ||
      receipt.updatedAt !== updatedAt ||
      !Array.isArray(receipt.frontiers) ||
      !sessionDoc.handle?.doc
    )
      return;
    const version = sessionDoc.handle.doc.version();
    if (!receipt.frontiers.every(({ peer, counter }) => (version.get(peer) ?? 0) > counter)) {
      return;
    }
    // A row that could not be promoted yet keeps the signal open, so the session
    // stays watched and a later change retries it instead of stranding it.
    if ((await sessionDoc.getMessageQueue()).length > 0) {
      return;
    }
    await this.deps.workspaceDocument.repo.upsertDocMeta(sessionDoc.roomId, {
      messageQueueCheckedAt: updatedAt,
    } satisfies Partial<SessionMeta>);
  }

  private async markDispatchAccessDenied(
    sessionId: SessionId,
    sessionDoc: Awaited<ReturnType<LoroDocumentManager['getOrCreateSessionDoc']>>,
    userTurnId: string,
    reason: MachineAccessDenyReason
  ): Promise<void> {
    const message = this.getAccessDeniedMessage(reason);
    this.deps.logger.warn(`[${sessionId}] Refusing dispatch: ${message}`);

    const meta = await sessionDoc.getMetaState();
    const authority = dispatchAuthority(meta, false);
    const backend = await createSessionBackend(sessionDoc, meta);
    const status = await settleSessionInput(this.deps.executionService, backend, sessionId, {
      inputId: userTurnId,
      status: 'failed',
    });
    this.consumeStashedRpcTurn(sessionId, userTurnId);
    if (!status) return;
    const patch = terminalDispatchPatch(
      await sessionDoc.getMetaState(),
      userTurnId,
      status,
      authority
    );
    if (patch) {
      await this.deps.workspaceDocument.repo.upsertDocMeta?.(getSessionRoomId(sessionId), patch);
      await setTurnIdle(sessionDoc, userTurnId);
    }
    await this.deps.executionService.acknowledgeSteerTurn(sessionId, userTurnId);
    if (status !== 'failed') return;

    // Surface the denial to the user. Without this the turn renders as
    // "Delivered" in the web UI (isSessionHistoryDelivered treats any non-pending
    // status as delivered), so a genuine denial would look like a successful send.
    await this.deps.recordChatFailure?.(sessionDoc, 'machine_access_denied', message);
  }

  /**
   * Cancel logic — thin I/O shell around {@link resolveSessionCancelAction}.
   */
  private async maybeHandleCancelRequest(
    sessionId: SessionId,
    lifecycleGeneration?: number
  ): Promise<void> {
    const isActive = () =>
      lifecycleGeneration === undefined ||
      (this.started && lifecycleGeneration === this.lifecycleGeneration);
    if (!isActive()) {
      return;
    }
    const sessionDoc = await this.deps.workspaceDocument.getOrCreateSessionDoc(sessionId);
    if (!isActive()) {
      return;
    }
    const meta = await sessionDoc.getMetaState();
    if (!isActive()) {
      return;
    }

    const cancelRequest =
      typeof meta?.lastCanceledTurn === 'string' &&
      isSessionCancelRequestMarker(meta.lastCanceledTurn)
        ? (await sessionDoc.getDocState())?.cancelRequest
        : undefined;
    if (!isActive()) return;
    const action = resolveSessionCancelAction(
      meta ?? undefined,
      this.cancelSeenTurn.get(sessionId),
      this.deps.machineId,
      cancelRequest
    );

    if (action.type === 'noop') {
      return;
    }

    if (!isActive()) {
      return;
    }
    const marker = meta!.lastCanceledTurn!;
    const result = await this.deps.executionService.cancelSession(
      {
        type: 'session/cancel',
        sessionId,
        machineId: this.deps.machineId,
        workspaceId: this.deps.workspaceId,
        turnId: action.turnId,
        cancelId: action.cancelId,
        ...(action.policy === 'interrupt' ? { pauseInbox: false } : {}),
      },
      { pendingInput: 'preserve', prePromptSession: 'discard' }
    );
    if (!isActive()) {
      return;
    }
    if (!result.success) throw new Error(result.error ?? 'Stop was not applied');
    // Producers can replace the pointer during cancellation. Acknowledge the
    // observed ID separately because Repo has no conditional metadata clear.
    // Remember stale requests locally without publishing a false Stop receipt.
    if (!result.stale) {
      await this.deps.workspaceDocument.repo.upsertDocMeta(getSessionRoomId(sessionId), {
        lastAppliedCancelRequest: marker,
      });
    }
    if (!isActive()) return;
    this.cancelSeenTurn.set(sessionId, marker);
    await this.reconcileSessionWatch(sessionId, 'cancel-processed', {
      lifecycleGeneration,
    });
  }

  private fallbackUserProfile(userId: string): SessionUserProfile {
    const email = buildMissingEmail('lody', userId);
    return {
      id: userId,
      name: email,
      email,
    };
  }

  private startUserResolution(
    sessionId: SessionId,
    userTurnId: string,
    requesterUserId: string
  ): {
    promise: Promise<SessionUserProfile>;
    getSettled: () => SessionUserProfile | undefined;
  } {
    let settled: SessionUserProfile | undefined;
    const promise = traceAsync(
      this.deps.logger,
      'dispatch.resolve_user',
      { sessionId, userTurnId },
      async () => await this.userResolver.resolve(requesterUserId)
    )
      .then((user) => {
        settled = user;
        return user;
      })
      .catch((error: unknown) => {
        const fallback = this.fallbackUserProfile(requesterUserId);
        settled = fallback;
        this.deps.logger.debug(
          `[${sessionId}] Falling back to synthetic user profile for ${requesterUserId}: ${formatErrorMessage(error)}`
        );
        return fallback;
      });
    return {
      promise,
      getSettled: () => settled,
    };
  }

  private shouldBlockForUserIdentity(meta: SessionMeta): boolean {
    return Boolean(meta.project || meta.parentSessionId);
  }

  private async resolveUserForRequest(args: {
    meta: SessionMeta;
    requesterUserId: string;
    userResolution: {
      promise: Promise<SessionUserProfile>;
      getSettled: () => SessionUserProfile | undefined;
    };
  }): Promise<SessionUserProfile> {
    if (this.shouldBlockForUserIdentity(args.meta)) {
      return await args.userResolution.promise;
    }
    return args.userResolution.getSettled() ?? this.fallbackUserProfile(args.requesterUserId);
  }

  private buildDispatchAcpSessionConfig(
    meta: SessionMeta,
    entry: SessionHistoryInput,
    launchConfig: SessionLaunchConfig | undefined,
    options: { readonly allowMetaResumeFallback: boolean }
  ): SessionChatRequestValidated['acpSessionConfig'] {
    const { inputBlocks, prompt } = this.resolveDispatchInput(entry);
    const agentConfigId = entry.inputConfig?.agentConfigId ?? meta.agentConfigId;
    const switchingAgent = isAgentIdentityDifferent({
      base: meta,
      candidate: entry.inputConfig,
    });
    const resume = switchingAgent
      ? undefined
      : this.deps.encryptedWorkspace
        ? options.allowMetaResumeFallback
          ? resolveDispatchAcpSessionId(meta)
          : undefined
        : options.allowMetaResumeFallback
          ? (entry.inputConfig?.resume ?? resolveDispatchAcpSessionId(meta))
          : entry.inputConfig?.resume;
    return {
      prompt,
      inputBlocks: inputBlocks.length > 0 ? inputBlocks : undefined,
      ...(agentConfigId ? { agentConfigId } : {}),
      cliType: entry.inputConfig?.cliType ?? meta.cliType,
      agentType: entry.inputConfig?.agentType ?? meta.agentType,
      customAcp: launchConfig?.customAcp,
      runtimeOverrides: launchConfig?.runtimeOverrides,
      magpieGatewayUrl: launchConfig?.magpieGatewayUrl,
      modeId: entry.inputConfig?.modeId,
      modelId: entry.inputConfig?.modelId,
      configOptionValues: entry.inputConfig?.configOptionValues,
      memory: entry.inputConfig?.memory,
      mcpServerIds: entry.inputConfig?.mcpServerIds ?? [],
      agentRoleId: entry.inputConfig?.agentRoleId,
      agentRoleRevision: entry.inputConfig?.agentRoleRevision,
      agentRoleSnapshot: entry.inputConfig?.agentRoleSnapshot,
      issuePRMentions: entry.inputConfig?.issuePRMentions,
      resume,
    };
  }

  private async buildChatRequestFromHistoryEntry(
    meta: SessionMeta,
    entry: SessionHistoryInput,
    launchConfig: SessionLaunchConfig | undefined,
    user: SessionUserProfile,
    requesterUserId?: string
  ): Promise<SessionChatRequestValidated> {
    return {
      type: 'session/chat',
      sessionId: meta.id,
      machineId: this.deps.machineId,
      workspaceId: this.deps.workspaceId,
      project: meta.project,
      acpSessionConfig: this.buildDispatchAcpSessionConfig(meta, entry, launchConfig, {
        allowMetaResumeFallback: true,
      }),
      userTurnId: entry.id,
      userId: requesterUserId ?? entry.userId ?? meta.userId,
      userName: user.name,
      userEmail: user.email,
    };
  }

  private async buildCreateRequestFromHistoryEntry(
    meta: SessionMeta,
    entry: SessionHistoryInput,
    launchConfig: SessionLaunchConfig | undefined,
    user: SessionUserProfile,
    requesterUserId?: string
  ): Promise<SessionCreateRequestValidated> {
    return {
      type: 'session/create',
      sessionId: meta.id,
      machineId: this.deps.machineId,
      workspaceId: this.deps.workspaceId,
      project: meta.project,
      meta: meta.fromFeedbackPostId
        ? {
            fromFeedbackPostId: meta.fromFeedbackPostId,
          }
        : undefined,
      acpSessionConfig: this.buildDispatchAcpSessionConfig(meta, entry, launchConfig, {
        allowMetaResumeFallback: false,
      }),
      worktreeSetup: launchConfig?.worktreeSetup,
      worktreeCleanup: launchConfig?.worktreeCleanup,
      env: launchConfig?.env,
      userTurnId: entry.id,
      userId: requesterUserId ?? entry.userId ?? meta.userId,
      userName: user.name,
      userEmail: user.email,
      parentSessionId: meta.parentSessionId,
    };
  }

  private async resolveSessionLaunchConfig(
    meta: SessionMeta,
    agentConfigIdOverride?: AgentConfigId
  ): Promise<SessionLaunchConfig | undefined> {
    return (
      await resolveSessionLaunchConfig({
        workspaceDocument: this.deps.workspaceDocument,
        machineId: this.deps.machineId,
        sessionId: meta.id,
        sessionMeta: meta,
        agentConfigIdOverride,
        logger: this.deps.logger,
      })
    ).config;
  }

  private resolveDispatchInput(entry: SessionHistoryInput): {
    inputBlocks: ReturnType<typeof resolveDispatchTurnInput>['inputBlocks'];
    prompt: string;
  } {
    return resolveDispatchTurnInput(entry, { signedInputOnly: this.deps.encryptedWorkspace });
  }

  private buildQueuedMessageEntry(
    queuedItem: Awaited<ReturnType<SessionBackend['getMessageQueue']>>[number],
    meta: SessionMeta,
    queuedTurnId: string,
    timestamp = new Date(getServerNow()).toISOString()
  ): SessionHistoryInput | null {
    const inputBlocks = normalizeSessionInputBlocks(
      queuedItem.acpSessionConfig?.inputBlocks,
      queuedItem.acpSessionConfig?.prompt ?? queuedItem.task
    );
    const switchingAgent = isAgentIdentityDifferent({
      base: meta,
      candidate: queuedItem.acpSessionConfig,
    });
    const inputConfig = buildSessionTurnInputConfig({
      inputBlocks,
      prompt:
        queuedItem.acpSessionConfig?.prompt ?? extractPromptPreviewFromInputBlocks(inputBlocks),
      ...(queuedItem.acpSessionConfig?.agentConfigId
        ? { agentConfigId: queuedItem.acpSessionConfig.agentConfigId }
        : {}),
      cliType: queuedItem.acpSessionConfig?.cliType ?? meta.cliType,
      agentType: queuedItem.acpSessionConfig?.agentType ?? meta.agentType,
      modeId: queuedItem.acpSessionConfig?.modeId,
      modelId: queuedItem.acpSessionConfig?.modelId,
      configOptionValues: isConfigOptionValueRecord(queuedItem.acpSessionConfig?.configOptionValues)
        ? queuedItem.acpSessionConfig.configOptionValues
        : undefined,
      memory:
        queuedItem.acpSessionConfig?.memory === undefined
          ? undefined
          : MemoryBindingSchema.parse(queuedItem.acpSessionConfig.memory),
      mcpServerIds: normalizeMcpServerIdSelection(queuedItem.acpSessionConfig?.mcpServerIds) ?? [],
      agentRoleId: queuedItem.acpSessionConfig?.agentRoleId,
      agentRoleRevision: queuedItem.acpSessionConfig?.agentRoleRevision,
      agentRoleSnapshot: normalizeSessionTurnInputConfig(queuedItem.acpSessionConfig)
        ?.agentRoleSnapshot,
      issuePRMentions: queuedItem.acpSessionConfig?.issuePRMentions,
      resume: switchingAgent ? undefined : resolveResumableAcpSessionId(meta),
    });
    const automation = normalizeSessionTurnInputConfig(
      queuedItem.acpSessionConfig
    )?._lodyAutomation;
    /** Preserve queued external author on promotion; automation turns stay system-authored. */
    const queuedAuthor = readMessageAuthor(queuedItem.author);
    const pendingEntry = buildPendingUserHistoryEntry({
      userId: queuedItem.userId ?? meta.userId,
      userName: queuedItem.userId ? queuedItem.userName : undefined,
      inputBlocks,
      timestamp,
      inputConfig: { ...inputConfig, ...(automation ? { _lodyAutomation: automation } : {}) },
    });
    return pendingEntry
      ? {
          ...pendingEntry,
          id: queuedTurnId,
          ...(automation
            ? { author: { v: 1 as const, kind: 'system' as const } }
            : queuedAuthor
              ? { author: queuedAuthor }
              : {}),
          ...(this.deps.encryptedWorkspace ? { queuedInput: true as const } : {}),
          // The author's signed intent covers this content without the `resume` added above.
          ...(this.deps.encryptedWorkspace && queuedItem.e2eeIntent
            ? {
                e2eeIntent: queuedItem.e2eeIntent,
                ...(queuedItem.derivedFrom
                  ? {
                      derivedFrom: {
                        sessionId: queuedItem.derivedFrom.sessionId,
                        userTurnId: queuedItem.derivedFrom.userTurnId,
                      },
                    }
                  : {}),
              }
            : {}),
        }
      : null;
  }

  /**
   * Repair queue promotions interrupted between their history, activation, and
   * queue writes. The ledger is metadata-sized, so this recovery does not scan
   * the conversation body; each history lookup is for one recorded turn only.
   */
  private async recoverIncompleteQueuePromotions(
    sessionDoc: SessionDocumentHandle,
    meta: SessionMeta
  ): Promise<void> {
    const releaseQueueMutation = this.deps.executionService.tryAcquireSessionRewriteConflictLease(
      meta.id
    );
    if (!releaseQueueMutation) return;
    try {
      const backend = await createSessionBackend(sessionDoc, meta);
      const currentMeta = await backend.getMetaState();
      const ledger = currentMeta?.queuePromotionLedger;
      if (!ledger) return;
      const pending = Object.entries(ledger).filter(
        ([, record]) => record.state !== 'queue_consumed'
      );
      if (pending.length === 0) return;

      for (const [operationId] of pending) {
        const record = await backend.getQueuePromotionRecord(operationId);
        if (!record || record.state === 'queue_consumed') continue;
        // A promotion carried in by a workspace import never runs here.
        if (
          isImportFencedQueueItem(currentMeta, this.deps.workspaceId, {
            $cid: record.queueCid,
            userTurnId: record.userTurnId,
          })
        )
          continue;

        // A previous receipt may have consumed the head. Re-read both the row
        // and the head for every operation so a later receipt can recover in
        // queue order during this same watcher check.
        const [queue, readyHead] = await Promise.all([
          backend.getMessageQueue(),
          backend.peekReadyMessageQueue(),
        ]);
        const queuedItem = queue.find((item) => item.$cid === record.queueCid);
        const read = await backend.readTurn(record.userTurnId);
        const existingEntry =
          read.state === 'ready' && read.turn.role === 'user'
            ? (read.turn as SessionHistoryInput)
            : undefined;

        const canceled = this.deps.executionService.isInboxInputCanceled?.(
          meta.id,
          record.userTurnId
        );
        if (queuedItem?.paused || canceled) {
          if (queuedItem && !queuedItem.paused && queuedInputId(queuedItem) === record.userTurnId)
            await sessionDoc.pauseMessageQueueItems([queuedItem.$cid]);
          // Stop can arrive between history acceptance and queue removal.
          // Close the old input, retaining the draft for an explicit new send.
          if (existingEntry)
            await backend.applyHistoryAction({
              kind: 'user-status',
              turnId: record.userTurnId,
              status: 'canceled',
              onlyAwaitingStart: true,
            });
          await backend.setQueuePromotionRecord(operationId, {
            ...record,
            state: 'queue_consumed',
            updatedAt: Date.now(),
          });
          continue;
        }

        const latestMeta = await backend.getMetaState();
        if (!latestMeta) continue;

        if (
          existingEntry &&
          this.hasQueuedTurnSettled(latestMeta, record.userTurnId, [existingEntry])
        ) {
          // Terminal history is stronger evidence than an incomplete receipt.
          // Retire the row without publishing a stale activation over newer work.
          if (queuedItem) await backend.removeMessageQueueItem(queuedItem.$cid);
          await backend.setQueuePromotionRecord(operationId, {
            ...record,
            state: 'queue_consumed',
            updatedAt: Date.now(),
          });
          continue;
        }

        if (!queuedItem) {
          // The queue write may have succeeded before the final receipt. If the
          // durable user row exists, repair activation only while no newer
          // pending activation owns the metadata pointer.
          if (!existingEntry) continue;

          const pendingActivation = getPendingUserTurnActivationId(latestMeta);
          if (pendingActivation && pendingActivation !== record.userTurnId) continue;

          const alreadyPublished =
            latestMeta.latestUserMsgId === record.userTurnId ||
            latestMeta.processingUserMsgId === record.userTurnId;
          if (!alreadyPublished) {
            // Close the read/write window as much as the metadata API permits.
            // A newer activation observed here must never be overwritten by a
            // recovery replay of an older queue promotion.
            const beforePublish = await backend.getMetaState();
            if (!beforePublish) continue;
            const currentPending = getPendingUserTurnActivationId(beforePublish);
            if (currentPending && currentPending !== record.userTurnId) continue;
            await backend.publishUserTurnActivation(record.userTurnId);
          }
          await backend.setQueuePromotionRecord(operationId, {
            ...record,
            state: 'activation_published',
            updatedAt: Date.now(),
          });
          await backend.setQueuePromotionRecord(operationId, {
            ...record,
            state: 'queue_consumed',
            updatedAt: Date.now(),
          });
          continue;
        }

        // Preserve queue order and the editing lease during recovery. A row that
        // is not currently dispatchable will be handled by the normal watcher.
        if (!readyHead || readyHead.$cid !== queuedItem.$cid) continue;
        if (backend.getQueueOperationId(queuedItem) !== operationId) continue;

        const pendingActivation = getPendingUserTurnActivationId(latestMeta);
        if (pendingActivation && pendingActivation !== record.userTurnId) {
          // If activation was already published, the queue row can be retired
          // without replaying it over the newer pointer. Otherwise leave the
          // receipt open until normal history dispatch settles the turn.
          if (record.state === 'activation_published') {
            await backend.removeMessageQueueItem(queuedItem.$cid);
            await backend.setQueuePromotionRecord(operationId, {
              ...record,
              state: 'queue_consumed',
              updatedAt: Date.now(),
            });
          }
          continue;
        }

        const entry =
          existingEntry ?? this.buildQueuedMessageEntry(queuedItem, latestMeta, record.userTurnId);
        if (!entry) continue;
        await backend.promoteQueuedTurn({
          item: queuedItem,
          entry,
          operationId,
          existingEntry,
        });
      }
    } finally {
      releaseQueueMutation();
    }
  }

  /**
   * Peek a ready message from the session's message queue and promote it into
   * a history entry. This handles the case where the web client enqueues messages
   * via the message queue API instead of writing directly to the session history.
   *
   * Remove its queue row only after history and activation accept it. This I/O operation
   * lives in the watcher rather than in
   * the pure turn-finding logic.
   */
  private async promoteNextQueuedMessage(
    sessionDoc: SessionDocumentHandle,
    meta: SessionMeta,
    isActive: () => boolean = () => true
  ): Promise<SessionHistoryInput | null> {
    const { executionService } = this.deps;
    const backend = await createSessionBackend(sessionDoc, meta);
    let candidate = await backend.peekReadyMessageQueue();
    if (!isActive()) return null;
    const canceled = (id: string) => executionService.isInboxInputCanceled?.(meta.id, id) ?? false;
    if (candidate && canceled(queuedInputId(candidate))) {
      const release = executionService.tryAcquireSessionRewriteConflictLease(meta.id);
      if (!release) return null;
      try {
        await pauseQueuedDrafts(sessionDoc, canceled);
      } finally {
        release();
      }
      candidate = await backend.peekReadyMessageQueue();
    }
    if (
      !isActive() ||
      !candidate ||
      isImportFencedQueueItem(meta, this.deps.workspaceId, candidate)
    )
      return null;

    // Index repair can stall indefinitely. Stop and settlement need the same
    // lease, so observe first and validate the live head under the lease.
    const queuedTurnId = queuedInputId(candidate);
    const operationId = backend.getQueueOperationId(candidate);
    const selection = await backend.readDispatchSelection(
      [queuedTurnId],
      (entries) => findLastHistoryEntry(entries, queuedTurnId)?.id
    );
    if (!isActive()) return null;
    const releaseQueueMutation = executionService.tryAcquireSessionRewriteConflictLease(meta.id);
    if (!releaseQueueMutation) return null;
    try {
      // The same draft can have settled or arrived while we were selecting.
      // A primary read can veto the snapshot without consulting either index.
      const [queuedItem, current] = await Promise.all([
        backend.peekReadyMessageQueue(),
        backend.readTurn(queuedTurnId),
      ]);
      if (
        !isActive() ||
        !queuedItem ||
        queuedItem.$cid !== candidate.$cid ||
        queuedInputId(queuedItem) !== queuedTurnId ||
        backend.getQueueOperationId(queuedItem) !== operationId ||
        canceled(queuedTurnId)
      )
        return null;
      const history = selection.history;
      const existingSummary = findLastHistoryEntry(history, queuedTurnId);
      let existing: SessionHistoryInput | undefined;
      if (existingSummary) {
        const read = selection.turn;
        if (
          read?.state !== 'ready' ||
          !sameDispatchEntry(existingSummary, read.turn) ||
          current.state !== 'ready' ||
          !sameDispatchEntry(existingSummary, current.turn)
        )
          return null;
        existing = {
          ...read.turn,
          inputConfig: normalizeSessionTurnInputConfig(read.turn.inputConfig),
        } as SessionHistoryInput;
      } else if (current.state !== 'missing') return null;
      if (existing) {
        if (existing.role === 'user' && isActivationAwaitingHistory(history, queuedTurnId)) {
          const currentMeta = await backend.getMetaState();
          if (!currentMeta) return null;
          if (!this.hasQueuedTurnSettled(currentMeta, queuedTurnId, history)) {
            // History may have committed before activation publication failed. Do not
            // discard the retry record until the missing second write succeeds.
            const pending = getPendingUserTurnActivationId(currentMeta);
            if (pending && pending !== queuedTurnId) return null;
            const promoted = await backend.promoteQueuedTurn({
              item: queuedItem,
              entry: existing,
              operationId,
              existingEntry: existing,
            });
            return promoted.entry;
          }
        }
        await backend.removeMessageQueueItem(queuedItem.$cid);
        await backend.setQueuePromotionRecord(operationId, {
          queueCid: queuedItem.$cid,
          userTurnId: queuedTurnId,
          state: 'queue_consumed',
          updatedAt: Date.now(),
        });
        this.deps.logger.debug(
          `[${meta.id}] Dropping already-promoted queued message ${queuedItem.$cid}`
        );
        return null;
      }

      // Renderer steering appends this turn and removes the queue row on another
      // replica. Execution may have seen the steer before either write syncs here.
      const currentMeta = await backend.getMetaState();
      if (!currentMeta) return null;
      const steerStatus = currentMeta.steerTurnStatuses?.[queuedTurnId];
      // Settled evidence outranks a refused steer: recovery writes its tombstone
      // before clearing the steer status, and a hold would then never end.
      if (
        (steerStatus !== undefined && steerStatus !== 'pending') ||
        this.deps.executionService.getActiveUserTurnId?.(meta.id) === queuedTurnId ||
        this.hasQueuedTurnSettled(currentMeta, queuedTurnId, history)
      ) {
        await backend.removeMessageQueueItem(queuedItem.$cid);
        this.deps.logger.debug(
          `[${meta.id}] Dropping queued message ${queuedItem.$cid} already owned by execution`
        );
        return null;
      }
      if (steerStatus === 'pending') {
        // A refused steer still owes an ordinary run through its own history row.
        this.deps.logger.debug(
          `[${meta.id}] Holding queued message ${queuedItem.$cid} for refused steer history`
        );
        return null;
      }

      const entry = this.buildQueuedMessageEntry(queuedItem, meta, queuedTurnId);
      if (!entry) {
        this.deps.logger.debug(`[${meta.id}] Retaining invalid queued message ${queuedItem.$cid}`);
        return null;
      }

      const promoted = await backend.promoteQueuedTurn({
        item: queuedItem,
        entry,
        operationId,
        existingEntry: existing,
      });
      // Match the history dispatch projection: Loro omits undefined fields,
      // while the in-memory queue builder can still own those properties.
      return {
        ...promoted.entry,
        inputConfig: normalizeSessionTurnInputConfig(promoted.entry.inputConfig),
      };
    } finally {
      releaseQueueMutation();
    }
  }

  /** Durable evidence that this turn ran or must never run again. */
  private hasQueuedTurnSettled(
    meta: SessionMeta,
    turnId: string,
    history: SessionDispatchEntry[]
  ): boolean {
    return (
      meta.lastHandledUserMsgId === turnId ||
      meta.settledActivationUserMsgId === turnId ||
      isMissingHistoryUserTurn(meta, turnId) ||
      this.deps.executionService.getTerminalUserTurnStatusWithoutEntry?.(meta.id, turnId) !==
        undefined ||
      history.some(
        (entry) =>
          entry.role === 'user' && entry.id === turnId && isTerminalInputStatus(entry.status)
      ) ||
      history.some(
        (entry) =>
          entry.role === 'assistant' &&
          entry.userTurnId === turnId &&
          typeof entry.endedAt === 'number'
      )
    );
  }

  /** Maximum time (ms) to wait for a pending user-turn pointer to appear in history. */
  private static readonly HISTORY_SYNC_WAIT_TIMEOUT_MS = 5 * 60_000;
  private static readonly HISTORY_SYNC_PROGRESS_LOG_MS = 30_000;
  private static readonly HISTORY_RECONNECT_JITTER_MIN_MS = 500;
  private static readonly HISTORY_RECONNECT_JITTER_MAX_MS = 1_500;
  private static readonly HISTORY_RECONNECT_BASE_DELAY_MS = 1_000;
  private static readonly HISTORY_RECONNECT_MAX_DELAY_MS = 15_000;
  /**
   * One macrotask yield. `setImmediate` runs after the timer phase, so a queued
   * check gives pending timers (Loro heartbeat, event-loop lag monitor, other
   * sessions' waits) a turn before the next history read.
   */
  private static yieldToEventLoop(): Promise<void> {
    return new Promise((resolve) => {
      setImmediate(resolve);
    });
  }

  private static setUnrefTimeout(
    callback: () => void,
    delayMs: number
  ): ReturnType<typeof setTimeout> {
    const timer = setTimeout(callback, delayMs);
    if (typeof timer === 'object' && 'unref' in timer) {
      timer.unref();
    }
    return timer;
  }

  private static sleep(delayMs: number): Promise<void> {
    return new Promise((resolve) => {
      SessionDispatchWatcher.setUnrefTimeout(resolve, delayMs);
    });
  }

  private static getReconnectJitterMs(): number {
    const min = SessionDispatchWatcher.HISTORY_RECONNECT_JITTER_MIN_MS;
    const max = SessionDispatchWatcher.HISTORY_RECONNECT_JITTER_MAX_MS;
    return min + Math.floor(Math.random() * (max - min + 1));
  }

  /**
   * Try to find a dispatchable turn with a two-phase strategy:
   *
   * 1. **Immediate**: check local history and message queue.
   * 2. **Pending meta wait**: if meta explicitly points at an unhandled user
   *    turn, keep the history room joined and wait up to 5 minutes. This covers
   *    the case where MetaDoc sync races ahead of the SessionDoc history CRDT.
   * Sessions without an explicit pointer do not wait: metadata and RPC are the
   * activation index and will enqueue a fresh check when work arrives.
   */
  private async findOrAwaitDispatchableTurn(
    sessionId: SessionId,
    sessionDoc: Awaited<ReturnType<LoroDocumentManager['getOrCreateSessionDoc']>>,
    meta: SessionMeta,
    lifecycleGeneration?: number
  ): Promise<SessionHistoryInput | null> {
    const isActive = () => this.isLifecycleActive(lifecycleGeneration);
    // Phase 1: check immediately with whatever data we have locally
    // (history → queue → RPC stash).
    const { turn, history } = await this.checkHistoryAndQueue(
      sessionDoc,
      meta,
      lifecycleGeneration
    );
    if (!isActive()) {
      return null;
    }
    if (turn) {
      return turn;
    }

    const pendingUserTurnId = getPendingUserTurnActivationId(meta);
    if (!pendingUserTurnId) {
      return null;
    }
    // Phase 2 is a wait for HISTORY, so it is only meaningful while history can
    // still explain the pointer. If the entry is already here and terminal, the
    // check above just judged it and declined: waiting cannot change that, and
    // the recovery that follows would accuse a turn that already ran. Settling
    // the pointer instead keeps that path for genuinely undelivered turns.
    if (!isActivationAwaitingHistory(history, pendingUserTurnId)) {
      if (await this.settleTerminalActivation(sessionId, pendingUserTurnId)) {
        return null;
      }
    }
    if (this.deps.executionService.pendingTurnInputIds?.(sessionId)?.has(pendingUserTurnId))
      return null;
    return await this.waitForPendingUserTurnHistorySync(
      sessionId,
      sessionDoc,
      meta,
      lifecycleGeneration
    );
  }

  /**
   * Retire an activation whose turn is already terminal in history.
   *
   * Records the settlement in its own slot rather than rewriting the pointers.
   * `latestUserMsgId` is producer-owned and there is no CAS against a Loro LWW
   * map, so a send published between this read and this write would otherwise be
   * overwritten — and a fresh turn whose entry has not synced yet would lose its
   * activation entirely, going unwatched and silently unrun. `settledActivationUserMsgId`
   * suppresses only a matching pointer, and the turn it names is already
   * terminal, so a later settlement may replace it freely — unlike
   * missing-history acknowledgement IDs, whose eviction would revive pending turns.
   *
   * `processingUserMsgId` is different: it is execution-owned, dispatch is
   * serialized per session, and we only reach here with no active turn, so
   * clearing a slot whose turn is verifiably terminal is safe and repairs a
   * crashed-mid-turn leftover.
   *
   * Returns whether the session is now settled. A patch that retires THIS
   * activation while a different one survives must report false, or the caller
   * short-circuits into missing-history recovery and accuses that survivor of
   * never being delivered.
   */
  private async settleTerminalActivation(
    sessionId: SessionId,
    terminalUserTurnId: string
  ): Promise<boolean> {
    const roomId = getSessionRoomId(sessionId);
    const record = await this.deps.workspaceDocument.repo.getDocMeta(roomId);
    const meta = isLoroRepoDocDeleted(record)
      ? undefined
      : (record?.meta as SessionMeta | undefined);
    if (!meta) {
      return false;
    }
    const clearsProcessing = meta.processingUserMsgId === terminalUserTurnId;
    const retiresLatest = meta.latestUserMsgId === terminalUserTurnId;
    const patch: Partial<SessionMeta> = {
      ...(clearsProcessing ? { processingUserMsgId: undefined } : {}),
      ...(retiresLatest ? { settledActivationUserMsgId: terminalUserTurnId } : {}),
    };
    if (!clearsProcessing && !retiresLatest) {
      return false;
    }
    this.deps.logger.debug(
      `[${sessionId}] Settling stale activation ${terminalUserTurnId}; its history entry is already terminal`
    );
    await this.deps.workspaceDocument.repo.upsertDocMeta?.(roomId, patch);
    return !hasPendingUserTurnActivation({ ...meta, ...patch });
  }

  /**
   * Metadata already points at a user turn, but the turn is not visible in the
   * session history yet. Keep the history room joined for one bounded window
   * instead of repeatedly unloading/reopening the document.
   *
   * Intentionally does NOT mutate `session.status`. Changing status to
   * `initializing` here creates misleading durable activity for legacy readers;
   * live UI should rely on ephemeral presence for "Working/Thinking".
   */
  private async waitForPendingUserTurnHistorySync(
    sessionId: SessionId,
    sessionDoc: SessionDocumentHandle,
    meta: SessionMeta,
    lifecycleGeneration?: number
  ): Promise<SessionHistoryInput | null> {
    const isActive = () => this.isLifecycleActive(lifecycleGeneration);
    if (!isActive()) {
      return null;
    }
    const pendingUserTurnId = getPendingUserTurnActivationId(meta);
    this.deps.logger.debug(
      `[${sessionId}] Pending user turn ${
        pendingUserTurnId ?? 'unknown'
      } has no history entry yet; waiting up to ${
        SessionDispatchWatcher.HISTORY_SYNC_WAIT_TIMEOUT_MS / 1000
      }s for history CRDT sync`
    );

    return await new Promise<SessionHistoryInput | null>((resolve) => {
      let settled = false;
      let currentMeta = meta;
      let checkRunning = false;
      let checkRequested = false;
      let exitWhenCheckIsEmpty = false;
      let reconnectAttempts = 0;
      let reconnectInFlight = false;
      let unsubscribeMirror: (() => void) | undefined;
      let unsubscribeStatus: (() => void) | undefined;
      let unsubscribeRpcOffers: (() => void) | undefined;
      let unsubscribeLifecycle: (() => void) | undefined;
      let progressTimer: ReturnType<typeof setInterval> | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let roostCatchUpTimer: ReturnType<typeof setTimeout> | null = null;
      const roostCatchUpAbort = new AbortController();
      const waitStartedAt = Date.now();

      const finish = (turn: SessionHistoryInput | null) => {
        if (settled) {
          return;
        }
        settled = true;
        roostCatchUpAbort.abort();
        if (roostCatchUpTimer) {
          clearTimeout(roostCatchUpTimer);
          roostCatchUpTimer = null;
        }
        if (timer) {
          clearTimeout(timer);
        }
        if (progressTimer) {
          clearInterval(progressTimer);
        }
        unsubscribeMirror?.();
        unsubscribeStatus?.();
        unsubscribeRpcOffers?.();
        unsubscribeLifecycle?.();
        resolve(turn);
      };

      unsubscribeLifecycle = this.subscribeToLifecycleCancel(lifecycleGeneration, () => {
        finish(null);
      });
      if (settled) {
        return;
      }

      // Mirror updates, RPC offers, and sync completion can arrive together.
      // Serialize their checks because queue promotion mutates the session doc.
      const requestTurnCheck = () => {
        if (settled || !isActive()) {
          finish(null);
          return;
        }
        checkRequested = true;
        if (checkRunning) {
          return;
        }
        checkRunning = true;
        void (async () => {
          try {
            while (checkRequested) {
              checkRequested = false;
              const { turn } = await this.checkHistoryAndQueue(
                sessionDoc,
                currentMeta,
                lifecycleGeneration
              );
              if (settled || !isActive()) {
                finish(null);
                return;
              }
              if (turn) {
                this.deps.logger.debug(
                  `[${sessionId}] Found dispatchable turn while waiting for history CRDT sync`
                );
                finish(turn);
                return;
              }
            }
            if (exitWhenCheckIsEmpty && !settled) {
              finish(null);
            }
          } catch (error) {
            this.deps.logger.debug(
              `[${sessionId}] Error checking history during history sync wait: ${formatErrorMessage(
                error
              )}`
            );
          } finally {
            checkRunning = false;
            if (checkRequested && !settled) {
              requestTurnCheck();
            }
          }
        })();
      };

      // A pending user-turn pointer means the payload SHOULD arrive; a dead
      // room subscription must therefore keep retrying for the whole wait
      // window (capped exponential backoff + jitter), not give up after one
      // attempt — a single early rejoin used to race the web client's
      // background stream creation and lose.
      const scheduleReconnect = (reason: string) => {
        if (settled || reconnectInFlight || !isActive()) {
          if (!isActive()) {
            finish(null);
          }
          return;
        }
        reconnectInFlight = true;
        void (async () => {
          // First attempt keeps the original jitter-only delay; later attempts
          // back off exponentially up to the cap.
          const backoffMs =
            reconnectAttempts === 0
              ? 0
              : Math.min(
                  SessionDispatchWatcher.HISTORY_RECONNECT_BASE_DELAY_MS *
                    2 ** (reconnectAttempts - 1),
                  SessionDispatchWatcher.HISTORY_RECONNECT_MAX_DELAY_MS
                );
          const delayMs = backoffMs + SessionDispatchWatcher.getReconnectJitterMs();
          reconnectAttempts += 1;
          this.deps.logger.debug(
            `[${sessionId}] Session history room ${reason}; rejoin attempt ${reconnectAttempts} in ${delayMs}ms`
          );
          await SessionDispatchWatcher.sleep(delayMs);
          if (settled || !isActive()) {
            reconnectInFlight = false;
            if (!isActive()) {
              finish(null);
            }
            return;
          }
          try {
            await sessionDoc.rejoinDocRoom();
          } catch (error) {
            this.deps.logger.debug(
              `[${sessionId}] Session history room rejoin failed: ${formatErrorMessage(error)}`
            );
          }
          reconnectInFlight = false;
          if (!isActive()) {
            finish(null);
            return;
          }
          requestTurnCheck();
          if (settled) {
            return;
          }
          const status = sessionDoc.getDocRoomStatus();
          if (!status || status === 'disconnected' || status === 'error') {
            scheduleReconnect('is still not connected');
          }
        })();
      };

      const handleRoomStatus = (status: RepoTransportRoomStatus | undefined) => {
        if (settled || !isActive() || !status) {
          if (!isActive()) {
            finish(null);
          }
          return;
        }
        if (status === 'disconnected' || status === 'error') {
          scheduleReconnect(status);
        }
      };

      timer = SessionDispatchWatcher.setUnrefTimeout(() => {
        this.deps.logger.warn(
          `[${sessionId}] User turn ${pendingUserTurnId ?? 'unknown'} did not arrive in history after ${
            SessionDispatchWatcher.HISTORY_SYNC_WAIT_TIMEOUT_MS / 1000
          }s; entering dispatch recovery`
        );
        finish(null);
      }, SessionDispatchWatcher.HISTORY_SYNC_WAIT_TIMEOUT_MS);
      progressTimer = setInterval(() => {
        if (settled || !isActive()) {
          if (!isActive()) {
            finish(null);
          }
          return;
        }
        this.deps.logger.warn(
          `[${sessionId}] Still waiting for pending user turn history sync (pendingUserMsgId=${
            pendingUserTurnId ?? 'unknown'
          } elapsed=${Date.now() - waitStartedAt}ms docRoom=${
            sessionDoc.getDocRoomStatus() ?? 'unknown'
          })`
        );
      }, SessionDispatchWatcher.HISTORY_SYNC_PROGRESS_LOG_MS);
      progressTimer.unref?.();

      if (!isActive()) {
        finish(null);
        return;
      }

      // Subscribe before starting Doc Room synchronization. An RPC offer that
      // arrives during join retries is a complete turn source and must preempt
      // the CRDT wait without bypassing the serialized dispatch chain.
      unsubscribeRpcOffers = this.subscribeToRpcTurnOffers(sessionId, requestTurnCheck);
      unsubscribeMirror = subscribeSessionChanges(sessionDoc, requestTurnCheck);
      if (!unsubscribeMirror) {
        this.deps.logger.debug(
          `[${sessionId}] Session mirror is unavailable during history sync wait`
        );
      }

      unsubscribeStatus = sessionDoc.onDocRoomStatusChange(handleRoomStatus);
      const currentStatus = sessionDoc.getDocRoomStatus();
      if (currentStatus) {
        handleRoomStatus(currentStatus);
      } else {
        scheduleReconnect('has no active subscription');
      }

      // Close the check-to-subscribe race, then let CRDT readiness feed the
      // same coordinator. The recovery timeout covers this entire preflight;
      // neither join retries nor waitUntilSynced extend it.
      let roostCatchUpAttempt = 0;
      const scheduleRoostCatchUp = (delayMs: number) => {
        if (
          settled ||
          !isActive() ||
          roostCatchUpAbort.signal.aborted ||
          sessionDoc.historyBackend !== 'roost' ||
          !sessionDoc.syncRoostHistory
        ) {
          return;
        }
        if (roostCatchUpTimer) clearTimeout(roostCatchUpTimer);
        roostCatchUpTimer = SessionDispatchWatcher.setUnrefTimeout(() => {
          roostCatchUpTimer = null;
          if (settled || !isActive() || roostCatchUpAbort.signal.aborted) return;
          void sessionDoc
            .syncRoostHistory?.({ timeoutMs: 2_000, signal: roostCatchUpAbort.signal })
            .catch(() => false)
            .finally(() => {
              if (settled || !isActive() || roostCatchUpAbort.signal.aborted) return;
              requestTurnCheck();
              const rawDelay = Math.min(2_000, 100 * 2 ** Math.min(roostCatchUpAttempt, 8));
              roostCatchUpAttempt += 1;
              scheduleRoostCatchUp(rawDelay + Math.floor(Math.random() * Math.min(250, rawDelay)));
            });
        }, delayMs);
      };
      if (sessionDoc.historyBackend === 'roost') {
        sessionDoc.wakeRoostHistory?.();
        scheduleRoostCatchUp(0);
      }
      requestTurnCheck();
      void (async () => {
        try {
          await sessionDoc.ensureDocRoomJoined();
        } catch (error) {
          this.deps.logger.debug(
            `[${sessionId}] Failed to ensure session history room is joined before waiting: ${formatErrorMessage(
              error
            )}`
          );
        }
        if (settled || !isActive()) {
          if (!isActive()) {
            finish(null);
          }
          return;
        }

        await sessionDoc.waitUntilSynced();
        if (settled || !isActive()) {
          if (!isActive()) {
            finish(null);
          }
          return;
        }

        // The input meta can come from a workspace projection that lags the
        // session doc. Refresh it only after initial sync, then perform one
        // final serialized source check before honoring a cleared pointer.
        currentMeta = (await sessionDoc.getMetaState()) ?? currentMeta;
        if (!isActive()) {
          finish(null);
          return;
        }
        if (!hasPendingUserTurnActivation(currentMeta)) {
          this.deps.logger.debug(
            `[${sessionId}] Pending user turn pointer cleared during pre-wait sync; exiting wait`
          );
          exitWhenCheckIsEmpty = true;
        }
        requestTurnCheck();
      })().catch((error: unknown) => {
        if (settled) {
          return;
        }
        this.deps.logger.debug(
          `[${sessionId}] Session history sync preflight failed: ${formatErrorMessage(error)}`
        );
      });
    });
  }

  private async markMissingUserTurnRecovery(
    sessionId: SessionId,
    sessionDoc: SessionDocumentHandle,
    previousMeta: SessionMeta
  ): Promise<void> {
    const roomId = getSessionRoomId(sessionId);
    let meta = previousMeta;

    try {
      const record = await this.deps.workspaceDocument.repo.getDocMeta(roomId);
      if (!isLoroRepoDocDeleted(record) && record?.meta) {
        meta = record.meta as SessionMeta;
      }
    } catch (error) {
      this.deps.logger.debug(
        `[${sessionId}] Failed to refresh metadata before dispatch recovery: ${formatErrorMessage(
          error
        )}`
      );
    }

    if (
      meta.machineId !== this.deps.machineId ||
      meta.isArchived ||
      !hasPendingUserTurnActivation(meta) ||
      getPendingUserTurnActivationId(meta) !== getPendingUserTurnActivationId(previousMeta)
    ) {
      return;
    }

    // Rejected: advancing `lastHandledUserMsgId` here. The machine never read
    // the turn payload, so "handled" would poison dispatch and silently drop a
    // late-arriving history entry. Use an explicit recovery marker instead.
    const pendingUserMsgId = getPendingUserTurnActivationId(meta);
    if (
      pendingUserMsgId &&
      this.deps.executionService.pendingTurnInputIds?.(sessionId)?.has(pendingUserMsgId)
    )
      return;
    const recoveryPatch: Partial<SessionMeta> = {
      status: SessionStatusFactory.idle(),
    };
    if (pendingUserMsgId) {
      recoveryPatch.lastMissingHistoryUserMsgId = pendingUserMsgId;
      recoveryPatch.missingHistoryUserMsgIds = {
        ...meta.missingHistoryUserMsgIds,
        ...(meta.lastMissingHistoryUserMsgId
          ? { [meta.lastMissingHistoryUserMsgId]: true as const }
          : {}),
        [pendingUserMsgId]: true,
      };
    }
    this.deps.logger.warn(
      `[${sessionId}] Marking missing-history recovery for user turn ${pendingUserMsgId ?? 'unknown'} (message_delivery_failed)`
    );
    await this.deps.workspaceDocument.repo.upsertDocMeta?.(roomId, recoveryPatch);
    if (pendingUserMsgId)
      await this.deps.executionService.acknowledgeSteerTurn(sessionId, pendingUserMsgId);
    this.deps.logger.info(
      `[${sessionId}] Recorded missing-history recovery for user turn ${
        pendingUserMsgId ?? 'unknown'
      }; the turn stays undispatchable until the user explicitly redelivers it`
    );

    if (this.deps.recordChatFailure) {
      try {
        await this.deps.recordChatFailure(
          sessionDoc,
          'message_delivery_failed',
          'The user message could not be delivered because its history payload did not sync to this machine. Please resend it after sync recovers.'
        );
      } catch (error) {
        this.deps.logger.debug(
          `[${sessionId}] Failed to record missing-history delivery failure: ${formatErrorMessage(
            error
          )}`
        );
      }
    }

    const watched = this.watchedSessions.get(sessionId);
    watched?.unsubscribe();
    this.watchedSessions.delete(sessionId);
    await this.deps.workspaceDocument.cleanSessionDoc(sessionId, { preserveStatus: true });
  }

  /**
   * Check the three turn sources in order: history → message queue → RPC stash.
   * Shared by the initial check and every wait loop, so a stashed RPC payload
   * is picked up wherever the watcher would otherwise sit waiting for the
   * history CRDT.
   *
   * The returned snapshot predates queue promotion, but every path that appends also returns
   * a turn — so it is accurate whenever `turn` is null, which is the only case
   * a caller can act on it.
   */
  private async checkHistoryAndQueue(
    sessionDoc: Awaited<ReturnType<LoroDocumentManager['getOrCreateSessionDoc']>>,
    meta: SessionMeta,
    lifecycleGeneration?: number
  ): Promise<{ turn: SessionHistoryInput | null; history: SessionDispatchEntry[] }> {
    const isActive = () => this.isLifecycleActive(lifecycleGeneration);
    const repairedTurnIds = new Set<string>();
    let changedReads = 0;
    while (true) {
      await this.deps.executionService.reconcileSteerHistory(meta.id, sessionDoc);
      const backend = await createSessionBackend(sessionDoc, meta);
      await this.recoverIncompleteQueuePromotions(sessionDoc, meta);
      const pausedQueueIds = new Set(
        (await backend.getMessageQueue()).filter((item) => item.paused).map(queuedInputId)
      );
      const queued = await backend.peekReadyMessageQueue();
      let preferred = this.deps.executionService.getPreferredInboxHumanInput?.(meta.id);
      let decided: ReadonlySet<string> | undefined;
      const requestedIds = () =>
        [
          meta.latestUserMsgId,
          meta.processingUserMsgId,
          meta.lastHandledUserMsgId,
          getPendingUserTurnActivationId(meta),
          preferred,
          queued ? queuedInputId(queued) : undefined,
          ...Object.keys(meta.steerTurnStatuses ?? {}),
          ...(this.rpcTurnStash.get(meta.id)?.keys() ?? []),
          ...pausedQueueIds,
        ].filter((id): id is string => typeof id === 'string' && id.length > 0);
      const select = (entries: readonly SessionDispatchEntry[]): string | undefined => {
        if (!preferred) {
          const eligible = decided ? entries.filter((entry) => !decided?.has(entry.id)) : entries;
          return findNextDispatchableUserTurn(eligible, meta, this.deps.workspaceId)?.id;
        }
        if (decided?.has(preferred)) return undefined;
        const last = findLastHistoryEntry(entries, preferred);
        return last?.role === 'user' && ['pending', 'seen', 'prepared'].includes(last.status ?? '')
          ? last.id
          : undefined;
      };
      let selection = await backend.readDispatchSelection(requestedIds(), select);
      let history = selection.history;
      if (!isActive()) return { turn: null, history };
      // A fast-path input may have arrived since the first repair, or that
      // repair may have yielded to a rewrite. Only the binding owner can
      // settle it. Never infer failure, interruption or a new prompt from it.
      decided = backend.turnSettlement && this.deps.executionService.pendingTurnInputIds?.(meta.id);
      let settledInput = false;
      if (decided) {
        for (const id of decided) this.consumeStashedRpcTurn(meta.id, id);
        settledInput = history.some(
          (entry) =>
            entry.role === 'user' && decided?.has(entry.id) && !isTerminalInputStatus(entry.status)
        );
      }
      if (settledInput) {
        await this.enqueueControlCheck(meta.id, 'settlement', lifecycleGeneration, sessionDoc);
        if (!isActive()) return { turn: null, history };
      }
      if (
        this.deps.encryptedWorkspace &&
        this.deps.executionService.recoverUncertainEncryptedTurn
      ) {
        let recovered = false;
        for (const entry of selection.history) {
          if (!isActive()) return { turn: null, history };
          if (entry.role !== 'user' || decided?.has(entry.id) || repairedTurnIds.has(entry.id))
            continue;
          if (isTerminalInputStatus(entry.status) && meta.processingUserMsgId !== entry.id)
            continue;
          try {
            if (
              await this.deps.executionService.recoverUncertainEncryptedTurn(
                meta.id,
                sessionDoc,
                entry.id
              )
            ) {
              repairedTurnIds.add(entry.id);
              recovered = true;
            }
          } catch (error) {
            // Unknown evidence for the selected input still fences that
            // input. An unrelated historical failure cannot block new work.
            if (entry.id === selection.turnId) throw error;
            this.deps.logger.debug(
              `[${meta.id}] Could not recover historical encrypted turn ${entry.id}: ${formatErrorMessage(error)}`
            );
          }
        }
        if (recovered) {
          selection = await backend.readDispatchSelection(requestedIds(), select);
          history = selection.history;
        }
      }

      if (!isActive()) {
        return { turn: null, history };
      }
      for (const entry of history) {
        if (
          this.deps.retireEncryptedInput &&
          entry.role === 'user' &&
          entry.status === 'canceled' &&
          !this.retiredInputs.has(retiredInputKey(meta.id, entry.id))
        ) {
          this.retiredInputs.add(retiredInputKey(meta.id, entry.id));
          await this.deps
            .retireEncryptedInput({ sessionId: meta.id, userTurnId: entry.id })
            .catch((error: unknown) => {
              // A later observation retries; nothing has started either way.
              this.retiredInputs.delete(retiredInputKey(meta.id, entry.id));
              this.deps.logger.debug(
                `[${meta.id}] Could not retire canceled input ${entry.id}: ${formatErrorMessage(error)}`
              );
            });
        }
        const awaitingStart =
          entry.role === 'user' &&
          ['pending', 'seen', 'prepared', 'pending_apply'].includes(entry.status ?? '');
        if (entry.role === 'user' && decided?.has(entry.id)) continue;
        if (
          awaitingStart &&
          (pausedQueueIds.has(entry.id) ||
            this.deps.executionService.isInboxInputCanceled?.(meta.id, entry.id))
        ) {
          const status = await settleSessionInput(this.deps.executionService, backend, meta.id, {
            inputId: entry.id,
            status: 'canceled',
            cancellationReason: this.deps.executionService.getInboxInputCancellationReason?.(
              meta.id,
              entry.id
            ),
          });
          if (status) entry.status = status;
          settledInput = true;
        } else if (
          (awaitingStart || (entry.role === 'user' && entry.status === 'processing')) &&
          this.deps.executionService.isInboxInputEnded?.(meta.id, entry.id)
        ) {
          if (
            await this.deps.executionService.repairCompletedRustInput?.(
              meta.id,
              sessionDoc,
              entry.id
            )
          ) {
            this.consumeStashedRpcTurn(meta.id, entry.id);
            if (meta.processingUserMsgId === entry.id) meta.processingUserMsgId = undefined;
            settledInput = true;
            continue;
          }
          // Unconfirmed processing still belongs to normal crash recovery.
          if (!awaitingStart) continue;
          const continued =
            (await this.deps.executionService.continueInterruptedTurn?.(
              meta.id,
              sessionDoc,
              entry.id
            )) ?? false;
          if (continued) {
            entry.status = 'canceled';
            settledInput = true;
            if (meta.processingUserMsgId === entry.id) {
              meta.processingUserMsgId = undefined;
            }
          } else {
            // An ended input cannot start again. Selection may predate a new
            // terminal status or a successor claiming this session.
            const status = await settleSessionInput(this.deps.executionService, backend, meta.id, {
              inputId: entry.id,
              status: 'failed',
            });
            settledInput = true;
            if (!status) continue;
            entry.status = status;
            if (meta.processingUserMsgId === entry.id) {
              const patch = terminalDispatchPatch(
                await sessionDoc.getMetaState(),
                entry.id,
                status,
                'claimed'
              );
              if (patch) {
                await this.deps.workspaceDocument.repo.upsertDocMeta?.(
                  getSessionRoomId(meta.id),
                  patch
                );
                meta.processingUserMsgId = undefined;
              }
            }
          }
        }
      }
      const observedPreferred = preferred;
      preferred = this.deps.executionService.getPreferredInboxHumanInput?.(meta.id);
      if (
        preferred &&
        (isMissingHistoryUserTurn(meta, preferred) ||
          meta.lastHandledUserMsgId === preferred ||
          history.some((e) => e.id === preferred && isTerminalInputStatus(e.status)))
      ) {
        await this.deps.executionService.abandonInboxInput?.(meta.id, preferred);
        preferred = this.deps.executionService.getPreferredInboxHumanInput?.(meta.id);
      }
      if (settledInput || preferred !== observedPreferred) {
        selection = await backend.readDispatchSelection(requestedIds(), select);
        history = selection.history;
      }
      const selected = selection.turnId
        ? findLastHistoryEntry(history, selection.turnId)
        : undefined;
      let turn: SessionHistoryInput | null = null;
      if (selected) {
        const read = selection.turn;
        if (read?.state !== 'ready' || !sameDispatchEntry(selected, read.turn)) {
          if (++changedReads < 3) continue;
          throw new Error('Session history changed while reading the dispatch candidate');
        }
        turn = {
          ...read.turn,
          inputConfig: normalizeSessionTurnInputConfig(read.turn.inputConfig),
        } as SessionHistoryInput;
      } else if (preferred) {
        turn = this.peekStashedRpcTurn(meta.id, meta, history);
      }
      if (preferred && !turn) return { turn: null, history };
      if (turn) {
        if (decided?.has(turn.id)) return { turn: null, history };
        if (repairedTurnIds.has(turn.id)) {
          this.deps.logger.warn(
            `[${meta.id}] Stopping history check: repaired user turn ${turn.id} is still dispatchable`
          );
          return { turn: null, history };
        }
        const repaired = await this.maybeRepairAlreadyHandledTurn(backend, meta, turn, history);
        if (repaired) {
          // Re-read without retaining recursive frames and stop if the repair
          // did not retire this identity. A matched write need not change it.
          repairedTurnIds.add(turn.id);
          continue;
        }
        // The history copy is authoritative once it syncs; drop the RPC copy.
        this.consumeStashedRpcTurn(meta.id, turn.id);
        return { turn, history };
      }
      if (!isActive()) {
        return { turn: null, history };
      }
      const promoted = await this.promoteNextQueuedMessage(sessionDoc, meta, isActive);
      if (!isActive()) {
        return { turn: null, history };
      }
      if (promoted) {
        this.turnSourceHints.set(`${meta.id}:${promoted.id}`, 'queue');
        return { turn: promoted, history };
      }
      return { turn: this.peekStashedRpcTurn(meta.id, meta, history), history };
    }
  }

  /**
   * Late-entry reconciliation for RPC fast-path turns: when a turn already ran
   * from the RPC payload before its history entry synced, the entry lands as
   * `pending` and — because entry status dominates meta pointers in
   * `findNextDispatchableUserTurn` — would be dispatched a second time. Detect
   * that case, repair the entry to its recorded terminal status (also fixing
   * the sender's delivery indicator), and skip dispatch.
   *
   * Ordinary crash-mid-turn recovery re-dispatches processingUserMsgId and
   * reuses the same assistant entry. Encrypted uncertain starts settle before selection.
   */
  private async maybeRepairAlreadyHandledTurn(
    backend: SessionBackend,
    meta: SessionMeta,
    turn: SessionHistoryInput,
    history: SessionDispatchEntry[]
  ): Promise<boolean> {
    const sessionId = meta.id;
    if (meta.processingUserMsgId === turn.id) {
      return false;
    }

    // Prefer the exact terminal status recorded in memory (handled/failed/
    // canceled). This is the only source that distinguishes success from a
    // denied/canceled turn, so it must win over the durable backstops below.
    let terminalStatus = this.deps.executionService.getTerminalUserTurnStatusWithoutEntry?.(
      sessionId,
      turn.id
    );
    if (this.deps.executionService.isInboxInputCanceled?.(sessionId, turn.id))
      terminalStatus = 'canceled';
    if (!terminalStatus && ['pending', 'seen', 'processing'].includes(turn.status ?? '')) {
      // Restart backstop (in-memory record is gone): a completed assistant
      // entry linked to this user turn is positive proof it ran to completion.
      // endedAt is written at ACP finalization. Only this proves 'handled'.
      const assistantCompleted = history.some(
        (entry) =>
          entry.role === 'assistant' &&
          entry.userTurnId === turn.id &&
          typeof entry.endedAt === 'number'
      );
      if (assistantCompleted) {
        terminalStatus = 'handled';
      } else if (meta.lastHandledUserMsgId === turn.id) {
        // The dispatch pointer advanced past this turn on this machine, but
        // with no completed assistant entry it did NOT finish successfully
        // (denied access, cancel, or pre-prompt failure whose exact kind was
        // lost on restart). Repair to 'failed' — a safe non-success terminal
        // that prevents re-dispatch without falsely reporting success.
        // Encrypted uncertain starts are reconciled before selection, including
        // their durable interruption notice.
        terminalStatus = 'failed';
      }
    }
    if (!terminalStatus) {
      return false;
    }

    const status = terminalStatus;
    this.deps.logger.debug(
      `[${sessionId}] Repairing late-arriving user turn ${turn.id} to '${status}' (already executed via fast path)`
    );
    await settleSessionInput(this.deps.executionService, backend, sessionId, {
      inputId: turn.id,
      status,
      cancellationReason:
        status === 'canceled'
          ? this.deps.executionService.getInboxInputCancellationReason?.(sessionId, turn.id)
          : undefined,
    });
    this.consumeStashedRpcTurn(sessionId, turn.id);
    return true;
  }
}
