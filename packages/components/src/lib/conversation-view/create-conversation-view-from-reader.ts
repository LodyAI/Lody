import { assistantItemIndex, attachTaskHistories } from '../assistant-item-index';
import { readSessionHistoryMetadata } from '@lody/shared/session-data';
import {
  SESSION_HISTORY_READ_MAX_PAGE,
  type MessageContent,
  type SessionHistory,
  type SessionId,
} from '@lody/shared';
import type {
  SessionDataChange,
  SessionDirectoryRow,
  SessionHistoryDirectoryPage,
  SessionHistoryReader,
  SessionTurn,
  SessionTurnRead,
} from '@lody/shared/session-data';
import { pickIndexInputConfig, pickIndexScalars } from './index-row';
import { summarizeTurn } from './turn-summary';
import {
  conversationTailStart,
  DEFAULT_MAX_HYDRATED,
  DEFAULT_TAIL_KEEP,
  type ConversationView,
  type ConversationViewChange,
  type ConversationViewListener,
  type SubagentRunHistorySource,
  type TurnIndexRow,
  UNLOADED_TURN_PREFIX,
  isUnloadedTurnId,
} from './types';

// # Reader-backed ConversationView
//
// Windowed display cache over `SessionHistoryReader`: this module never imports
// loro-crdt, never names a CID or container id, and never touches a raw doc.
// Every synchronous accessor reads an in-memory snapshot that asynchronous
// port reads populate; `readDirectory` supplies the index rows (scalars, send
// config, counts) and `readTurn` supplies bodies on demand.
//
// - Identity is `turnId` everywhere (index map, pins, hydration); positions are
//   only the directory's address.
// - Every async read/lease carries a membership epoch plus the turn's own
//   content epoch. A response resolving after a relevant change is discarded
//   (and re-read while a lease still needs it); an unrelated turn's token is
//   untouched, so one turn's token never cancels every read.
// - `observe` is the only subscription: `initial` builds the index, then each
//   `changed(ids)` invalidates those bodies and refreshes their directory rows.
//   A structural range
//   (membership/order change, including same-length replacement) emits
//   `structure` and re-keys the lookups.

export type IdleDeadline = { timeRemaining(): number };
/** Schedules one background chunk; returns a cancel function. */
export type IdleScheduler = (task: (deadline: IdleDeadline) => void) => () => void;

export type CreateConversationViewFromReaderOptions = {
  sessionId: SessionId;
  /** Hydrated turns kept beyond the pinned ranges and the tail. */
  maxHydrated?: number;
  /**
   * Optional approximate UTF-8/serialized byte budget for hydrated turns beyond
   * pinned ranges and the tail. When set, oldest unpinned offscreen turns are
   * evicted whenever either `hydratedCount > maxHydrated` OR
   * `hydratedBytes > maxHydratedBytes`.
   */
  maxHydratedBytes?: number;
  /** Trailing turns that are always hydrated (streaming lands here). */
  tailKeep?: number;
  /** Background pass scheduler; defaults to `requestIdleCallback` (or a timer). */
  scheduleIdle?: IdleScheduler;
  /** Yield between chunks of a large `acquireRange`; defaults to a macrotask. */
  yieldToEventLoop?: () => Promise<void>;
  /** Turns hydrated per `acquireRange` chunk before the call is chunked further. */
  hydrateChunkSize?: number;
  /**
   * Message items hydrated per synchronous chunk. Turn count alone is a poor
   * budget: chunks are cut by items as well, and the eager tail stops at this
   * many items with the rest of the tail following in the first idle chunk.
   */
  hydrateItemBudget?: number;
  /** Maximum elapsed work before yielding between individual body reads. */
  workBudgetMs?: number;
  /** Monotonic clock for the body-read budget, independently of activity time. */
  workNow?: () => number;
  /** Clock for `lastUpdateAt`; defaults to `Date.now`. */
  now?: () => number;
};

/** Item budget for deferred tail hydration. */
const IDLE_CHUNK_ITEMS = 1_200;
const DIRECTORY_PAGE_SIZE = 40;
/**
 * Older pages a whole-directory lease reads, doubling per page up to the cap.
 * Each applied page is a structural change every whole-conversation consumer
 * re-renders in full, so a lease walking a long history in fixed small pages
 * costs quadratic work; doubling keeps it to a logarithmic number of changes.
 * The reader bounds bytes on its own side.
 */
const DIRECTORY_LEASE_FIRST_PAGE = 500;
const DIRECTORY_LEASE_MAX_PAGE = 8_000;
const unloadedTurnId = (position: number): string => `${UNLOADED_TURN_PREFIX}${position}`;

/** Sentinel: the change carried no `to`, so the whole directory is re-read. */

const defaultScheduleIdle: IdleScheduler = (task) => {
  if (typeof requestIdleCallback === 'function') {
    const id = requestIdleCallback((deadline) => task(deadline), { timeout: 500 });
    return () => cancelIdleCallback(id);
  }
  const id = setTimeout(() => task({ timeRemaining: () => 4 }), 16);
  return () => clearTimeout(id);
};

const defaultYield = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A slot the directory cannot resolve to a turn (never written by a healthy client). */
const phantomRow = (position: number): TurnIndexRow => ({
  id: `invalid-turn:${position}`,
  role: 'system',
  timestamp: '',
  itemCount: 0,
  planCount: 0,
});

/** The id a directory entry's row will carry, without building the row. */
const idOfEntry = (entry: SessionDirectoryRow, fallbackPosition = 0): string =>
  entry.state === 'ready' && entry.scalars
    ? entry.scalars.id
    : `invalid-turn:${entry.position ?? fallbackPosition}`;

const unloadedRow = (position: number): TurnIndexRow => ({
  ...phantomRow(position),
  id: unloadedTurnId(position),
});

const estimateUtf8Bytes = (value: string): number => {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
};

const estimateValueBytes = (value: unknown, depth: number, seen: WeakSet<object>): number => {
  if (value === null || value === undefined || typeof value === 'boolean') return 4;
  if (typeof value === 'number') return 8;
  if (typeof value === 'string') return estimateUtf8Bytes(value) + 2;
  if (typeof value !== 'object') return 8;
  if (depth > 32 || seen.has(value)) return 64;
  seen.add(value);
  if (Array.isArray(value)) {
    let total = 2;
    for (let i = 0; i < value.length; i += 1) {
      total += estimateValueBytes(value[i], depth + 1, seen) + 1;
    }
    return total;
  }
  let total = 2;
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;
    total += estimateUtf8Bytes(key) + 3 + estimateValueBytes(entry, depth + 1, seen) + 1;
  }
  return total;
};

const estimateTurnBytes = (turn: SessionHistory): number =>
  estimateValueBytes(turn, 0, new WeakSet<object>());

const isPositionalPage = (
  page: SessionHistoryDirectoryPage
): page is SessionHistoryDirectoryPage & {
  readonly startPosition: number;
  readonly totalCount: number;
} => page.startPosition !== undefined && page.totalCount !== undefined;

const validatePage = (page: SessionHistoryDirectoryPage, latest = false): void => {
  if (isPositionalPage(page)) {
    if (
      !Number.isSafeInteger(page.startPosition) ||
      !Number.isSafeInteger(page.totalCount) ||
      page.startPosition < 0 ||
      page.totalCount < page.startPosition + page.rows.length ||
      page.rows.some((row, index) => row.position !== page.startPosition + index) ||
      page.hasMoreOlder !== page.startPosition > 0 ||
      page.hasMoreOlder !== (typeof page.cursor === 'string' && page.cursor.length > 0) ||
      (page.rows.length === 0 && page.totalCount !== 0) ||
      (latest && page.startPosition + page.rows.length !== page.totalCount)
    ) {
      throw new Error('History directory page is incomplete or inconsistent');
    }
    return;
  }
  if (
    page.startPosition !== undefined ||
    page.totalCount !== undefined ||
    typeof page.hasMoreOlder !== 'boolean' ||
    (page.hasMoreOlder && !(typeof page.cursor === 'string' && page.cursor.length > 0)) ||
    page.rows.some((row) => row.state === 'ready' && !row.scalars?.id)
  ) {
    throw new Error('History directory page is incomplete or inconsistent');
  }
};

type DisplayHistoryReader = {
  active: boolean;
  readTurn: NonNullable<SessionHistoryReader['readTurnForDisplay']>;
  readRun: NonNullable<SessionHistoryReader['readSubagentRun']>;
};

// Render-item caches can outlive their conversation. A task capability must
// not retain the reader, its view closure, or the underlying CRDT document.
const runHistorySource = (
  reader: WeakRef<DisplayHistoryReader>,
  turnId: string,
  rootSessionId: string,
  runId: string
): SubagentRunHistorySource => ({
  read: async () => {
    const target = reader.deref();
    return target?.active ? await target.readRun(turnId, rootSessionId, runId) : undefined;
  },
});

