/**
 * Pure deterministic entity store (`AcpEntityStore`) for ACP v2 and uplifted v1 streams.
 *
 * Invariants maintained by this module:
 * - Three-state field patches (`undefined` keep, `null` clear, `T` set) and top-level `_meta`
 *   key replacement (`ai.lody/*` and `_meta.lody.*`).
 * - `content: []` replay reset clears prior blocks without emitting a ghost bubble and clears
 *   `awaitingPostResetChunks` on the first subsequent chunk.
 * - Prompt echo deduplication (`acknowledgePromptMessageId`) is order-independent: works identically
 *   whether `PromptResponse.messageId` or `message_upserted(role: 'user')` arrives first.
 * - Accumulated edit diffs survive bare `completed` tool updates unless explicitly cleared.
 * - Streaming UTF-8 decoding buffers incomplete 1–3 byte trailing sequences across split base64
 *   `terminal_output_chunk` frames and flushes upon terminal settlement (`status !== 'running'`).
 * - `resetSessionForReplay` recursively purges descendant partitions AND all cursor records
 *   belonging to the reset session and its purged descendants.
 * - Cursor target index keys stay private to this module; callers query via `getForkCursorId`
 *   or `resolveForkCursorId`.
 */

import { mergeTerminalOutputSnapshot, truncateUtf8Tail } from '../acp/tool-call-history';
import {
  INITIAL_SESSION_ACTIVITY_SNAPSHOT,
  areActivitySnapshotsEqual,
  type AgentDomainEvent,
  type DomainMessagePhase,
  type DomainMessageRole,
  type SessionActivitySnapshot,
} from './events';
import {
  applyMetaKeyPatch,
  childSessionScope,
  rootSessionScope,
  type AgentWireSessionId,
  type CanonicalDiff,
  type DomainAvailableCommand,
  type DomainConfigOption,
  type DomainContentBlock,
  type DomainPlanDocument,
  type DomainTerminalExitStatus,
  type DomainToolCallContentBlock,
  type DomainToolCallLocation,
  type DomainToolCallStatus,
  type DomainToolKind,
  type DomainUsageBreakdown,
  type Patch,
  type SessionScope,
} from './types';

/** Maximum UTF-8 bytes retained per terminal in runtime memory before tail-trimming. */
const MAX_ENTITY_STORE_TERMINAL_BUFFER_BYTES = 256 * 1024;

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const CURSOR_TARGET_INDEX = Symbol('AcpEntityStore.cursorTargetIndex');