export function createConversationViewFromReader(
  reader: SessionHistoryReader,
  options: CreateConversationViewFromReaderOptions
): ConversationView {
  const maxHydrated = options.maxHydrated ?? DEFAULT_MAX_HYDRATED;
  const maxHydratedBytes =
    options.maxHydratedBytes !== undefined &&
    Number.isFinite(options.maxHydratedBytes) &&
    options.maxHydratedBytes >= 0
      ? options.maxHydratedBytes
      : undefined;
  const tailKeep = options.tailKeep ?? DEFAULT_TAIL_KEEP;
  const readerMaxDirectoryPage =
    reader.maxDirectoryPageLimit !== undefined &&
    Number.isFinite(reader.maxDirectoryPageLimit) &&
    reader.maxDirectoryPageLimit >= 1
      ? Math.trunc(reader.maxDirectoryPageLimit)
      : undefined;
  const clampDirectoryPageLimit = (limit: number): number => {
    const normalized = Math.max(1, Math.trunc(limit));
    return readerMaxDirectoryPage !== undefined
      ? Math.min(normalized, readerMaxDirectoryPage)
      : normalized;
  };
  const initialDirectoryPageSize = clampDirectoryPageLimit(DIRECTORY_PAGE_SIZE);
  const firstLeasePageSize = clampDirectoryPageLimit(DIRECTORY_LEASE_FIRST_PAGE);
  const maxLeasePageSize = clampDirectoryPageLimit(DIRECTORY_LEASE_MAX_PAGE);
  const scheduleIdle = options.scheduleIdle ?? defaultScheduleIdle;
  const yieldToEventLoop = options.yieldToEventLoop ?? defaultYield;
  const hydrateChunkSize = options.hydrateChunkSize ?? 64;
  const hydrateItemBudget = options.hydrateItemBudget ?? 320;
  const workBudgetMs = options.workBudgetMs ?? 4;
  const workNow = options.workNow ?? (() => performance.now());
  const now = options.now ?? Date.now;
  let lastUpdateAt: number | null = null;

  /**
   * Position-aligned with the raw directory. A paged view leaves unloaded
   * positions as holes: only loaded rows are allocated, and `rowAt`/`idAt`
   * answer a hole with its sentinel. Nothing proportional to the whole
   * conversation is built per page.
   */
  let rows: TurnIndexRow[] = [];
  let ids: string[] = [];
  /** Sentinel rows handed out for holes, so a position keeps one identity. */
  const sentinels = new Map<number, TurnIndexRow>();
  const rowAt = (position: number): TurnIndexRow | undefined => {
    if (position < 0 || position >= ids.length) return undefined;
    const row = rows[position];
    if (row) return row;
    let sentinel = sentinels.get(position);
    if (!sentinel) sentinels.set(position, (sentinel = unloadedRow(position)));
    return sentinel;
  };
  /** Loaded positions of a paged view, ascending; every position otherwise. */
  const loadedPositions = (): number[] =>
    pagedReader && !cursorAddressed
      ? [...pagedDirectoryRows.keys()].sort((a, b) => a - b)
      : Array.from({ length: ids.length }, (_, index) => index);
  const pagedReader =
    reader.readLatestDirectoryPage && reader.readOlderDirectoryPage
      ? {
          readLatest: reader.readLatestDirectoryPage.bind(reader),
          readOlder: reader.readOlderDirectoryPage.bind(reader),
        }
      : undefined;
  let cursorAddressed = false;
  let rebasePending = false;
  let rebaseEpoch = 0;
  let absoluteStart = 0;
  let pageTotalCount = 0;
  let olderCursor: string | null = null;
  let hasMoreOlder = false;
  let olderPageRequest: Promise<boolean> | undefined;
  let directoryInitialized = false;
  let structuralFlushing = false;
  const directoryLeases = new Set<{
    release: () => void;
    wakeParked: () => void;
    wakeWaitingForReady: () => void;
  }>();
  const isDirectoryReady = () =>
    directoryInitialized &&
    !structuralFlushing &&
    dirtyFrom > dirtyTo &&
    !pendingChanges.some((change) => change.kind === 'structure');
  const wakeDirectoryLeases = () => {
    if (!isDirectoryReady()) return;
    for (const lease of directoryLeases) {
      lease.wakeWaitingForReady();
      if (hasMoreOlder) lease.wakeParked();
    }
  };
  const indexById = new Map<string, number>();
  /** Insertion order is LRU order: `touch` moves a turn to the end. */
  const hydrated = new Map<string, SessionHistory>();
  const hydratedSizes = new Map<string, number>();
  let hydratedBytes = 0;
  const pins = new Map<string, number>();
  const listeners = new Set<ConversationViewListener>();
  let version = 0;
  let disposed = false;
  const displayReader: DisplayHistoryReader | undefined =
    reader.readTurnForDisplay && reader.readSubagentRun
      ? {
          active: true,
          readTurn: reader.readTurnForDisplay.bind(reader),
          readRun: reader.readSubagentRun.bind(reader),
        }
      : undefined;
  const readBody = (id: string) =>
    displayReader ? displayReader.readTurn(id) : reader.readTurn(id);
  const displayBody = (read: Extract<SessionTurnRead, { state: 'ready' }>): SessionHistory => {
    const turn = read.turn as unknown as SessionHistory;
    if (!displayReader || !turn.items) return turn;
    const indices = assistantItemIndex(turn.items)?.taskIndices;
    if (
      indices
        ? !indices.some((i) => turn.items?.[i]?.type === 'subagent_task' && turn.items[i]?.run)
        : !turn.items.some((item) => item?.type === 'subagent_task' && item.run)
    )
      return turn;
    const attach = (item: NonNullable<SessionHistory['items']>[number]) => {
      if (!item || typeof item !== 'object' || !('type' in item) || item.type !== 'subagent_task')
        return item;
      const task = item as Extract<MessageContent, { type: 'subagent_task' }>;
      if (!task.run) return item;
      const rootSessionId = task.run.sessionId;
      return Object.defineProperty({ ...task }, 'history', {
        value: runHistorySource(new WeakRef(displayReader), turn.id, rootSessionId, task.taskId),
      });
    };
    const items = indices
      ? attachTaskHistories(turn.items, indices, attach)
      : turn.items.map(attach);
    return { ...turn, items };
  };
  /**
   * Membership/order epoch. Bumped as soon as a structural change is observed
   * (and again when it is applied), so a read that started before it can never
   * write a position/row that has moved or been replaced.
   */
  let structureEpoch = 0;
  /**
   * Per-turn content epoch. Bumped when that turn's row or body changed, so a
   * pending body read for one turn is discarded without cancelling reads for
   * unrelated turns (every content token must not invalidate the whole view).
   */
  const turnEpoch = new Map<string, number>();
  const turnToken = (id: string) => ({
    structure: structureEpoch,
    turn: turnEpoch.get(id) ?? 0,
  });
  const bumpTurn = (id: string) => turnEpoch.set(id, (turnEpoch.get(id) ?? 0) + 1);
  /**
   * The ONE async-result acceptance rule: a result is accepted only while the
   * membership epoch and the turn's own content epoch are the ones it captured.
   * It fences initial directory reads, leased/eager hydration, hydrated
   * replacement, idle summaries, full reads alike.
   */
  const acceptsToken = (id: string, token: { structure: number; turn: number }) =>
    !disposed && structureEpoch === token.structure && (turnEpoch.get(id) ?? 0) === token.turn;

  // Tail hydration, viewport leases and detached readers often ask for the
  // same just-arrived turn. Share only the pending I/O. Each consumer still
  // owns its cancellation, pins, epoch checks and decision to retain a body.
  const pendingBodies = new Map<
    string,
    {
      token: ReturnType<typeof turnToken>;
      read: Promise<SessionTurnRead>;
    }
  >();
  const batch = displayReader ? undefined : reader.readTurns?.bind(reader);
  const readBatch =
    batch &&
    ((targets: readonly string[]) => {
      const missing = [...new Set(targets)].filter((id) => {
        const active = pendingBodies.get(id);
        return !active || !acceptsToken(id, active.token);
      });
      if (missing.length) {
        const tokens = missing.map(turnToken);
        const answers = Promise.resolve(batch(missing)).then((results) => {
          // A partial or reordered reply would publish another turn's body
          // under this id. Let the caller retry the whole affected batch.
          if (
            results.length !== missing.length ||
            missing.some((id, i) => {
              const result = results[i];
              return !result || (result.state === 'ready' && result.turn.id !== id);
            })
          )
            throw new Error('History body batch is incomplete or inconsistent');
          return results;
        });
        missing.forEach((id, i) => {
          const token = tokens[i]!;
          const read = answers
            .then((results) => results[i]!)
            .finally(() => {
              if (pendingBodies.get(id)?.token === token) pendingBodies.delete(id);
            });
          pendingBodies.set(id, { token, read });
        });
      }
      return Promise.all(targets.map((id) => pendingBodies.get(id)!.read));
    });

  let idleCancel: (() => void) | null = null;
  let idleRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let idleRetryDelayMs = 50;
  let resolveReady: () => void = () => {};
  let readyResolved = false;
  const ready = new Promise<void>((resolve) => {
    resolveReady = () => {
      if (readyResolved) return;
      readyResolved = true;
      resolve();
    };
  });
  // Changes observed before the initial directory applies are replayed after
  // it, so the gap-free initial + the queued events stay ordered.
  let initialApplied = false;
  const pendingChanges: SessionDataChange[] = [];
  /** Structural refresh range: every position after an insert/delete shifted. */
  let dirtyFrom = Infinity;
  let dirtyTo = -1;
  /** Only available if every structural notification identified all affected turns. */
  let dirtyStructureIds: Set<string> | undefined;
  /**
   * Content refresh targets, as the ids the reader named. A content
   * notification carries exact ids, so the refresh reads exactly those rows.
   * Merging them into one `[min, max)` span meant one early status write landing
   * in the same batch as a streaming delta re-read the whole directory and
   * re-materialized every hydrated body between the two.
   */
  const dirtyIds = new Set<string>();
  let activeFlushPromise: Promise<void> | undefined;
  let flushRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let flushRetryPending = false;
  let flushRetryDelayMs = 50;

  const tailStart = () => conversationTailStart(ids.length, tailKeep);

  const bump = () => {
    version += 1;
  };

  const emit = (change: ConversationViewChange) => {
    for (const listener of listeners) listener(change);
  };

  const setHydrated = (id: string, turn: SessionHistory) => {
    const existing = hydrated.get(id);
    if (existing === turn) {
      hydrated.delete(id);
      hydrated.set(id, turn);
      return;
    }
    const previousSize = hydratedSizes.get(id);
    if (previousSize !== undefined) {
      hydratedBytes -= previousSize;
      hydratedSizes.delete(id);
    }
    hydrated.delete(id);
    hydrated.set(id, turn);
    if (maxHydratedBytes !== undefined) {
      const nextSize = estimateTurnBytes(turn);
      hydratedSizes.set(id, nextSize);
      hydratedBytes += nextSize;
    }
  };

  const deleteHydrated = (id: string) => {
    const previousSize = hydratedSizes.get(id);
    if (previousSize !== undefined) {
      hydratedBytes -= previousSize;
      hydratedSizes.delete(id);
    }
    hydrated.delete(id);
  };

  const clearHydrated = () => {
    hydrated.clear();
    hydratedSizes.clear();
    hydratedBytes = 0;
  };

  const touch = (id: string, turn: SessionHistory) => {
    setHydrated(id, turn);
  };

  const overHydrationBudget = () =>
    hydrated.size > maxHydrated ||
    (maxHydratedBytes !== undefined && hydratedBytes > maxHydratedBytes);

  const evict = () => {
    if (!overHydrationBudget()) return;
    const tailFrom = tailStart();
    for (const id of hydrated.keys()) {
      if (!overHydrationBudget()) break;
      if ((pins.get(id) ?? 0) > 0) continue;
      const index = indexById.get(id);
      if (index !== undefined && index >= tailFrom) continue;
      deleteHydrated(id);
    }
  };

  const rowFromDirectory = (entry: SessionDirectoryRow, fallbackPosition = 0): TurnIndexRow => {
    if (entry.state !== 'ready' || !entry.scalars)
      return phantomRow(entry.position ?? fallbackPosition);
    const row = pickIndexScalars(entry.scalars as unknown as Record<string, unknown>);
    // Send-critical metadata comes from the directory row itself, before any
    // body hydration; the shared projection already kept explicit empty
    // selections intact.
    //
    // Projecting it costs a schema parse per user turn, and the only consumer
    // resolves sticky configuration from the newest turn or two — so the parse
    // is deferred to first read and memoized on the row. `'inputConfig' in
    // entry` is used instead of a value test because the directory row defers
    // its own projection the same way. Opening a 4,000-turn conversation read
    // the whole directory eagerly, and those two parses were most of it.
    if (row.role === 'user' && 'inputConfig' in entry) {
      let projected: TurnIndexRow['inputConfig'];
      let done = false;
      Object.defineProperty(row, 'inputConfig', {
        enumerable: true,
        configurable: true,
        get: () => {
          if (!done) {
            done = true;
            const source = entry.inputConfig;
            projected = source === undefined ? undefined : pickIndexInputConfig(source);
          }
          return projected;
        },
        set: (value: TurnIndexRow['inputConfig']) => {
          done = true;
          projected = value;
        },
      });
    }
    if (entry.itemCount !== undefined) row.itemCount = entry.itemCount;
    if (entry.planCount !== undefined) row.planCount = entry.planCount;
    return row;
  };

  /** A full body read subsumes the turn's scalar/count/summary facts. */
  const withBodyFacts = (row: TurnIndexRow, turn: SessionHistory): TurnIndexRow => {
    const next: TurnIndexRow = {
      ...pickIndexScalars(turn as unknown as Record<string, unknown>),
      itemCount: Array.isArray(turn.items) ? turn.items.length : 0,
      planCount: Array.isArray(turn.plan) ? turn.plan.length : 0,
      summary: summarizeTurn(turn),
    };
    // A user turn's body carries the authoritative configuration, so the
    // directory row's deferred projection is never forced here.
    if (next.role === 'user') next.inputConfig = pickIndexInputConfig(turn.inputConfig);
    else if (row.inputConfig !== undefined) next.inputConfig = row.inputConfig;
    return next;
  };

  /** Ids map to their FIRST position, matching the renderer's de-duplication. */
  const rebuildLookups = (from: number) => {
    for (const [id, index] of indexById) {
      if (index >= from) indexById.delete(id);
    }
    for (const i of loadedPositions()) {
      if (i < from) continue;
      const id = ids[i];
      if (id !== undefined && !indexById.has(id)) indexById.set(id, i);
    }
  };

  /**
   * Carry the body-derived facts a directory refresh cannot supply.
   *
   * A container-backed directory row omits `itemCount`/`planCount` (the adapter
   * reads them only when they are free), so a refresh of an already-hydrated
   * row would otherwise drop the real counts. Placeholder heights and the
   * empty-assistant test read them long after the body is evicted, and
   * `rowChanged` compares them.
   */
  const carryBodyFacts = (old: TurnIndexRow | undefined, next: TurnIndexRow): TurnIndexRow => {
    if (!old) return next;
    if (next.itemCount === undefined && old.itemCount !== undefined) next.itemCount = old.itemCount;
    if (next.planCount === undefined && old.planCount !== undefined) next.planCount = old.planCount;
    return next;
  };

  /**
   * Whether a directory refresh actually changed the turn's index facts.
   *
   * Counts are compared only once `carryBodyFacts` has filled the ones the
   * refresh did not carry: comparing a hydrated row's real count against the
   * directory's `undefined` reported a change on every refresh, which bumped
   * every hydrated turn's content epoch and re-read its body.
   */
  const rowChanged = (old: TurnIndexRow | undefined, next: TurnIndexRow): boolean => {
    if (!old) return true;
    return (
      old.id !== next.id ||
      old.role !== next.role ||
      old.timestamp !== next.timestamp ||
      old.status !== next.status ||
      old.read !== next.read ||
      old.finished !== next.finished ||
      old.endedAt !== next.endedAt ||
      old.sendStatus !== next.sendStatus ||
      old.userTurnId !== next.userTurnId ||
      old.acpTurnId !== next.acpTurnId ||
      old.startedAt !== next.startedAt ||
      old.permissionWaitMs !== next.permissionWaitMs ||
      old.threadRoots !== next.threadRoots ||
      old.itemCount !== next.itemCount ||
      old.planCount !== next.planCount
    );
  };

  /**
   * Hydrate a group of ids (already pinned by the caller if leased).
   *
   * A body read is accepted only under the token it captured. A result that a
   * newer content/structural change invalidated is dropped and re-read, so an
   * active lease never ends with a hole and a stale body never overwrites the
   * newer row. Unrelated turns' tokens are untouched.
   *
   * There is no fixed retry cap: an active request stays owned until every
   * requested identity is filled or reaches a terminal state (missing, read
   * error, release, dispose). Each pass yields first, so event handling and
   * other work interleave instead of the loop starving them.
   */
  const hydrateIds = async (
    targets: readonly string[],
    emitEvents: boolean,
    cancelled?: () => boolean
  ): Promise<void> => {
    let pending = [...new Set(targets)].filter((id) => !isUnloadedTurnId(id));
    let pass = 0;
    while (pending.length > 0) {
      if (disposed || cancelled?.()) return;
      if (pass > 0) await yieldToEventLoop();
      pass += 1;
      const stale: string[] = [];
      const nextPending: string[] = [];
      for (let start = 0; start < pending.length; start += hydrateChunkSize) {
        if (start > 0) await yieldToEventLoop();
        if (disposed || cancelled?.()) return;
        const chunk = pending.slice(start, start + hydrateChunkSize);
        const tokens = chunk.map((id) => turnToken(id));
        let reads: readonly SessionTurnRead[];
        if (readBatch) {
          // Batch Roost/remote turn body reads into one IndexedDB/RPC transaction
          // per chunk instead of N individual `readTurn` calls.
          reads = await readBatch(chunk);
        } else {
          const pendingReads: Promise<SessionTurnRead>[] = [];
          let sliceStarted = workNow();
          for (const id of chunk) {
            if (pendingReads.length > 0 && workNow() - sliceStarted >= workBudgetMs) {
              await yieldToEventLoop();
              if (disposed || cancelled?.()) return;
              sliceStarted = workNow();
            }
            const read = Promise.resolve(readBody(id));
            // Observe rejections during yields; Promise.all still propagates them.
            void read.catch(() => {});
            pendingReads.push(read);
          }
          reads = await Promise.all(pendingReads);
        }
        if (disposed || cancelled?.()) return;
        let lo = Infinity;
        let hi = -1;
        const positions: number[] = [];
        reads.forEach((read, index) => {
          const id = chunk[index]!;
          if (!acceptsToken(id, tokens[index]!)) {
            // Invalidated while pending: drop it, but keep it for the retry pass
            // when the turn is still present.
            stale.push(id);
            return;
          }
          if (read.state !== 'ready') {
            // The turn vanished under us: drop the stale body; the directory row
            // already reflects the current state.
            deleteHydrated(id);
            return;
          }
          const turn = displayBody(read);
          if (hydrated.get(id) === turn) return;
          const pos = indexById.get(id);
          setHydrated(id, turn);
          if (pos === undefined) return;
          rows[pos] = withBodyFacts(rows[pos]!, turn);
          lo = Math.min(lo, pos);
          hi = Math.max(hi, pos);
          positions.push(pos);
        });
        evict();
        if (!emitEvents || hi < 0) continue;
        bump();
        emit({ kind: 'changed', ids: positions.map((pos) => ids[pos]!) });
      }
      if (disposed || cancelled?.()) return;
      for (const id of stale) {
        if (indexById.has(id)) nextPending.push(id);
      }
      pending = nextPending;
    }
  };

  /**
   * Hydrate the tail from the end backwards within `budget` items. Anything
   * left over is picked up by the idle pass, which runs tail-first.
   */
  const ensureTailHydrated = async (budget: number, emitEvents: boolean): Promise<boolean> => {
    let spent = 0;
    let deferred = false;
    const targets: string[] = [];
    for (let i = ids.length - 1; i >= tailStart(); i -= 1) {
      const id = ids[i];
      if (id === undefined || isUnloadedTurnId(id)) continue;
      if (hydrated.has(id)) continue;
      const weight = Math.max(1, rows[i]?.itemCount ?? 0);
      // The newest turn is always admitted; a turn that alone exceeds what is
      // left waits for the next pass.
      if (spent > 0 && spent + weight > budget) {
        deferred = true;
        continue;
      }
      spent += weight;
      targets.push(id);
    }
    if (targets.length > 0) await hydrateIds(targets.reverse(), emitEvents);
    return deferred;
  };

  // Idle work only fills the retained tail. Offscreen summaries are produced
  // by explicit window/outline leases, never by scanning the entire history.
  const scheduleIdleRetry = () => {
    if (disposed || idleRetryTimer) return;
    const delay = idleRetryDelayMs;
    idleRetryDelayMs = Math.min(2_000, idleRetryDelayMs * 2);
    idleRetryTimer = setTimeout(() => {
      idleRetryTimer = undefined;
      scheduleIdlePass();
    }, delay);
  };

  const runIdleChunk = async () => {
    if (disposed) return;
    let deferred: boolean;
    try {
      deferred = await ensureTailHydrated(IDLE_CHUNK_ITEMS, true);
    } catch {
      resolveReady();
      scheduleIdleRetry();
      return;
    }
    if (disposed) return;
    idleRetryDelayMs = 50;
    if (deferred) scheduleIdlePass();
    else resolveReady();
  };

  const scheduleIdlePass = () => {
    if (disposed || idleCancel) return;
    if (idleRetryTimer) {
      clearTimeout(idleRetryTimer);
      idleRetryTimer = undefined;
    }
    idleCancel = scheduleIdle(() => {
      idleCancel = null;
      void runIdleChunk();
    });
  };

  // ---- change application ------------------------------------------------------

  // A failed eager read must not suppress the directory change or immediately
  // start another idle read while its retry is pending.
  const hydrateStructuralTail = async (): Promise<boolean> => {
    try {
      await ensureTailHydrated(hydrateItemBudget, false);
      return true;
    } catch {
      scheduleIdleRetry();
      return false;
    }
  };

  const applyHydratedReplacement = async (idsToReRead: readonly string[]): Promise<void> => {
    const size = readBatch ? hydrateChunkSize : 1;
    let pending = [...new Set(idsToReRead)];
    let pass = 0;
    // Keep ownership until every identity is current or terminal; yield between retries.
    while (pending.length > 0) {
      if (disposed) return;
      if (pass > 0) await yieldToEventLoop();
      pass += 1;
      const stale: string[] = [];
      const nextPending: string[] = [];
      const loPositions: number[] = [];
      let sliceStarted = workNow();
      for (let start = 0; start < pending.length; start += size) {
        if (start > 0 && (readBatch || workNow() - sliceStarted >= workBudgetMs)) {
          await yieldToEventLoop();
          if (disposed) return;
          sliceStarted = workNow();
        }
        const chunk = pending.slice(start, start + size);
        const tokens = chunk.map(turnToken);
        let reads: readonly SessionTurnRead[];
        try {
          reads = readBatch ? await readBatch(chunk) : [await readBody(chunk[0]!)];
        } catch {
          for (const id of chunk) if (indexById.has(id)) dirtyIds.add(id);
          scheduleFlushRetry();
          continue;
        }
        if (disposed) return;
        for (const [i, id] of chunk.entries()) {
          if (!acceptsToken(id, tokens[i]!)) {
            stale.push(id);
            continue;
          }
          const read = reads[i];
          if (!read || read.state !== 'ready') {
            deleteHydrated(id);
            continue;
          }
          const turn = displayBody(read);
          const pos = indexById.get(id);
          setHydrated(id, turn);
          if (pos !== undefined) {
            rows[pos] = withBodyFacts(rows[pos]!, turn);
            loPositions.push(pos);
          }
        }
      }
      if (disposed) return;
      if (loPositions.length > 0) {
        evict();
        bump();
        emit({ kind: 'changed', ids: loPositions.map((pos) => ids[pos]!) });
      }
      if (stale.length === 0) return;
      for (const id of stale) if (indexById.has(id)) nextPending.push(id);
      pending = nextPending;
    }
  };

  /**
   * Apply one `changed` range. The directory rows decide whether the range is
   * structural: any position whose id changed (or the length changed) means
   * membership/order moved, so everything at and after the first mismatch is
   * re-keyed and a `structure` event fires — including same-length
   * replacements.
   */
  const applyChange = async (
    from: number,
    entries: readonly SessionDirectoryRow[],
    authoritativeCount: number,
    /**
     * The turn ids the reader reported as changed, when the flush came from a
     * content notification. A directory row cannot tell whether a body changed
     * — a grown text item moves no scalar — so this is the only authority for
     * invalidating a body. `undefined` means "assume every entry changed",
     * which is what a structural refresh needs.
     */
    reportedIds?: ReadonlySet<string>
  ): Promise<void> => {
    let structuralFrom = Infinity;
    for (const [offset, entry] of entries.entries()) {
      const pos = entry.position ?? from + offset;
      const id = rowFromDirectory(entry, pos).id;
      if (pos >= ids.length || ids[pos] !== id) {
        structuralFrom = Math.min(structuralFrom, pos);
      }
    }
    // `to` is the range endpoint the adapter reported, never the authoritative
    // length: a content change to an early turn ends its range well before the
    // list end. Membership changes come from the reader's own count (append or
    // delete) plus id mismatches inside the re-read range, so a narrow content
    // event never truncates the visible directory. The count is read coherently
    // with the directory by `flushDirty`, so a later append cannot pair a new
    // length with an old row set.
    if (authoritativeCount !== ids.length) {
      structuralFrom = Math.min(structuralFrom, Math.min(from, ids.length, authoritativeCount));
    }
    const structural = Number.isFinite(structuralFrom);
    if (structural && reportedIds === undefined) {
      structuralFrom = Math.min(structuralFrom, from, ids.length, authoritativeCount);
    }
    const expectedLength = Math.max(0, authoritativeCount - structuralFrom);
    const completeSlice =
      entries.length === expectedLength &&
      entries.every((entry, offset) => entry.position === structuralFrom + offset);
    if (structural && (pagedReader || reportedIds !== undefined || !completeSlice)) {
      structureEpoch += 1;
      mergeDirty(
        Math.min(structuralFrom, ids.length, authoritativeCount),
        Math.max(authoritativeCount, ids.length)
      );
      return;
    }

    if (!structural) {
      const becameReady = !directoryInitialized;
      if (becameReady) {
        directoryInitialized = true;
        structureEpoch += 1;
      }
      const toReRead: string[] = [];
      const evictedChanges: number[] = [];
      const indexIds: string[] = [];
      let touched = false;
      for (const [offset, entry] of entries.entries()) {
        const pos = entry.position ?? from + offset;
        if (pagedReader && pos >= 0 && pos < pageTotalCount) {
          pagedDirectoryRows.set(pos, entry);
        }
        const row = carryBodyFacts(rows[pos], rowFromDirectory(entry, pos));
        const old = rows[pos];
        // A turn the notification did not name kept its body: re-reading it
        // would cost a full materialization and hand the renderer a new object
        // for a turn nothing changed.
        const bodyChanged = reportedIds === undefined || reportedIds.has(row.id);
        const indexChanged = rowChanged(old, row);
        if (!bodyChanged && !indexChanged) continue;
        if (bodyChanged && old && !hydrated.has(old.id) && old.summary !== undefined) {
          // Drop stale previews; the next explicit read will recompute them.
          row.summary = undefined;
        }
        if (bodyChanged || indexChanged) {
          // A reported turn always takes the fresh row: `rowChanged` compares
          // only the facts it can compare, and a user turn's send configuration
          // is a deferred projection that cannot be diffed without forcing it.
          // A turn nothing reported keeps its object — placeholder items and
          // Virtua rows are keyed by that identity.
          rows[pos] = row;
          if (row.id !== old?.id) rebuildLookups(pos);
        }
        if (bodyChanged) {
          // Invalidate only the turn(s) the reader named, so an unrelated
          // turn's in-flight body read is not cancelled.
          bumpTurn(row.id);
          if (hydrated.has(row.id)) toReRead.push(row.id);
          else evictedChanges.push(pos);
        }
        touched = true;
        indexIds.push(row.id);
      }
      if (!touched) {
        if (reportedIds === undefined) structuralFlushing = false;
        if (becameReady) {
          bump();
          emit({ kind: 'structure', from: 0, to: ids.length });
          wakeDirectoryLeases();
        } else if (reportedIds === undefined && isDirectoryReady()) {
          emit({ kind: 'structure', from: 0, to: 0 });
          wakeDirectoryLeases();
        }
        return;
      }
      bump();
      emit({ kind: 'changed', ids: [], indexIds });
      // Index notifications also occur for summary maintenance. A storage
      // content edit must separately invalidate body-derived facts even when
      // this view no longer holds the body. Otherwise an old goal/file diff
      // stays cached forever in derivations outside the hydrated tail.
      if (evictedChanges.length > 0)
        emit({ kind: 'changed', ids: evictedChanges.map((pos) => ids[pos]!) });
      if (toReRead.length > 0) await applyHydratedReplacement(toReRead);
      if (disposed) return;
      if (reportedIds === undefined) {
        structuralFlushing = false;
        if (isDirectoryReady()) {
          emit({ kind: 'structure', from: 0, to: 0 });
          wakeDirectoryLeases();
        }
      } else if (becameReady) {
        wakeDirectoryLeases();
      }
      return;
    }

    // Structural: everything at/after the first mismatch is replaced wholesale,
    // but ids that survive (they only moved) keep their bodies and pins — a
    // lease on another viewport's turns is never released by someone else's
    // insert/delete.
    const fromIndex = structuralFrom;
    structureEpoch += 1;
    const surviving = new Set<string>();
    for (const entry of entries) surviving.add(rowFromDirectory(entry).id);
    const oldById = new Map<string, TurnIndexRow>();
    for (let i = fromIndex; i < ids.length; i += 1) {
      const existing = rows[i]!;
      oldById.set(existing.id, existing);
      if (surviving.has(existing.id)) continue;
      deleteHydrated(existing.id);
      pins.delete(existing.id);
    }
    rows.length = fromIndex;
    ids.length = fromIndex;
    const touchedSurvivors = new Set<string>();
    for (const [offset, entry] of entries.entries()) {
      const pos = entry.position ?? fromIndex + offset;
      const row = rowFromDirectory(entry, pos);
      // A mixed batch (content edit + structural edit) carries content changes
      // to turns that survive the structural edit; their bodies must refresh.
      if (rowChanged(oldById.get(row.id), row)) bumpTurn(row.id);
      rows[pos] = row;
      ids[pos] = row.id;
      if (hydrated.has(row.id)) touchedSurvivors.add(row.id);
    }
    directoryInitialized = true;
    rebuildLookups(fromIndex);
    evict();
    // Re-read the hydrated/pinned turns whose membership is still present but
    // whose position may have changed, plus the fresh tail.
    const tailReady = await hydrateStructuralTail();
    if (disposed) return;
    if (touchedSurvivors.size > 0) {
      await applyHydratedReplacement([...touchedSurvivors]);
      if (disposed) return;
    }
    structuralFlushing = false;
    bump();
    emit({ kind: 'structure', from: fromIndex, to: ids.length });
    wakeDirectoryLeases();
    if (tailReady) scheduleIdlePass();
  };

  const mergeDirty = (from: number, to: number, affected?: readonly string[]) => {
    if (dirtyFrom > dirtyTo) dirtyStructureIds = new Set();
    if (!affected?.length) dirtyStructureIds = undefined;
    else if (dirtyStructureIds) {
      for (const id of affected) dirtyStructureIds.add(id);
      if (dirtyStructureIds.size >= SESSION_HISTORY_READ_MAX_PAGE) dirtyStructureIds = undefined;
    }
    dirtyFrom = Math.min(dirtyFrom, from);
    dirtyTo = Math.max(dirtyTo, to);
  };

  /**
   * A backend read failure must leave the notification dirty without spinning
   * the flush loop.  The observer remains live, so a later change can also
   * wake the flush; the bounded retry covers a quiet backend that recovers
   * without another notification.
   */
  const scheduleFlushRetry = () => {
    if (disposed || flushRetryTimer) return;
    flushRetryPending = true;
    const delay = flushRetryDelayMs;
    flushRetryDelayMs = Math.min(1_000, flushRetryDelayMs * 2);
    flushRetryTimer = setTimeout(() => {
      flushRetryTimer = undefined;
      flushRetryPending = false;
      void flushDirty();
    }, delay);
  };

  const noteFlushSuccess = () => {
    if (!flushRetryPending) flushRetryDelayMs = 50;
  };

  /**
   * Contiguous `[lo, hi)` runs covering `positions`, so scattered targets still
   * read in as few directory calls as they have runs — and never read the rows
   * between two distant runs.
   */
  const runsOf = (positions: readonly number[]): [number, number][] => {
    const sorted = [...new Set(positions)].sort((a, b) => a - b);
    const runs: [number, number][] = [];
    for (const position of sorted) {
      const last = runs[runs.length - 1];
      if (last && position === last[1]) last[1] = position + 1;
      else runs.push([position, position + 1]);
    }
    return runs;
  };

  let pagedDirectoryRows = new Map<number, SessionDirectoryRow>();

  const readPagedWindow = async (
    targetCount: number,
    throughPosition?: number
  ): Promise<SessionHistoryDirectoryPage> => {
    if (!pagedReader) throw new Error('History reader does not support older pages');
    const first = await pagedReader.readLatest(
      clampDirectoryPageLimit(Math.min(500, Math.max(1, targetCount)))
    );
    validatePage(first, true);
    if (!isPositionalPage(first)) return first;
    const pages: (SessionHistoryDirectoryPage & {
      readonly startPosition: number;
      readonly totalCount: number;
    })[] = [first];
    const desiredStart = Math.max(
      0,
      throughPosition === undefined
        ? first.totalCount - Math.max(1, targetCount)
        : Math.min(throughPosition, first.totalCount)
    );
    let cursor = first.cursor;
    while (pages[0]!.startPosition > desiredStart && cursor) {
      const older = await pagedReader.readOlder(
        cursor,
        clampDirectoryPageLimit(Math.min(500, pages[0]!.startPosition - desiredStart))
      );
      validatePage(older);
      const newer = pages[0]!;
      if (
        !isPositionalPage(older) ||
        older.totalCount !== first.totalCount ||
        older.startPosition + older.rows.length !== newer.startPosition
      ) {
        throw new Error('History directory pages are not contiguous');
      }
      pages.unshift(older);
      cursor = older.cursor;
    }
    const oldest = pages[0]!;
    return {
      ...first,
      startPosition: oldest.startPosition,
      rows: pages.flatMap((page) => page.rows),
      hasMoreOlder: oldest.hasMoreOlder,
      cursor: oldest.cursor,
    };
  };

  const applyCursorOlderPage = (
    page: SessionHistoryDirectoryPage,
    expectedStructureEpoch?: number
  ): boolean => {
    if (expectedStructureEpoch !== undefined && structureEpoch !== expectedStructureEpoch) {
      return false;
    }
    const previousCursor = olderCursor;
    const previousHasMore = hasMoreOlder;
    const seen = new Set(indexById.keys());
    const prependedRows: TurnIndexRow[] = [];
    const prependedIds: string[] = [];
    for (const [offset, entry] of page.rows.entries()) {
      const row = rowFromDirectory(entry, offset);
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      prependedRows.push(row);
      prependedIds.push(row.id);
    }
    const nextCursor = page.hasMoreOlder ? page.cursor : null;
    const nextHasMore = page.hasMoreOlder && nextCursor !== null;
    if (prependedRows.length === 0) {
      if (nextHasMore && nextCursor === previousCursor) {
        hasMoreOlder = false;
        olderCursor = null;
        structureEpoch += 1;
        bump();
        emit({ kind: 'structure', from: 0, to: ids.length });
        wakeDirectoryLeases();
        return false;
      }
      hasMoreOlder = nextHasMore;
      olderCursor = nextCursor;
      if (previousHasMore !== nextHasMore) {
        structureEpoch += 1;
        bump();
        emit({ kind: 'structure', from: 0, to: ids.length });
        wakeDirectoryLeases();
        return true;
      }
      return nextCursor !== previousCursor;
    }
    rows = [...prependedRows, ...rows];
    ids = [...prependedIds, ...ids];
    absoluteStart = 0;
    olderCursor = nextCursor;
    hasMoreOlder = nextHasMore;
    rebuildLookups(0);
    structureEpoch += 1;
    bump();
    emit({ kind: 'structure', from: 0, to: ids.length });
    wakeDirectoryLeases();
    return true;
  };

  const applyCursorWindow = async (
    nextEntries: readonly SessionDirectoryRow[],
    nextHasMoreOlder: boolean,
    nextOlderCursor: string | null,
    pageOptions: {
      readonly refreshSurvivors?: boolean;
      readonly expectedStructureEpoch?: number;
      readonly rebasing?: boolean;
      readonly rebaseEpochAtStart?: number;
    } = {}
  ): Promise<boolean> => {
    if (
      pageOptions.expectedStructureEpoch !== undefined &&
      structureEpoch !== pageOptions.expectedStructureEpoch
    ) {
      return false;
    }
    const previousById = new Map<string, TurnIndexRow>();
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i];
      if (id !== undefined) previousById.set(id, rows[i]!);
    }
    const previousIds = [...ids];
    const nextRows: TurnIndexRow[] = [];
    const nextIds: string[] = [];
    const nextIdSet = new Set<string>();
    for (const [index, entry] of nextEntries.entries()) {
      const built = rowFromDirectory(entry, index);
      if (nextIdSet.has(built.id)) continue;
      nextIdSet.add(built.id);
      const old = previousById.get(built.id);
      const row = carryBodyFacts(old, built);
      nextRows.push(old && !pageOptions.refreshSurvivors && !rowChanged(old, row) ? old : row);
      nextIds.push(row.id);
    }

    const resolvedNextCursor = nextHasMoreOlder ? nextOlderCursor : null;
    const structureChanged =
      previousIds.length !== nextIds.length ||
      previousIds.some((id, index) => id !== nextIds[index]) ||
      hasMoreOlder !== (nextHasMoreOlder && resolvedNextCursor !== null) ||
      olderCursor !== resolvedNextCursor;
    const structuralSignal =
      structureChanged || !directoryInitialized || pageOptions.rebasing === true || rebasePending;

    const minLen = Math.min(previousIds.length, nextIds.length);
    let structureFrom = minLen;
    for (let i = 0; i < minLen; i += 1) {
      if (previousIds[i] !== nextIds[i]) {
        structureFrom = i;
        break;
      }
    }
    if (structureFrom === nextIds.length && previousIds.length === nextIds.length) {
      structureFrom = 0;
    }

    const touchedSurvivors: string[] = [];
    const changedIds: string[] = [];
    for (let index = 0; index < nextRows.length; index += 1) {
      const row = nextRows[index]!;
      const old = previousById.get(row.id);
      const refresh = pageOptions.refreshSurvivors === true && old !== undefined;
      if (rowChanged(old, row) || refresh) {
        bumpTurn(row.id);
        changedIds.push(row.id);
        if (hydrated.has(row.id)) touchedSurvivors.push(row.id);
        else row.summary = undefined;
      }
    }
    for (const id of previousById.keys()) {
      if (nextIdSet.has(id)) continue;
      deleteHydrated(id);
      pins.delete(id);
      bumpTurn(id);
    }

    rows = nextRows;
    ids = nextIds;
    directoryInitialized = true;
    absoluteStart = 0;
    olderCursor = resolvedNextCursor;
    hasMoreOlder = nextHasMoreOlder && olderCursor !== null;
    if (
      pageOptions.rebaseEpochAtStart === undefined ||
      rebaseEpoch === pageOptions.rebaseEpochAtStart
    ) {
      rebasePending = false;
    }
    rebuildLookups(0);
    evict();
    if (structuralSignal) structureEpoch += 1;
    const tailReady = !structuralSignal || (await hydrateStructuralTail());
    if (disposed) return false;
    if (touchedSurvivors.length > 0) await applyHydratedReplacement(touchedSurvivors);
    if (disposed) return false;
    const touchedSet = new Set(touchedSurvivors);
    const preStructureEvictedChanges =
      structuralSignal && structureFrom > 0
        ? changedIds.filter((id) => {
            const pos = indexById.get(id);
            return pos !== undefined && pos < structureFrom && !touchedSet.has(id);
          })
        : [];
    if (structuralSignal || pageOptions.refreshSurvivors === true) structuralFlushing = false;
    bump();
    if (preStructureEvictedChanges.length > 0) {
      emit({
        kind: 'changed',
        ids: preStructureEvictedChanges,
        indexIds: [...nextIds],
      });
    }
    emit(
      structuralSignal
        ? { kind: 'structure', from: structureFrom, to: ids.length }
        : {
            kind: 'changed',
            ids: changedIds,
            indexIds: [...nextIds],
          }
    );
    wakeDirectoryLeases();
    if (tailReady) scheduleIdlePass();
    return true;
  };

  const applyPagedWindow = async (
    page: SessionHistoryDirectoryPage,
    pageOptions: {
      readonly refreshSurvivors?: boolean;
      readonly clearFrom?: number;
      /** Membership epoch captured when the page read started. */
      readonly expectedStructureEpoch?: number;
    } = {}
  ): Promise<boolean> => {
    if (!isPositionalPage(page)) {
      cursorAddressed = true;
      return applyCursorWindow(page.rows, page.hasMoreOlder, page.cursor, {
        refreshSurvivors: pageOptions.refreshSurvivors,
        expectedStructureEpoch: pageOptions.expectedStructureEpoch,
      });
    }
    if (
      pageOptions.expectedStructureEpoch !== undefined &&
      structureEpoch !== pageOptions.expectedStructureEpoch
    ) {
      return false;
    }
    // Revealing an adjacent older page replaces sentinel slots only. Existing
    // positions, bodies and row identities remain valid; rebuilding the whole
    // directory here made reverse paging quadratic in conversation length.
    if (
      directoryInitialized &&
      page.totalCount === pageTotalCount &&
      page.startPosition + page.rows.length === absoluteStart &&
      pageOptions.clearFrom === undefined &&
      pageOptions.refreshSurvivors !== true
    ) {
      const previousStart = absoluteStart;
      for (const [offset, entry] of page.rows.entries()) {
        const position = entry.position ?? page.startPosition + offset;
        const oldId = ids[position];
        if (oldId && indexById.get(oldId) === position) indexById.delete(oldId);
        const row = rowFromDirectory(entry, position);
        pagedDirectoryRows.set(position, entry);
        rows[position] = row;
        ids[position] = row.id;
        const existing = indexById.get(row.id);
        if (existing === undefined || position < existing) indexById.set(row.id, position);
      }
      absoluteStart = page.startPosition;
      olderCursor = page.cursor;
      hasMoreOlder = absoluteStart > 0 && olderCursor !== null;
      structureEpoch += 1;
      bump();
      emit({ kind: 'structure', from: absoluteStart, to: previousStart });
      return true;
    }
    const previousOlderCursor = olderCursor;
    const previousLoaded = loadedPositions();
    const previousById = new Map<string, TurnIndexRow>();
    for (const position of previousLoaded) {
      const id = ids[position];
      if (id !== undefined) previousById.set(id, rows[position]!);
    }
    const previousIds = new Set(previousById.keys());
    if (pageOptions.clearFrom !== undefined) {
      for (const position of [...pagedDirectoryRows.keys()]) {
        if (position >= pageOptions.clearFrom) pagedDirectoryRows.delete(position);
      }
    }
    for (const position of [...pagedDirectoryRows.keys()]) {
      if (position >= page.totalCount) pagedDirectoryRows.delete(position);
    }
    for (const [offset, entry] of page.rows.entries()) {
      pagedDirectoryRows.set(entry.position ?? page.startPosition + offset, entry);
    }
    let nextAbsoluteStart = page.startPosition;
    for (const position of pagedDirectoryRows.keys()) {
      nextAbsoluteStart = Math.min(nextAbsoluteStart, position);
    }
    // A latest-page refresh can overlap a window whose older prefix was already
    // retained.  Its cursor points immediately before `page.startPosition`,
    // which is inside that retained prefix, so replacing the old cursor would
    // make the next reverse read overlap the prefix and fail its continuity
    // check.  Keep the cursor that belongs to the actual retained boundary;
    // if that boundary was loaded from position zero, the old null cursor wins.
    const retainedOlderPrefix = nextAbsoluteStart < page.startPosition;
    const nextOlderCursor = retainedOlderPrefix ? previousOlderCursor : page.cursor;
    const nextLoaded = [...pagedDirectoryRows.keys()].sort((a, b) => a - b);
    const nextRows: TurnIndexRow[] = new Array<TurnIndexRow>(page.totalCount);
    const nextIds: string[] = new Array<string>(page.totalCount);
    const reportedFrom = pageOptions.clearFrom ?? 0;
    for (const position of nextLoaded) {
      const storedEntry = pagedDirectoryRows.get(position)!;
      const old = previousById.get(idOfEntry(storedEntry, position));
      const row = carryBodyFacts(old, rowFromDirectory(storedEntry, position));
      nextRows[position] =
        old && position < reportedFrom && ids[position] === row.id && !rowChanged(old, row)
          ? old
          : row;
      nextIds[position] = row.id;
    }
    const nextIdSet = new Set<string>();
    for (const position of nextLoaded) nextIdSet.add(nextIds[position]!);
    const structureChanged =
      absoluteStart !== nextAbsoluteStart ||
      ids.length !== nextIds.length ||
      previousLoaded.length !== nextLoaded.length ||
      previousLoaded.some(
        (position, index) => position !== nextLoaded[index] || ids[position] !== nextIds[position]
      );
    const structuralSignal =
      structureChanged || !directoryInitialized || pageOptions.refreshSurvivors === true;
    let structureFrom = pageOptions.clearFrom ?? 0;
    if (absoluteStart !== nextAbsoluteStart)
      structureFrom = Math.min(structureFrom, absoluteStart, nextAbsoluteStart);
    for (const position of previousLoaded) {
      if (position >= structureFrom) break;
      if (ids[position] !== nextIds[position]) structureFrom = position;
    }
    for (const position of nextLoaded) {
      if (position >= structureFrom) break;
      if (ids[position] !== nextIds[position]) structureFrom = position;
    }
    const touchedSurvivors: string[] = [];
    for (const index of nextLoaded) {
      const row = nextRows[index]!;
      const old = previousById.get(row.id);
      const refresh =
        pageOptions.refreshSurvivors === true &&
        old !== undefined &&
        index >= (pageOptions.clearFrom ?? 0);
      if (rowChanged(old, row) || refresh) {
        bumpTurn(row.id);
        if (hydrated.has(row.id)) touchedSurvivors.push(row.id);
        else row.summary = undefined;
      }
    }
    for (const id of previousIds) {
      if (nextIdSet.has(id)) continue;
      deleteHydrated(id);
      pins.delete(id);
      bumpTurn(id);
    }

    rows = nextRows;
    ids = nextIds;
    directoryInitialized = true;
    absoluteStart = nextAbsoluteStart;
    pageTotalCount = page.totalCount;
    olderCursor = nextOlderCursor;
    hasMoreOlder = nextAbsoluteStart > 0 && nextOlderCursor !== null;
    rebuildLookups(0);
    evict();
    if (structuralSignal) structureEpoch += 1;
    const tailReady = !structuralSignal || (await hydrateStructuralTail());
    if (disposed) return false;
    if (touchedSurvivors.length > 0) await applyHydratedReplacement(touchedSurvivors);
    if (disposed) return false;
    if (structuralSignal) structuralFlushing = false;
    bump();
    emit(
      structuralSignal
        ? { kind: 'structure', from: structureFrom, to: ids.length }
        : {
            kind: 'changed',
            ids: touchedSurvivors,
            indexIds: page.rows.map(
              (row, index) => rowFromDirectory(row, page.startPosition + index).id
            ),
          }
    );
    wakeDirectoryLeases();
    if (tailReady) scheduleIdlePass();
    return true;
  };

  // An id-addressed append preserves every earlier row, body, fact and the
  // previous older cursor. Check the exact suffix against the previous tail:
  // concurrent insertions and branch changes must still take the full refresh.
  const applyCursorAppend = async (
    page: SessionHistoryDirectoryPage,
    affected: ReadonlySet<string>,
    body?: SessionTurn
  ): Promise<boolean> => {
    const from = ids.length;
    if (
      isPositionalPage(page) ||
      page.rows.length !== affected.size + 1 ||
      page.rows[0]?.state !== 'ready' ||
      page.rows[0].scalars?.id !== ids[from - 1] ||
      page.hasMoreOlder !== (from > 1 || hasMoreOlder)
    )
      return false;
    const remaining = new Set(affected);
    const appended: TurnIndexRow[] = [];
    for (const entry of page.rows.slice(1)) {
      if (entry.state !== 'ready' || !entry.scalars || !remaining.delete(entry.scalars.id))
        return false;
      appended.push(rowFromDirectory(entry, from + appended.length));
    }
    for (const row of appended) {
      indexById.set(row.id, ids.length);
      ids.push(row.id);
      rows.push(row);
    }
    if (body && appended.length === 1 && body.id === ids[from] && from >= tailStart()) {
      const turn = displayBody({ state: 'ready', turn: body });
      rows[from] = withBodyFacts(rows[from]!, turn);
      touch(body.id, turn);
    }
    structureEpoch++;
    const tailReady = await hydrateStructuralTail();
    if (disposed) return true;
    evict();
    structuralFlushing = false;
    bump();
    emit({ kind: 'structure', from, to: ids.length });
    wakeDirectoryLeases();
    if (tailReady) scheduleIdlePass();
    return true;
  };

  const flushStructural = async (from: number, to: number): Promise<void> => {
    const affected = dirtyStructureIds;
    dirtyStructureIds = undefined;
    if (pagedReader) {
      const structureBefore = structureEpoch;
      try {
        if (cursorAddressed) {
          const rebasing = rebasePending;
          const rebaseEpochAtStart = rebaseEpoch;
          const retainedCount = ids.length;
          if (
            !rebasing &&
            retainedCount &&
            affected &&
            affected.size + 1 <= (readerMaxDirectoryPage ?? Infinity) &&
            [...affected].every((id) => !indexById.has(id))
          ) {
            let suffix: SessionHistoryDirectoryPage;
            let body: SessionTurn | undefined;
            if (reader.readAppend && !displayReader && affected.size === 1) {
              const id = affected.values().next().value!;
              const token = turnToken(id);
              const result = await reader.readAppend(id);
              suffix = result.page;
              // A separate content edit can race a stable directory. Only
              // reuse the body while both its membership and content match.
              if (result.turn?.id === id && acceptsToken(id, token)) body = result.turn;
            } else {
              suffix = await pagedReader.readLatest(clampDirectoryPageLimit(affected.size + 1));
            }
            validatePage(suffix, true);
            if (disposed) return;
            if (structureEpoch !== structureBefore) {
              mergeDirty(from, to, [...affected]);
              return;
            }
            if (await applyCursorAppend(suffix, affected, body)) {
              noteFlushSuccess();
              return;
            }
          }
          const targetCount = rebasing
            ? initialDirectoryPageSize
            : Math.max(initialDirectoryPageSize, retainedCount);
          const firstLimit = clampDirectoryPageLimit(
            Math.min(targetCount, SESSION_HISTORY_READ_MAX_PAGE)
          );
          const latest = await pagedReader.readLatest(firstLimit);
          validatePage(latest, true);
          if (disposed) return;
          if (structureEpoch !== structureBefore) {
            mergeDirty(0, Math.max(ids.length, initialDirectoryPageSize));
            return;
          }
          if (isPositionalPage(latest)) {
            cursorAddressed = false;
            if (rebaseEpoch === rebaseEpochAtStart) rebasePending = false;
            const applied = await applyPagedWindow(latest, {
              refreshSurvivors: true,
              clearFrom: Math.max(0, from),
              expectedStructureEpoch: structureBefore,
            });
            if (applied) noteFlushSuccess();
            return;
          }
          const pageStack: (readonly SessionDirectoryRow[])[] = [latest.rows];
          let collectedCount = latest.rows.length;
          let nextHasMore = latest.hasMoreOlder;
          let nextCursor = latest.cursor;
          let desiredCount = targetCount;
          if (!rebasing && ids.length > 0 && latest.rows.length > 0) {
            const latestFirstId = rowFromDirectory(latest.rows[0]!, 0).id;
            const overlapIndex = ids.indexOf(latestFirstId);
            if (overlapIndex > 0) {
              desiredCount = Math.max(desiredCount, latest.rows.length + overlapIndex);
            }
          }
          while (!rebasing && nextHasMore && nextCursor && collectedCount < desiredCount) {
            const remaining = clampDirectoryPageLimit(
              Math.min(SESSION_HISTORY_READ_MAX_PAGE, desiredCount - collectedCount)
            );
            const older = await pagedReader.readOlder(nextCursor, remaining);
            validatePage(older);
            if (disposed) return;
            if (structureEpoch !== structureBefore) {
              mergeDirty(0, Math.max(ids.length, DIRECTORY_PAGE_SIZE));
              return;
            }
            if (older.rows.length > 0) {
              pageStack.push(older.rows);
              collectedCount += older.rows.length;
            }
            const progressed = older.rows.length > 0 || older.cursor !== nextCursor;
            nextHasMore = older.hasMoreOlder && older.cursor !== null && progressed;
            nextCursor = nextHasMore ? older.cursor : null;
            if (!progressed) break;
          }
          const mergedEntries = pageStack.length === 1 ? latest.rows : pageStack.reverse().flat();
          const applied = await applyCursorWindow(mergedEntries, nextHasMore, nextCursor, {
            refreshSurvivors: true,
            expectedStructureEpoch: structureBefore,
            rebasing,
            rebaseEpochAtStart,
          });
          if (applied) noteFlushSuccess();
          return;
        }
        // A missed notification or branch rewrite invalidates loaded rows, not
        // the unloaded prefix. Rebuild only as far back as the retained window.
        const page = await readPagedWindow(
          DIRECTORY_PAGE_SIZE,
          pagedDirectoryRows.size > 0 ? Math.max(absoluteStart, from) : undefined
        );
        if (disposed) return;
        if (structureEpoch !== structureBefore) {
          mergeDirty(0, Math.max(ids.length, DIRECTORY_PAGE_SIZE));
          return;
        }
        const applied = await applyPagedWindow(page, {
          refreshSurvivors: true,
          clearFrom: Math.max(0, from),
          expectedStructureEpoch: structureBefore,
        });
        if (applied) noteFlushSuccess();
      } catch {
        mergeDirty(0, Math.max(ids.length, DIRECTORY_PAGE_SIZE));
        scheduleFlushRetry();
      }
      return;
    }
    // A structural refresh re-reads and re-keys the whole range, which subsumes
    // any content target inside it.
    for (const id of [...dirtyIds]) {
      const position = indexById.get(id);
      if (position !== undefined && position >= from && position < to) dirtyIds.delete(id);
    }
    // Read the directory and the count as ONE observation: capture the
    // membership epoch first, and if a structural change lands before the
    // pair is ready, re-dirty the window so the next iteration re-reads a
    // coherent pair instead of pairing old rows with a newer length.
    const structureBefore = structureEpoch;
    let entries: readonly SessionDirectoryRow[];
    let count: number;
    try {
      count = await reader.count();
      entries = await reader.readDirectory(from, Math.max(to, count));
    } catch {
      mergeDirty(from, to);
      scheduleFlushRetry();
      return;
    }
    if (disposed) return;
    if (structureEpoch !== structureBefore) {
      mergeDirty(from, to);
      return;
    }
    await applyChange(from, entries, count);
    noteFlushSuccess();
  };

  const flushContent = async (): Promise<void> => {
    const reported = new Set(dirtyIds);
    dirtyIds.clear();
    if (pagedReader && cursorAddressed) {
      const targets = [...reported].filter((id) => indexById.has(id));
      if (targets.length === 0) return;
      const tokens = targets.map((id) => turnToken(id));
      let reads: readonly SessionTurnRead[];
      try {
        reads = readBatch
          ? await readBatch(targets)
          : await Promise.all(targets.map((id) => readBody(id)));
      } catch {
        for (const id of reported) dirtyIds.add(id);
        scheduleFlushRetry();
        return;
      }
      if (disposed) return;
      const updatedIds: string[] = [];
      let needsStructure = false;
      for (let i = 0; i < targets.length; i += 1) {
        const id = targets[i]!;
        const read = reads[i];
        if (!acceptsToken(id, tokens[i]!)) {
          dirtyIds.add(id);
          continue;
        }
        if (!read || read.state !== 'ready') {
          needsStructure = true;
          continue;
        }
        const pos = indexById.get(id);
        if (pos === undefined) continue;
        const turn = displayBody(read);
        rows[pos] = withBodyFacts(rows[pos]!, turn);
        if (hydrated.has(id) || pos >= tailStart()) {
          touch(id, turn);
        }
        updatedIds.push(id);
      }
      if (needsStructure) {
        structureEpoch += 1;
        mergeDirty(0, Math.max(ids.length, DIRECTORY_PAGE_SIZE));
        return;
      }
      if (updatedIds.length > 0) {
        evict();
        bump();
        emit({ kind: 'changed', ids: updatedIds, indexIds: updatedIds });
      }
      noteFlushSuccess();
      return;
    }
    const positions: number[] = [];
    let lowest = ids.length;
    for (const id of reported) {
      const position = indexById.get(id);
      if (position === undefined) continue;
      positions.push(position);
      if (position < lowest) lowest = position;
    }
    if (positions.length === 0) return;
    const structureBefore = structureEpoch;
    let count: number;
    try {
      count = await reader.count();
    } catch {
      for (const id of reported) dirtyIds.add(id);
      scheduleFlushRetry();
      return;
    }
    if (disposed) return;
    // A content notification must not move membership. If the length changed
    // anyway, re-key structurally rather than splicing rows from a sparse read.
    if (count !== (pagedReader ? pageTotalCount : ids.length)) {
      structureEpoch += 1;
      mergeDirty(
        count < ids.length ? 0 : lowest,
        pagedReader ? ids.length : Math.max(count, ids.length)
      );
      return;
    }
    for (const [lo, hi] of runsOf(positions)) {
      if (disposed) return;
      let entries: readonly SessionDirectoryRow[];
      try {
        entries = await reader.readDirectory(lo, hi);
      } catch {
        for (const id of reported) dirtyIds.add(id);
        scheduleFlushRetry();
        return;
      }
      if (disposed) return;
      if (structureEpoch !== structureBefore) {
        mergeDirty(lo, ids.length);
        return;
      }
      await applyChange(lo, entries, pagedReader ? ids.length : count, reported);
    }
    noteFlushSuccess();
  };

  const flushDirty = (): Promise<void> => {
    if (activeFlushPromise) return activeFlushPromise;
    if (disposed || flushRetryPending || (dirtyFrom > dirtyTo && dirtyIds.size === 0)) {
      return Promise.resolve();
    }
    let settled = false;
    const run = (async () => {
      try {
        while (dirtyFrom <= dirtyTo || dirtyIds.size > 0) {
          if (disposed) break;
          if (flushRetryPending) return;
          if (dirtyFrom <= dirtyTo) {
            const from = dirtyFrom;
            const to = dirtyTo;
            structuralFlushing = true;
            dirtyFrom = Infinity;
            dirtyTo = -1;
            try {
              await flushStructural(from, to);
            } finally {
              structuralFlushing = false;
            }
            continue;
          }
          await flushContent();
        }
      } finally {
        settled = true;
        activeFlushPromise = undefined;
      }
    })();
    if (!settled) activeFlushPromise = run;
    return run;
  };

  const onDataChange = (change: SessionDataChange) => {
    if (disposed) return;
    lastUpdateAt = now();
    if (!initialApplied) {
      pendingChanges.push(change);
      return;
    }
    if (change.kind === 'structure') {
      // Fence pending membership/body reads before the directory refresh starts.
      structureEpoch++;
      mergeDirty(
        change.from ?? 0,
        change.to ?? Math.max(ids.length, DIRECTORY_PAGE_SIZE),
        change.ids
      );
    } else {
      // Positions are resolved at flush time, not here: an id's position can
      // move between the notification and the refresh.
      for (const id of change.ids) {
        bumpTurn(id);
        dirtyIds.add(id);
      }
    }
    void flushDirty();
  };

  const buildInitial = (
    entries: readonly SessionDirectoryRow[],
    { emitStructure = true }: { emitStructure?: boolean } = {}
  ) => {
    if (pagedReader && cursorAddressed) {
      rows = entries.map((entry, idx) => rowFromDirectory(entry, idx));
      ids = rows.map((row) => row.id);
      absoluteStart = 0;
    } else if (pagedReader) {
      pagedDirectoryRows.clear();
      for (const [offset, entry] of entries.entries()) {
        const pos = entry.position ?? absoluteStart + offset;
        pagedDirectoryRows.set(pos, entry);
      }
      rows = new Array<TurnIndexRow>(pageTotalCount);
      ids = new Array<string>(pageTotalCount);
      absoluteStart = entries[0]?.position ?? pageTotalCount;
      for (const [offset, entry] of entries.entries()) {
        const pos = entry.position ?? absoluteStart + offset;
        const row = rowFromDirectory(entry, pos);
        rows[pos] = row;
        ids[pos] = row.id;
      }
    } else {
      for (const [offset, entry] of entries.entries()) {
        const pos = entry.position ?? offset;
        const row = rowFromDirectory(entry, pos);
        rows[pos] = row;
        ids[pos] = row.id;
      }
    }
    rebuildLookups(0);
    bump();
    if (emitStructure) {
      // Everything appeared in one go: positional consumers must (re)acquire,
      // and index consumers see the whole window.
      emit({ kind: 'structure', from: 0, to: ids.length });
    }
  };

  // ---- observation (the only subscription) -------------------------------------

  const observation = reader.observe((change) => onDataChange(change));
  // Both promises share the backend read. The paged path consumes initialPage;
  // observe the companion rejection too so it cannot become unhandled.
  if (pagedReader && observation.initialPage) void observation.initial.catch(() => {});
  void (async () => {
    try {
      const initialPage =
        pagedReader && observation.initialPage
          ? await observation.initialPage
          : pagedReader
            ? await reader.readLatestDirectoryPage!(initialDirectoryPageSize)
            : undefined;
      const entries = initialPage?.rows ?? (await observation.initial);
      if (disposed) return;
      if (initialPage) {
        validatePage(initialPage, true);
        if (isPositionalPage(initialPage)) {
          cursorAddressed = false;
          absoluteStart = initialPage.startPosition;
          pageTotalCount = initialPage.totalCount;
        } else {
          cursorAddressed = true;
          absoluteStart = 0;
          pageTotalCount = 0;
        }
        hasMoreOlder = initialPage.hasMoreOlder && initialPage.cursor !== null;
        olderCursor = initialPage.hasMoreOlder ? initialPage.cursor : null;
      }
      directoryInitialized = true;
      const willHydrateInitialTail = entries.length > 0 && tailKeep > 0;
      buildInitial(entries, { emitStructure: !willHydrateInitialTail });
      wakeDirectoryLeases();
      // Queue the background pass before the eager tail hydration, so a
      // scheduled-idle consumer can drain everything from one queue.
      scheduleIdlePass();
      if (willHydrateInitialTail) {
        try {
          await ensureTailHydrated(hydrateItemBudget, true);
        } catch (error) {
          if (!disposed) {
            // Expose the built directory even when the eager tail read fails;
            // the outer catch schedules recovery for the missing bodies.
            bump();
            emit({ kind: 'structure', from: 0, to: ids.length });
          }
          throw error;
        }
        if (disposed) return;
        bump();
        emit({ kind: 'structure', from: 0, to: ids.length });
      }
      if (disposed) return;
      initialApplied = true;
      const queued = pendingChanges.splice(0);
      for (const change of queued) onDataChange(change);
    } catch {
      if (!disposed) {
        initialApplied = true;
        mergeDirty(0, Math.max(ids.length, DIRECTORY_PAGE_SIZE));
        scheduleFlushRetry();
        for (const change of pendingChanges.splice(0)) onDataChange(change);
      }
      resolveReady();
    }
  })();

  // ---- leases -------------------------------------------------------------------

  const pinIds = (targets: readonly string[], delta: 1 | -1) => {
    for (const id of targets) {
      const next = (pins.get(id) ?? 0) + delta;
      if (next <= 0) pins.delete(id);
      else pins.set(id, next);
    }
  };

  const loadOlder = (limit = initialDirectoryPageSize): Promise<boolean> => {
    if (!pagedReader || disposed) return Promise.resolve(false);
    if (olderPageRequest) return olderPageRequest;
    const boundedLimit = clampDirectoryPageLimit(limit);
    const request = (async () => {
      if (cursorAddressed) {
        if (rebasePending && flushRetryPending) {
          if (flushRetryTimer) clearTimeout(flushRetryTimer);
          flushRetryTimer = undefined;
          flushRetryPending = false;
        }
        while (!disposed && (structuralFlushing || dirtyFrom <= dirtyTo)) {
          if (flushRetryPending) break;
          await flushDirty();
        }
        if (rebasePending) return false;
      }
      if (!hasMoreOlder || !olderCursor || disposed) return false;
      const readOlderWithRebase = async (
        targetCursor: string,
        expectedEpoch: number
      ): Promise<SessionHistoryDirectoryPage | undefined> => {
        try {
          const next = await pagedReader.readOlder(targetCursor, boundedLimit);
          validatePage(next);
          return disposed || structureEpoch !== expectedEpoch ? undefined : next;
        } catch (error) {
          if (disposed || structureEpoch !== expectedEpoch) return undefined;
          const code =
            error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
          if (code !== 'busy') {
            rebasePending = true;
            rebaseEpoch += 1;
            mergeDirty(0, Math.max(ids.length, DIRECTORY_PAGE_SIZE));
            scheduleFlushRetry();
          }
          throw error;
        }
      };
      const cursor = olderCursor;
      const structureBefore = structureEpoch;
      const page = await readOlderWithRebase(cursor, structureBefore);
      if (!page) return false;
      if (cursorAddressed || !isPositionalPage(page)) {
        cursorAddressed = true;
        const beforeCount = ids.length;
        let currentCursor = cursor;
        let applied = applyCursorOlderPage(page, structureBefore);
        for (
          let step = 0;
          step < 7 &&
          applied &&
          ids.length === beforeCount &&
          !disposed &&
          hasMoreOlder &&
          olderCursor &&
          olderCursor !== currentCursor;
          step += 1
        ) {
          currentCursor = olderCursor;
          const nextEpoch = structureEpoch;
          const nextPage = await readOlderWithRebase(currentCursor, nextEpoch);
          if (!nextPage) return ids.length > beforeCount;
          applied = applyCursorOlderPage(nextPage, nextEpoch) || applied;
        }
        return ids.length > beforeCount || !hasMoreOlder;
      }
      if (
        page.totalCount !== pageTotalCount ||
        page.startPosition + page.rows.length !== absoluteStart
      ) {
        mergeDirty(0, Math.max(ids.length, DIRECTORY_PAGE_SIZE));
        void flushDirty();
        return false;
      }
      return await applyPagedWindow(page, { expectedStructureEpoch: structureBefore });
    })();
    let wrapped: Promise<boolean>;
    wrapped = request.finally(() => {
      if (olderPageRequest === wrapped) olderPageRequest = undefined;
    });
    olderPageRequest = wrapped;
    return wrapped;
  };

  /**
   * Walks backward across cursor-addressed pages until `throughTurnId` is found
   * (or the start of history is reached), then applies all accumulated pages in
   * one single `structure` update so targeted jumps avoid per-page O(N^2)
   * rebuilds and background derivation bursts.
   */
  const loadOlderThrough = async (
    throughTurnId: string,
    limit: number,
    isCancelled: () => boolean
  ): Promise<boolean> => {
    if (!pagedReader || disposed || !cursorAddressed || !hasMoreOlder || !olderCursor) {
      return false;
    }
    if (olderPageRequest) {
      await olderPageRequest;
      if (disposed || isCancelled() || indexById.has(throughTurnId)) {
        return indexById.has(throughTurnId);
      }
      if (!hasMoreOlder || !olderCursor) return false;
    }
    const boundedLimit = clampDirectoryPageLimit(limit);
    const structureBefore = structureEpoch;
    const seen = new Set(indexById.keys());
    const collectedPages: SessionHistoryDirectoryPage[] = [];
    let currentCursor: string | null = olderCursor;
    let nextHasMore: boolean = hasMoreOlder;
    let found = false;
    let readErr: unknown;
    const request = (async () => {
      while (
        !disposed &&
        !isCancelled() &&
        structureEpoch === structureBefore &&
        nextHasMore &&
        currentCursor !== null
      ) {
        let page: SessionHistoryDirectoryPage;
        try {
          page = await pagedReader.readOlder(currentCursor, boundedLimit);
          validatePage(page);
        } catch (error) {
          if (!disposed && structureEpoch === structureBefore && !isCancelled()) {
            const code =
              error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
            if (code !== 'busy') {
              rebasePending = true;
              rebaseEpoch += 1;
              mergeDirty(0, Math.max(ids.length, DIRECTORY_PAGE_SIZE));
              scheduleFlushRetry();
            }
          }
          readErr = error;
          break;
        }
        if (disposed || structureEpoch !== structureBefore || isCancelled()) break;
        if (isPositionalPage(page)) {
          await applyPagedWindow(page, { expectedStructureEpoch: structureBefore });
          return true;
        }
        let added = 0;
        for (const [offset, entry] of page.rows.entries()) {
          const rowId = rowFromDirectory(entry, offset).id;
          if (seen.has(rowId)) continue;
          seen.add(rowId);
          added += 1;
          if (rowId === throughTurnId) found = true;
        }
        if (added > 0) collectedPages.unshift(page);
        const pageCursor = page.hasMoreOlder ? page.cursor : null;
        const pageHasMore = page.hasMoreOlder && pageCursor !== null;
        if (!pageHasMore || pageCursor === currentCursor) {
          nextHasMore = false;
          currentCursor = null;
          break;
        }
        currentCursor = pageCursor;
        nextHasMore = pageHasMore;
        if (found) break;
      }
      if (disposed || structureEpoch !== structureBefore) return false;
      if (collectedPages.length === 0) {
        if (readErr !== undefined) throw readErr;
        if (!nextHasMore && hasMoreOlder) {
          hasMoreOlder = false;
          olderCursor = null;
          structureEpoch += 1;
          bump();
          emit({ kind: 'structure', from: 0, to: ids.length });
          wakeDirectoryLeases();
          return true;
        }
        return false;
      }
      const mergedRows: SessionDirectoryRow[] = [];
      for (const page of collectedPages) {
        for (const row of page.rows) mergedRows.push(row);
      }
      const merged: SessionHistoryDirectoryPage = {
        rows: mergedRows,
        hasMoreOlder: nextHasMore,
        cursor: nextHasMore ? currentCursor : null,
      };
      const applied = applyCursorOlderPage(merged, structureBefore);
      if (readErr !== undefined) throw readErr;
      return applied;
    })();
    let wrapped: Promise<boolean>;
    wrapped = request.finally(() => {
      if (olderPageRequest === wrapped) olderPageRequest = undefined;
    });
    olderPageRequest = wrapped;
    return wrapped;
  };

  const readDetached = async (
    positions: readonly number[],
    options: {
      readonly itemTypes?: readonly string[];
      readonly isCancelled?: () => boolean;
    } = {}
  ) => {
    const itemTypes = options.itemTypes;
    const isCancelled = options.isCancelled;
    const selectItems = reader.readTurnSelectingItems?.bind(reader);
    const read = (id: string) =>
      itemTypes && selectItems ? selectItems(id, itemTypes) : readBody(id);
    await ready;
    if (disposed || isCancelled?.())
      return { bodies: new Map<string, SessionHistory>(), stale: false };
    const heldEntries: {
      id: string;
      token: { structure: number; turn: number };
      turn: SessionHistory;
    }[] = [];
    const pending: { id: string; token: { structure: number; turn: number } }[] = [];
    for (const position of positions) {
      const id = ids[position];
      if (id === undefined || isUnloadedTurnId(id)) continue;
      const token = turnToken(id);
      const held = hydrated.get(id);
      if (held) heldEntries.push({ id, token, turn: held });
      else pending.push({ id, token });
    }
    let reads: readonly SessionTurnRead[];
    const startedIds: { id: string; token: { structure: number; turn: number } }[] = [];
    if (pending.length > 0 && !(itemTypes && selectItems) && readBatch) {
      startedIds.push(...pending);
      reads = await readBatch(pending.map((entry) => entry.id));
    } else {
      const started: {
        id: string;
        token: { structure: number; turn: number };
        promise: Promise<SessionTurnRead>;
      }[] = [];
      let sliceStarted = workNow();
      for (const entry of pending) {
        if (started.length > 0 && workNow() - sliceStarted >= workBudgetMs) {
          await yieldToEventLoop();
          if (disposed || isCancelled?.())
            return { bodies: new Map<string, SessionHistory>(), stale: false };
          sliceStarted = workNow();
        }
        const promise = Promise.resolve(read(entry.id));
        // Observe rejections during yields; Promise.all still propagates them.
        void promise.catch(() => {});
        started.push({ ...entry, promise });
      }
      startedIds.push(...started);
      reads = await Promise.all(started.map((entry) => entry.promise));
    }
    if (disposed || isCancelled?.())
      return { bodies: new Map<string, SessionHistory>(), stale: false };
    const bodies = new Map<string, SessionHistory>();
    let stale = false;
    for (const { id, token, turn } of heldEntries) {
      if (!acceptsToken(id, token)) stale = true;
      else bodies.set(id, turn);
    }
    reads.forEach((result, index) => {
      const { id, token } = startedIds[index]!;
      if (!acceptsToken(id, token)) stale = true;
      else if (result.state === 'ready')
        bodies.set(
          id,
          itemTypes && selectItems
            ? (result.turn as unknown as SessionHistory)
            : displayBody(result)
        );
    });
    return { bodies, stale };
  };

  const acquireDirectory = (throughTurnId?: string) => {
    if (disposed) return { ready: Promise.resolve(), release: () => {} };
    let released = false;
    let retryWake: (() => void) | undefined;
    let readyWake: (() => void) | undefined;
    let parkWake: (() => void) | undefined;
    let resolveLeaseReady: () => void = () => {};
    let leaseReadyResolved = false;
    const leaseReady = new Promise<void>((resolve) => {
      resolveLeaseReady = () => {
        if (leaseReadyResolved) return;
        leaseReadyResolved = true;
        resolve();
      };
    });
    const entry = {
      release: () => {
        released = true;
        retryWake?.();
        readyWake?.();
        parkWake?.();
        resolveLeaseReady();
        directoryLeases.delete(entry);
      },
      wakeParked: () => {
        parkWake?.();
      },
      wakeWaitingForReady: () => {
        readyWake?.();
      },
    };
    directoryLeases.add(entry);
    const pause = (delay: number, waitForReady: boolean) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(done, delay);
        function done() {
          clearTimeout(timer);
          retryWake = undefined;
          readyWake = undefined;
          resolve();
        }
        retryWake = done;
        if (waitForReady) readyWake = done;
      });
    const park = () =>
      new Promise<void>((resolve) => {
        parkWake = () => {
          parkWake = undefined;
          resolve();
        };
      });
    void (async () => {
      try {
        await ready;
        let retryDelay = 50;
        let pageSize = firstLeasePageSize;
        for (;;) {
          if (released || disposed) return;
          const readyNow = isDirectoryReady();
          if (
            readyNow &&
            (!hasMoreOlder || (throughTurnId !== undefined && indexById.has(throughTurnId)))
          ) {
            resolveLeaseReady();
            if (throughTurnId !== undefined || released || disposed) return;
            await park();
            retryDelay = 50;
            pageSize = firstLeasePageSize;
            continue;
          }
          try {
            const progressed =
              readyNow &&
              (throughTurnId !== undefined && cursorAddressed
                ? await loadOlderThrough(throughTurnId, maxLeasePageSize, () => released)
                : await loadOlder(pageSize));
            if (released || disposed) return;
            if (progressed) {
              retryDelay = 50;
              pageSize = Math.min(maxLeasePageSize, pageSize * 2);
              await yieldToEventLoop();
              continue;
            }
          } catch {
            // The page loader rebases a stale cursor. Keep an active directory
            // request alive through reconnects, without treating partial coverage
            // as a completed search or a missing saved anchor.
          }
          if (released || disposed) return;
          await pause(retryDelay, !readyNow);
          retryDelay = Math.min(2_000, retryDelay * 2);
        }
      } finally {
        resolveLeaseReady();
        directoryLeases.delete(entry);
      }
    })();
    return { ready: leaseReady, release: entry.release };
  };

  const jumpToAnchor = reader.readAnchorPage
    ? async (turnId: string): Promise<boolean> => {
        await ready;
        if (disposed) return false;
        if (indexById.has(turnId)) return true;
        const structureBefore = structureEpoch;
        const page = await reader.readAnchorPage!(turnId, initialDirectoryPageSize);
        if (!page || page.rows.length === 0 || disposed || structureEpoch !== structureBefore) {
          return indexById.has(turnId);
        }
        validatePage(page);
        if (!isPositionalPage(page)) {
          cursorAddressed = true;
          await applyCursorWindow(page.rows, page.hasMoreOlder, page.cursor, {
            expectedStructureEpoch: structureBefore,
          });
          return indexById.has(turnId);
        }
        await applyPagedWindow(page, { expectedStructureEpoch: structureBefore });
        return indexById.has(turnId);
      }
    : undefined;

  const view: ConversationView = {
    sessionId: options.sessionId,
    get turnCount() {
      return ids.length;
    },
    get version() {
      return version;
    },
    get structureVersion() {
      return structureEpoch;
    },
    get lastUpdateAt() {
      return lastUpdateAt;
    },
    get hasMoreOlder() {
      return hasMoreOlder;
    },
    get directoryReady() {
      return isDirectoryReady();
    },
    ready,
    get loadedFrom() {
      return pagedReader ? Math.min(absoluteStart, ids.length) : 0;
    },
    index: rowAt,
    indexOf: (turnId) => {
      const position = indexById.get(turnId);
      if (position !== undefined) return position;
      if (!isUnloadedTurnId(turnId)) return -1;
      const hole = Number(turnId.slice(UNLOADED_TURN_PREFIX.length));
      return Number.isSafeInteger(hole) && hole < ids.length && ids[hole] === undefined ? hole : -1;
    },
    // One consistent port read for export/replay/hash, instead of stitching the
    // windowed cache across a changing source.
    readAll: async () => (await reader.readAll()) as unknown as SessionHistory[],
    readMetadata: () => readSessionHistoryMetadata(reader),
    turn: (i) => {
      const id = ids[i];
      if (!id) return undefined;
      const turn = hydrated.get(id);
      if (turn) touch(id, turn);
      return turn;
    },
    isHydrated: (i) => {
      const id = ids[i];
      return id !== undefined && hydrated.has(id);
    },
    acquireRange: (from, to) => {
      if (disposed) return { ready: Promise.resolve(), release: () => {} };
      const floor = pagedReader ? Math.min(absoluteStart, ids.length) : 0;
      const a = Math.max(floor, Math.min(from, ids.length));
      const b = Math.max(a, Math.min(to, ids.length));
      const capturedIds = ids.slice(a, b).filter((id) => !isUnloadedTurnId(id));
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        pinIds(capturedIds, -1);
        evict();
      };
      // Chunks are cut by turn count AND item count; the first chunk starts
      // without a yield so small ranges resolve quickly.
      const chunks: string[][] = [];
      let chunk: string[] = [];
      let weight = 0;
      for (let i = a; i < b; i += 1) {
        const id = ids[i];
        if (id === undefined || isUnloadedTurnId(id)) continue;
        if (hydrated.has(id)) continue;
        const turnWeight = Math.max(1, rows[i]?.itemCount ?? 0);
        if (
          chunk.length > 0 &&
          (chunk.length >= hydrateChunkSize || weight + turnWeight > hydrateItemBudget)
        ) {
          chunks.push(chunk);
          chunk = [];
          weight = 0;
        }
        chunk.push(id);
        weight += turnWeight;
      }
      if (chunk.length > 0) chunks.push(chunk);
      pinIds(capturedIds, 1);
      const hydrationReady = (async () => {
        try {
          for (let index = 0; index < chunks.length; index += 1) {
            if (index > 0) await yieldToEventLoop();
            if (disposed || released) return;
            await hydrateIds(chunks[index]!, true, () => released);
          }
        } catch (error) {
          release();
          throw error;
        }
      })();
      return { ready: hydrationReady, release };
    },
    loadOlder: () => loadOlder(),
    readDetached,
    ...(reader.readTurns
      ? {
          readTurnsById: async (turnIds: readonly string[]) => {
            const out = new Map<string, SessionHistory>();
            if (disposed || turnIds.length === 0) return out;
            const reads = await reader.readTurns!(turnIds);
            if (disposed) return out;
            turnIds.forEach((id, idx) => {
              const entry = reads[idx];
              if (entry && entry.state === 'ready') {
                out.set(id, entry.turn as unknown as SessionHistory);
              }
            });
            return out;
          },
        }
      : {}),
    acquireDirectory,
    ...(reader.readSessionFacts
      ? {
          readSessionFacts: () => (disposed ? Promise.resolve(null) : reader.readSessionFacts!()),
        }
      : {}),
    ...(jumpToAnchor ? { jumpToAnchor } : {}),
    subscribe: (listener: ConversationViewListener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (displayReader) displayReader.active = false;
      for (const lease of [...directoryLeases]) lease.release();
      structureEpoch += 1;
      observation.unsubscribe();
      idleCancel?.();
      idleCancel = null;
      if (idleRetryTimer) clearTimeout(idleRetryTimer);
      idleRetryTimer = undefined;
      if (flushRetryTimer) clearTimeout(flushRetryTimer);
      flushRetryTimer = undefined;
      flushRetryPending = false;
      rows.length = 0;
      ids.length = 0;
      pendingChanges.length = 0;
      sentinels.clear();
      indexById.clear();
      pagedDirectoryRows.clear();
      turnEpoch.clear();
      pendingBodies.clear();
      clearHydrated();
      pins.clear();
      listeners.clear();
      resolveReady();
    },
  };
  return view;
}