const decodeBase64ToBytes = (base64: string): Uint8Array => {
  const sanitized = base64.replace(/[\r\n\s]/g, '');
  if (sanitized.length === 0) return new Uint8Array(0);
  const binary = globalThis.atob(sanitized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

/** Count trailing bytes belonging to an incomplete valid UTF-8 multi-byte code point. */
const countTrailingIncompleteUtf8Bytes = (bytes: Uint8Array): number => {
  const len = bytes.length;
  if (len === 0) return 0;

  const maxInspect = Math.min(len, 3);
  let leadOffset = -1;
  for (let back = 1; back <= maxInspect; back += 1) {
    const byte = bytes[len - back]!;
    if ((byte & 0xc0) !== 0x80) {
      leadOffset = len - back;
      break;
    }
  }
  if (leadOffset === -1) return 0;

  const lead = bytes[leadOffset]!;
  if (lead < 0x80) return 0;

  const expectedLength =
    lead >= 0xc2 && lead <= 0xdf
      ? 2
      : lead >= 0xe0 && lead <= 0xef
        ? 3
        : lead >= 0xf0 && lead <= 0xf4
          ? 4
          : 0;
  if (expectedLength === 0) return 0;

  const available = len - leadOffset;
  if (available >= expectedLength) return 0;

  if (available >= 2) {
    const second = bytes[leadOffset + 1]!;
    if (lead === 0xe0 && second < 0xa0) return 0;
    if (lead === 0xed && second > 0x9f) return 0;
    if (lead === 0xf0 && second < 0x90) return 0;
    if (lead === 0xf4 && second > 0x8f) return 0;
  }

  return available;
};

/** Pure streaming UTF-8 decoder holding 0–3 trailing incomplete bytes without mutating `TextDecoder`. */
const decodeStreamingUtf8 = (
  pendingBytes: Uint8Array,
  incomingBytes: Uint8Array,
  flush = false
): { readonly text: string; readonly remainder: Uint8Array } => {
  let combined: Uint8Array;
  if (pendingBytes.length === 0) {
    combined = incomingBytes;
  } else if (incomingBytes.length === 0) {
    combined = pendingBytes;
  } else {
    combined = new Uint8Array(pendingBytes.length + incomingBytes.length);
    combined.set(pendingBytes, 0);
    combined.set(incomingBytes, pendingBytes.length);
  }

  if (combined.length === 0) return { text: '', remainder: new Uint8Array(0) };
  if (flush) return { text: utf8Decoder.decode(combined), remainder: new Uint8Array(0) };

  const incomplete = countTrailingIncompleteUtf8Bytes(combined);
  if (incomplete === 0) return { text: utf8Decoder.decode(combined), remainder: new Uint8Array(0) };

  const completeSlice = combined.subarray(0, combined.length - incomplete);
  return {
    text: completeSlice.length > 0 ? utf8Decoder.decode(completeSlice) : '',
    remainder: combined.slice(combined.length - incomplete),
  };
};

const applyNullable = <T>(current: T | null, incoming: T | null | undefined): T | null =>
  incoming === undefined ? current : incoming;

const applyOptional = <T>(current: T | undefined, incoming: T | null | undefined): T | undefined =>
  incoming === undefined ? current : (incoming ?? undefined);

const applyValuePatch = <T>(current: T | undefined, patch: Patch<T> | undefined): T | undefined => {
  if (!patch) return current;
  return patch.kind === 'clear' ? undefined : patch.value;
};

const setInMap = <K, V>(map: ReadonlyMap<K, V>, key: K, value: V): ReadonlyMap<K, V> => {
  const next = new Map(map);
  next.set(key, value);
  return next;
};

/** Authoritative message entity materialized in `AcpEntityStore`. */
export interface StoredMessageEntity {
  readonly messageId: string;
  readonly role: DomainMessageRole;
  readonly blocks: readonly DomainContentBlock[];
  readonly phase?: DomainMessagePhase;
  readonly senderSessionId?: AgentWireSessionId;
  readonly recipientSessionId?: AgentWireSessionId;
  readonly isAcknowledgedLocalEcho: boolean;
  readonly awaitingPostResetChunks: boolean;
  readonly meta: Record<string, unknown> | null;
}

/** Authoritative tool call entity materialized in `AcpEntityStore`. */
export interface StoredToolCallEntity {
  readonly toolCallId: string;
  readonly baseTitle: string | null;
  readonly refinedTitle: string | null;
  readonly effectiveTitle: string | null;
  readonly toolKind: DomainToolKind | undefined;
  readonly status: DomainToolCallStatus;
  readonly content: readonly DomainToolCallContentBlock[];
  readonly accumulatedDiffs: readonly CanonicalDiff[];
  readonly streamedTextBuffer: string;
  readonly locations: readonly DomainToolCallLocation[];
  readonly rawInput: unknown;
  readonly rawOutput: unknown;
  readonly cancellable: boolean;
  readonly linkedTerminalIds: readonly string[];
  readonly meta: Record<string, unknown> | null;
}

/** Authoritative terminal entity materialized in `AcpEntityStore`. */
export interface StoredTerminalEntity {
  readonly terminalId: string;
  readonly toolCallId: string | null;
  readonly command: string | null;
  readonly args: readonly string[] | null;
  readonly cwd: string | null;
  readonly status: 'running' | 'completed' | 'failed' | 'cancelled';
  readonly output: string;
  readonly pendingUtf8Bytes: Uint8Array;
  readonly truncated: boolean;
  readonly exitStatus: DomainTerminalExitStatus | null;
  readonly cancellable: boolean;
  readonly meta: Record<string, unknown> | null;
}

/** Authoritative compaction entity materialized in `AcpEntityStore`. */
export interface StoredCompactionEntity {
  readonly compactionId: string;
  readonly status: 'in_progress' | 'completed' | 'failed' | 'cancelled';
  readonly trigger: 'auto' | 'manual' | null;
  readonly preTokens: number | null;
  readonly summaryBlocks: readonly DomainContentBlock[];
  readonly awaitingPostResetChunks: boolean;
  readonly meta: Record<string, unknown> | null;
}

/** Authoritative subagent / child-session link materialized on a parent session. */
export interface StoredSubagentEntity {
  readonly subagentId: string;
  readonly parentSessionId: AgentWireSessionId;
  readonly childSessionId: AgentWireSessionId;
  readonly name: string | null;
  readonly role: string | null;
  readonly description: string | null;
  readonly status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled';
  readonly toolCallId: string | null;
  readonly cwd: string | null;
  readonly modelId: string | null;
  readonly cancellable: boolean;
  readonly summary: string | null;
  readonly error: string | null;
  readonly meta: Record<string, unknown> | null;
}

/** Forkable timeline cursor registered via `cursor_updated`. */
export interface StoredCursorRecord {
  readonly cursorId: string;
  readonly sessionId: AgentWireSessionId;
  readonly targetType: 'message' | 'tool_call' | 'turn';
  readonly targetId: string;
}

/** Per-session metadata state. */
export interface StoredSessionInfo {
  readonly title: string | null;
  readonly titleSource?: 'auto' | 'user' | 'fallback';
  readonly updatedAt: string | null;
  readonly archived: boolean;
  readonly meta: Record<string, unknown> | null;
}

/** Partition of entities belonging to a single wire `sessionId` (root or child). */
export interface SessionEntityPartition {
  readonly scope: SessionScope;
  readonly cwd: string | null;
  readonly nextStreamId: number;
  readonly activity: SessionActivitySnapshot;
  readonly activeStreamingMessageByRole: Readonly<Record<string, string>>;
  readonly acknowledgedPromptMessageIds: ReadonlySet<string>;
  readonly messages: ReadonlyMap<string, StoredMessageEntity>;
  readonly toolCalls: ReadonlyMap<string, StoredToolCallEntity>;
  readonly terminals: ReadonlyMap<string, StoredTerminalEntity>;
  readonly compactions: ReadonlyMap<string, StoredCompactionEntity>;
  readonly plans: ReadonlyMap<string, DomainPlanDocument>;
  readonly subagents: ReadonlyMap<string, StoredSubagentEntity>;
  readonly childSessionToSubagentId: ReadonlyMap<AgentWireSessionId, string>;
  readonly commands: readonly DomainAvailableCommand[];
  readonly configOptions: readonly DomainConfigOption[];
  readonly sessionInfo: StoredSessionInfo;
  readonly latestUsage: DomainUsageBreakdown | null;
  readonly replayCompleted: boolean;
}

/** Immutable multi-session store spanning a root session and all nested child sessions. */
export interface AcpEntityStore {
  readonly rootSessionId: AgentWireSessionId | null;
  readonly partitions: ReadonlyMap<AgentWireSessionId, SessionEntityPartition>;
  readonly cursorsById: ReadonlyMap<string, StoredCursorRecord>;
  readonly [CURSOR_TARGET_INDEX]: ReadonlyMap<string, string>;
}

const makeCursorTargetKey = (
  sessionId: AgentWireSessionId,
  targetType: 'message' | 'tool_call' | 'turn',
  targetId: string
): string => `${sessionId}\x00${targetType}\x00${targetId}`;

const createEmptyPartition = (
  scope: SessionScope,
  cwd: string | null = null
): SessionEntityPartition => ({
  scope,
  cwd,
  nextStreamId: 1,
  activity: INITIAL_SESSION_ACTIVITY_SNAPSHOT,
  activeStreamingMessageByRole: {},
  acknowledgedPromptMessageIds: new Set(),
  messages: new Map(),
  toolCalls: new Map(),
  terminals: new Map(),
  compactions: new Map(),
  plans: new Map(),
  subagents: new Map(),
  childSessionToSubagentId: new Map(),
  commands: [],
  configOptions: [],
  sessionInfo: {
    title: null,
    updatedAt: null,
    archived: false,
    meta: null,
  },
  latestUsage: null,
  replayCompleted: false,
});

const defaultToolCall = (toolCallId: string): StoredToolCallEntity => ({
  toolCallId,
  baseTitle: null,
  refinedTitle: null,
  effectiveTitle: null,
  toolKind: undefined,
  status: 'in_progress',
  content: [],
  accumulatedDiffs: [],
  streamedTextBuffer: '',
  locations: [],
  rawInput: undefined,
  rawOutput: undefined,
  cancellable: false,
  linkedTerminalIds: [],
  meta: null,
});

const defaultTerminal = (terminalId: string, cwd: string | null): StoredTerminalEntity => ({
  terminalId,
  toolCallId: null,
  command: null,
  args: null,
  cwd,
  status: 'running',
  output: '',
  pendingUtf8Bytes: new Uint8Array(0),
  truncated: false,
  exitStatus: null,
  cancellable: false,
  meta: null,
});

const defaultCompaction = (compactionId: string): StoredCompactionEntity => ({
  compactionId,
  status: 'in_progress',
  trigger: null,
  preTokens: null,
  summaryBlocks: [],
  awaitingPostResetChunks: false,
  meta: null,
});

/** Create an empty `AcpEntityStore`, optionally pre-seeded with a root session scope and `cwd`. */
export const createAcpEntityStore = (options?: {
  readonly rootSessionId?: AgentWireSessionId;
  readonly cwd?: string | null;
}): AcpEntityStore => {
  const partitions = new Map<AgentWireSessionId, SessionEntityPartition>();
  if (options?.rootSessionId) {
    partitions.set(
      options.rootSessionId,
      createEmptyPartition(rootSessionScope(options.rootSessionId), options.cwd ?? null)
    );
  }
  return {
    rootSessionId: options?.rootSessionId ?? null,
    partitions,
    cursorsById: new Map(),
    [CURSOR_TARGET_INDEX]: new Map(),
  };
};

/** Look up a forkable `cursorId` for an exact `(sessionId, targetType, targetId)` tuple. */
export const getForkCursorId = (
  store: AcpEntityStore,
  sessionId: AgentWireSessionId,
  targetType: 'message' | 'tool_call' | 'turn',
  targetId: string
): string | undefined =>
  store[CURSOR_TARGET_INDEX].get(makeCursorTargetKey(sessionId, targetType, targetId));

/**
 * Resolve a fork anchor given either a direct `cursorId` or a target entity ID
 * (`message`, `turn`, or `tool_call`) scoped to `sessionId`.
 */
export const resolveForkCursorId = (
  store: AcpEntityStore,
  sessionId: AgentWireSessionId,
  cursorOrTargetId: string
): string | undefined => {
  const direct = store.cursorsById.get(cursorOrTargetId);
  if (direct && direct.sessionId === sessionId) return direct.cursorId;
  for (const targetType of ['message', 'turn', 'tool_call'] as const) {
    const matched = getForkCursorId(store, sessionId, targetType, cursorOrTargetId);
    if (matched) return matched;
  }
  return undefined;
};

/**
 * Record an authoritative `PromptResponse.messageId` for echo deduplication.
 * Works identically whether `PromptResponse` arrives before or after `user_message`.
 */
export const acknowledgePromptMessageId = (
  store: AcpEntityStore,
  scope: SessionScope,
  messageId: string
): AcpEntityStore => {
  if (!messageId) return store;
  const existingPartition = store.partitions.get(scope.sessionId) ?? createEmptyPartition(scope);
  if (existingPartition.acknowledgedPromptMessageIds.has(messageId)) return store;

  const nextAck = new Set(existingPartition.acknowledgedPromptMessageIds);
  nextAck.add(messageId);

  const existingMsg = existingPartition.messages.get(messageId);
  const nextMessages =
    existingMsg && !existingMsg.isAcknowledgedLocalEcho
      ? setInMap(existingPartition.messages, messageId, {
          ...existingMsg,
          isAcknowledgedLocalEcho: true,
        })
      : existingPartition.messages;

  return {
    ...store,
    rootSessionId: store.rootSessionId ?? scope.rootSessionId,
    partitions: setInMap(store.partitions, scope.sessionId, {
      ...existingPartition,
      acknowledgedPromptMessageIds: nextAck,
      messages: nextMessages,
    }),
  };
};

/**
 * Reset a session partition, its descendant child partitions, and all fork cursors
 * belonging to those partitions upon re-resuming from `start` (per ACP v2 Child Sessions RFD).
 */
export const resetSessionForReplay = (
  store: AcpEntityStore,
  sessionId: AgentWireSessionId
): AcpEntityStore => {
  const target = store.partitions.get(sessionId);
  if (!target) return store;

  const purgedSessions = new Set<AgentWireSessionId>([sessionId]);
  const collectDescendants = (parentId: AgentWireSessionId) => {
    for (const [candidateId, partition] of store.partitions.entries()) {
      if (partition.scope.parentSessionId === parentId && !purgedSessions.has(candidateId)) {
        purgedSessions.add(candidateId);
        collectDescendants(candidateId);
      }
    }
  };
  collectDescendants(sessionId);

  const nextPartitions = new Map(store.partitions);
  for (const id of purgedSessions) {
    if (id !== sessionId) nextPartitions.delete(id);
  }
  nextPartitions.set(sessionId, {
    ...createEmptyPartition(target.scope, target.cwd),
    acknowledgedPromptMessageIds: target.acknowledgedPromptMessageIds,
    configOptions: target.configOptions,
    commands: target.commands,
    sessionInfo: target.sessionInfo,
  });

  const nextCursorsById = new Map<string, StoredCursorRecord>();
  const nextCursorTargetIndex = new Map<string, string>();
  for (const [cursorId, record] of store.cursorsById.entries()) {
    if (purgedSessions.has(record.sessionId)) continue;
    nextCursorsById.set(cursorId, record);
    nextCursorTargetIndex.set(
      makeCursorTargetKey(record.sessionId, record.targetType, record.targetId),
      cursorId
    );
  }

  return {
    ...store,
    partitions: nextPartitions,
    cursorsById: nextCursorsById,
    [CURSOR_TARGET_INDEX]: nextCursorTargetIndex,
  };
};

const mergeAdjacentTextBlocks = (
  existing: readonly DomainContentBlock[],
  incoming: DomainContentBlock
): readonly DomainContentBlock[] => {
  if (incoming.type === 'text' && existing.length > 0) {
    const last = existing[existing.length - 1]!;
    if (last.type === 'text') {
      return [
        ...existing.slice(0, -1),
        {
          ...last,
          text: last.text + incoming.text,
          meta: applyMetaKeyPatch(last.meta ?? null, incoming.meta),
        },
      ];
    }
  }
  return [...existing, incoming];
};

const extractDiffsFromToolContent = (
  blocks: readonly DomainToolCallContentBlock[]
): readonly CanonicalDiff[] => {
  const diffs: CanonicalDiff[] = [];
  for (const block of blocks) {
    if (block.type === 'diff') diffs.push(block.diff);
  }
  return diffs;
};

const mergeAccumulatedDiffs = (
  previous: readonly CanonicalDiff[],
  incoming: readonly CanonicalDiff[]
): readonly CanonicalDiff[] => {
  if (incoming.length === 0) return previous;
  const byPath = new Map<string, CanonicalDiff>();
  const patches: CanonicalDiff[] = [];

  const ingest = (diff: CanonicalDiff) => {
    if (diff.kind === 'git_patch') {
      patches.push(diff);
      return;
    }
    for (const change of diff.changes) {
      const key = change.type === 'rename' ? `${change.oldPath}->${change.newPath}` : change.path;
      byPath.set(key, { kind: 'changes', changes: [change], meta: diff.meta });
    }
  };

  for (const item of previous) ingest(item);
  for (const item of incoming) ingest(item);

  return [...byPath.values(), ...(patches.length > 0 ? [patches[patches.length - 1]!] : [])];
};

const extractTerminalRefsFromToolContent = (
  blocks: readonly DomainToolCallContentBlock[]
): readonly string[] => {
  const ids: string[] = [];
  for (const block of blocks) {
    if (block.type === 'terminal' && !ids.includes(block.terminalId)) {
      ids.push(block.terminalId);
    }
  }
  return ids;
};

/** Resolve the owning tool call symmetrically by `terminal.toolCallId` or `toolCall.linkedTerminalIds`. */
const findOwningToolCall = (
  partition: SessionEntityPartition,
  terminal: StoredTerminalEntity
): StoredToolCallEntity | undefined => {
  if (terminal.toolCallId) {
    const direct = partition.toolCalls.get(terminal.toolCallId);
    if (direct) return direct;
  }
  for (const toolCall of partition.toolCalls.values()) {
    if (toolCall.linkedTerminalIds.includes(terminal.terminalId)) {
      return toolCall;
    }
  }
  return undefined;
};

/** Pure reducer applying one `AgentDomainEvent` to `AcpEntityStore`. */
export const applyDomainEvent = (store: AcpEntityStore, event: AgentDomainEvent): AcpEntityStore => {
  const scope = event.scope;
  const inheritedCwd =
    scope.kind === 'child' ? (store.partitions.get(scope.parentSessionId)?.cwd ?? null) : null;
  const partition =
    store.partitions.get(scope.sessionId) ?? createEmptyPartition(scope, inheritedCwd);

  const commitPartition = (
    nextPartition: SessionEntityPartition,
    basePartitions: ReadonlyMap<AgentWireSessionId, SessionEntityPartition> = store.partitions
  ): AcpEntityStore => ({
    ...store,
    rootSessionId: store.rootSessionId ?? scope.rootSessionId,
    partitions: setInMap(basePartitions, scope.sessionId, nextPartition),
  });

  switch (event.kind) {
    case 'activity_changed': {
      if (areActivitySnapshotsEqual(partition.activity, event.snapshot)) return store;
      return commitPartition({
        ...partition,
        activity: event.snapshot,
        activeStreamingMessageByRole:
          event.snapshot.state === 'idle' ? {} : partition.activeStreamingMessageByRole,
        latestUsage: event.snapshot.usage ?? partition.latestUsage,
      });
    }

    case 'message_upserted': {
      const existing = partition.messages.get(event.messageId);
      const isEcho =
        event.role === 'user' && partition.acknowledgedPromptMessageIds.has(event.messageId);

      let nextBlocks = existing?.blocks ?? [];
      let awaitingPostResetChunks = existing?.awaitingPostResetChunks ?? false;
      if (event.content === null) {
        nextBlocks = [];
        awaitingPostResetChunks = false;
      } else if (event.content !== undefined) {
        nextBlocks = event.content;
        awaitingPostResetChunks = event.content.length === 0;
      }

      const entity: StoredMessageEntity = {
        messageId: event.messageId,
        role: event.role,
        blocks: nextBlocks,
        phase: event.phase ?? existing?.phase,
        senderSessionId: event.senderSessionId ?? existing?.senderSessionId,
        recipientSessionId: event.recipientSessionId ?? existing?.recipientSessionId,
        isAcknowledgedLocalEcho: existing?.isAcknowledgedLocalEcho === true || isEcho,
        awaitingPostResetChunks,
        meta: applyMetaKeyPatch(existing?.meta ?? null, event.meta),
      };

      return commitPartition({
        ...partition,
        messages: setInMap(partition.messages, event.messageId, entity),
        activeStreamingMessageByRole: {
          ...partition.activeStreamingMessageByRole,
          [event.role]: event.messageId,
        },
      });
    }

    case 'message_chunk': {
      const roleKey = `${event.role}:${event.phase ?? ''}`;
      const fallbackId = `stream-${event.role}-${partition.nextStreamId}`;
      const resolvedId =
        event.messageId ??
        partition.activeStreamingMessageByRole[roleKey] ??
        partition.activeStreamingMessageByRole[event.role] ??
        fallbackId;
      const existing = partition.messages.get(resolvedId);
      const canAppendToExisting =
        existing !== undefined &&
        existing.role === event.role &&
        (event.messageId !== undefined ||
          (existing.phase ?? undefined) === (event.phase ?? undefined));

      const targetId = canAppendToExisting ? resolvedId : (event.messageId ?? fallbackId);
      const base = canAppendToExisting ? existing : partition.messages.get(targetId);
      const nextStreamId = base ? partition.nextStreamId : partition.nextStreamId + 1;
      const isEcho = event.role === 'user' && partition.acknowledgedPromptMessageIds.has(targetId);

      const entity: StoredMessageEntity = {
        messageId: targetId,
        role: event.role,
        blocks: mergeAdjacentTextBlocks(base?.blocks ?? [], event.block),
        phase: event.phase ?? base?.phase,
        isAcknowledgedLocalEcho: base?.isAcknowledgedLocalEcho === true || isEcho,
        awaitingPostResetChunks: false,
        meta: applyMetaKeyPatch(base?.meta ?? null, event.meta),
      };

      return commitPartition({
        ...partition,
        nextStreamId,
        messages: setInMap(partition.messages, targetId, entity),
        activeStreamingMessageByRole: {
          ...partition.activeStreamingMessageByRole,
          [event.role]: targetId,
          [roleKey]: targetId,
        },
      });
    }

    case 'tool_call_upserted': {
      const existing = partition.toolCalls.get(event.toolCallId);

      let baseTitle = existing?.baseTitle ?? null;
      let refinedTitle = existing?.refinedTitle ?? null;
      if (event.title === null) {
        refinedTitle = null;
        if (event.isInitial) baseTitle = null;
      } else if (event.title !== undefined) {
        if (!existing || event.isInitial || baseTitle === null) {
          baseTitle = event.title;
        } else if (event.title.length > 0 && event.title !== baseTitle) {
          refinedTitle = event.title;
        }
      }

      let content = existing?.content ?? [];
      let accumulatedDiffs = existing?.accumulatedDiffs ?? [];
      if (event.content === null) {
        content = [];
        accumulatedDiffs = [];
      } else if (event.content !== undefined) {
        content = event.content;
        accumulatedDiffs =
          event.content.length === 0 && !event.isInitial
            ? []
            : mergeAccumulatedDiffs(accumulatedDiffs, extractDiffsFromToolContent(event.content));
      }

      const locations =
        event.locations === null
          ? []
          : event.locations !== undefined
            ? event.locations
            : (existing?.locations ?? []);

      const contentTermIds = extractTerminalRefsFromToolContent(content);
      const mergedTermIds = Array.from(
        new Set([...(existing?.linkedTerminalIds ?? []), ...contentTermIds])
      );

      const entity: StoredToolCallEntity = {
        toolCallId: event.toolCallId,
        baseTitle,
        refinedTitle,
        effectiveTitle: refinedTitle ?? baseTitle,
        toolKind: applyOptional(existing?.toolKind, event.toolKind),
        status: event.status ?? existing?.status ?? 'pending',
        content,
        accumulatedDiffs,
        streamedTextBuffer:
          event.content === null || (event.content !== undefined && event.content.length > 0)
            ? ''
            : (existing?.streamedTextBuffer ?? ''),
        locations,
        rawInput: applyValuePatch(existing?.rawInput, event.rawInput),
        rawOutput: applyValuePatch(existing?.rawOutput, event.rawOutput),
        cancellable: event.cancellable ?? existing?.cancellable ?? false,
        linkedTerminalIds: mergedTermIds,
        meta: applyMetaKeyPatch(existing?.meta ?? null, event.meta),
      };

      return commitPartition({
        ...partition,
        toolCalls: setInMap(partition.toolCalls, event.toolCallId, entity),
      });
    }

    case 'tool_call_chunk': {
      const existing = partition.toolCalls.get(event.toolCallId) ?? defaultToolCall(event.toolCallId);
      return commitPartition({
        ...partition,
        toolCalls: setInMap(partition.toolCalls, event.toolCallId, {
          ...existing,
          streamedTextBuffer: existing.streamedTextBuffer + event.deltaText,
        }),
      });
    }

    case 'terminal_upserted': {
      const existing = partition.terminals.get(event.terminalId);
      const status = event.status ?? existing?.status ?? 'running';

      let output = existing?.output ?? '';
      let pendingUtf8Bytes = existing?.pendingUtf8Bytes ?? new Uint8Array(0);
      if (status !== 'running' && pendingUtf8Bytes.length > 0) {
        const flushed = decodeStreamingUtf8(pendingUtf8Bytes, new Uint8Array(0), true);
        output += flushed.text;
        pendingUtf8Bytes = flushed.remainder;
      }

      const entity: StoredTerminalEntity = {
        terminalId: event.terminalId,
        toolCallId: applyNullable(existing?.toolCallId ?? null, event.toolCallId),
        command: applyNullable(existing?.command ?? null, event.command),
        args: applyNullable(existing?.args ?? null, event.args),
        cwd: applyNullable(existing?.cwd ?? partition.cwd, event.cwd),
        status,
        output,
        pendingUtf8Bytes,
        truncated: existing?.truncated ?? false,
        exitStatus: applyNullable(existing?.exitStatus ?? null, event.exitStatus),
        cancellable: event.cancellable ?? existing?.cancellable ?? false,
        meta: applyMetaKeyPatch(existing?.meta ?? null, event.meta),
      };

      let nextToolCalls = partition.toolCalls;
      const owningTool = findOwningToolCall(partition, entity);
      if (owningTool && !owningTool.linkedTerminalIds.includes(entity.terminalId)) {
        nextToolCalls = setInMap(partition.toolCalls, owningTool.toolCallId, {
          ...owningTool,
          linkedTerminalIds: [...owningTool.linkedTerminalIds, entity.terminalId],
        });
      }

      return commitPartition({
        ...partition,
        terminals: setInMap(partition.terminals, event.terminalId, entity),
        toolCalls: nextToolCalls,
      });
    }

    case 'terminal_output_chunk': {
      const existing =
        partition.terminals.get(event.terminalId) ?? defaultTerminal(event.terminalId, partition.cwd);

      let nextOutput = existing.output;
      let nextRemainder = existing.pendingUtf8Bytes;

      switch (event.payload.encoding) {
        case 'base64': {
          const decoded = decodeStreamingUtf8(
            nextRemainder,
            decodeBase64ToBytes(event.payload.dataBase64),
            existing.status !== 'running'
          );
          nextOutput += decoded.text;
          nextRemainder = decoded.remainder;
          break;
        }
        case 'text_delta': {
          nextOutput += event.payload.text;
          break;
        }
        case 'snapshot': {
          nextOutput = mergeTerminalOutputSnapshot(nextOutput, event.payload.text, {
            maxWindow: 4096,
            minOverlap: 1,
          });
          break;
        }
      }

      const bounded = truncateUtf8Tail(nextOutput, MAX_ENTITY_STORE_TERMINAL_BUFFER_BYTES);
      const entity: StoredTerminalEntity = {
        ...existing,
        output: bounded.text,
        pendingUtf8Bytes: nextRemainder,
        truncated: existing.truncated || bounded.truncated || event.truncated === true,
      };

      let nextToolCalls = partition.toolCalls;
      const owningTool = findOwningToolCall(partition, entity);
      if (owningTool && !owningTool.linkedTerminalIds.includes(entity.terminalId)) {
        nextToolCalls = setInMap(partition.toolCalls, owningTool.toolCallId, {
          ...owningTool,
          linkedTerminalIds: [...owningTool.linkedTerminalIds, entity.terminalId],
        });
      }

      return commitPartition({
        ...partition,
        terminals: setInMap(partition.terminals, event.terminalId, entity),
        toolCalls: nextToolCalls,
      });
    }

    case 'compaction_upserted': {
      const existing = partition.compactions.get(event.compactionId);
      let summaryBlocks = existing?.summaryBlocks ?? [];
      let awaitingPostResetChunks = existing?.awaitingPostResetChunks ?? false;
      if (event.summary === null) {
        summaryBlocks = [];
        awaitingPostResetChunks = false;
      } else if (event.summary !== undefined) {
        summaryBlocks = event.summary;
        awaitingPostResetChunks = event.summary.length === 0;
      }

      const entity: StoredCompactionEntity = {
        compactionId: event.compactionId,
        status: event.status ?? existing?.status ?? 'in_progress',
        trigger: applyNullable(existing?.trigger ?? null, event.trigger),
        preTokens: applyNullable(existing?.preTokens ?? null, event.preTokens),
        summaryBlocks,
        awaitingPostResetChunks,
        meta: applyMetaKeyPatch(existing?.meta ?? null, event.meta),
      };

      return commitPartition({
        ...partition,
        compactions: setInMap(partition.compactions, event.compactionId, entity),
      });
    }

    case 'compaction_summary_chunk': {
      const existing =
        partition.compactions.get(event.compactionId) ?? defaultCompaction(event.compactionId);
      return commitPartition({
        ...partition,
        compactions: setInMap(partition.compactions, event.compactionId, {
          ...existing,
          summaryBlocks: mergeAdjacentTextBlocks(existing.summaryBlocks, event.block),
          awaitingPostResetChunks: false,
        }),
      });
    }

    case 'plan_upserted': {
      return commitPartition({
        ...partition,
        plans: setInMap(partition.plans, event.plan.planId, event.plan),
      });
    }

    case 'plan_removed': {
      if (!partition.plans.has(event.planId)) return store;
      const nextPlans = new Map(partition.plans);
      nextPlans.delete(event.planId);
      return commitPartition({
        ...partition,
        plans: nextPlans,
      });
    }

    case 'subagent_upserted': {
      const existing = partition.subagents.get(event.subagentId);
      const resolvedCwd = applyNullable(existing?.cwd ?? partition.cwd, event.cwd);

      const entity: StoredSubagentEntity = {
        subagentId: event.subagentId,
        parentSessionId: scope.sessionId,
        childSessionId: event.childSessionId,
        name: applyNullable(existing?.name ?? null, event.name),
        role: applyNullable(existing?.role ?? null, event.role),
        description: applyNullable(existing?.description ?? null, event.description),
        status: event.status ?? existing?.status ?? 'pending',
        toolCallId: applyNullable(existing?.toolCallId ?? null, event.toolCallId),
        cwd: resolvedCwd,
        modelId: applyNullable(existing?.modelId ?? null, event.modelId),
        cancellable: event.cancellable ?? existing?.cancellable ?? false,
        summary: applyNullable(existing?.summary ?? null, event.summary),
        error: applyNullable(existing?.error ?? null, event.error),
        meta: applyMetaKeyPatch(existing?.meta ?? null, event.meta),
      };

      const childScope = childSessionScope(scope, event.childSessionId);
      const existingChild = store.partitions.get(event.childSessionId);
      const basePartitions = setInMap(
        store.partitions,
        event.childSessionId,
        existingChild
          ? { ...existingChild, scope: childScope, cwd: resolvedCwd ?? existingChild.cwd }
          : createEmptyPartition(childScope, resolvedCwd)
      );

      return commitPartition(
        {
          ...partition,
          subagents: setInMap(partition.subagents, event.subagentId, entity),
          childSessionToSubagentId: setInMap(
            partition.childSessionToSubagentId,
            event.childSessionId,
            event.subagentId
          ),
        },
        basePartitions
      );
    }

    case 'cursor_updated': {
      const targetKey = makeCursorTargetKey(scope.sessionId, event.targetType, event.targetId);
      const nextCursorsById = new Map(store.cursorsById);
      const nextCursorTargetIndex = new Map(store[CURSOR_TARGET_INDEX]);

      if (!event.canFork) {
        nextCursorsById.delete(event.cursorId);
        if (nextCursorTargetIndex.get(targetKey) === event.cursorId) {
          nextCursorTargetIndex.delete(targetKey);
        }
      } else {
        nextCursorsById.set(event.cursorId, {
          cursorId: event.cursorId,
          sessionId: scope.sessionId,
          targetType: event.targetType,
          targetId: event.targetId,
        });
        nextCursorTargetIndex.set(targetKey, event.cursorId);
      }

      return {
        ...store,
        cursorsById: nextCursorsById,
        [CURSOR_TARGET_INDEX]: nextCursorTargetIndex,
      };
    }

    case 'commands_updated': {
      return commitPartition({
        ...partition,
        commands: event.commands,
      });
    }

    case 'config_options_updated': {
      return commitPartition({
        ...partition,
        configOptions: event.configOptions,
      });
    }

    case 'session_info_updated': {
      return commitPartition({
        ...partition,
        sessionInfo: {
          title: applyNullable(partition.sessionInfo.title, event.title),
          titleSource: event.titleSource ?? partition.sessionInfo.titleSource,
          updatedAt: applyNullable(partition.sessionInfo.updatedAt, event.updatedAt),
          archived: event.archived ?? partition.sessionInfo.archived,
          meta: applyMetaKeyPatch(partition.sessionInfo.meta, event.meta),
        },
      });
    }

    case 'usage_updated': {
      return commitPartition({
        ...partition,
        latestUsage: event.usage,
      });
    }

    case 'notice': {
      return store;
    }

    case 'replay_completed': {
      return commitPartition({
        ...partition,
        replayCompleted: true,
      });
    }
  }
};
