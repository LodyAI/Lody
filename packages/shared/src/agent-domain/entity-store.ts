/**
 * Pure deterministic entity store (`AcpEntityStore`) for ACP v2 and uplifted v1 streams.
 *
 * Replaces scattered per-document `WeakMap` accumulators with an immutable,
 * replay-safe state machine keyed by `(sessionId, entityKind, entityId)`.
 *
 * Responsibilities:
 * - Three-state field patches (`keep`, `clear`, `set`) and V2 top-level `_meta` key patches
 * - `content: []` replay reset frames on messages and compactions without ghost items
 * - Prompt submission echo deduplication (`acknowledgePromptMessageId`) in any arrival order
 * - Pure streaming UTF-8 byte decoding across split base64 `terminal_output_chunk` boundaries
 * - Snapshot-style terminal output overlap merging for uplifted V1 streams
 * - Edit diff accumulation across non-terminal tool updates so bare `completed` updates keep diffs
 * - Hierarchical parent/child session tree registration, `cwd` inheritance, and `CursorRegistry`
 */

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
  applyNullablePatch,
  applyOptionalPatch,
  applyRequiredPatch,
  isTerminalDomainToolStatus,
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
  type SessionScope,
} from './types';

/** Maximum UTF-8 bytes retained per terminal in runtime memory before tail-trimming. */
export const MAX_ENTITY_STORE_TERMINAL_BUFFER_BYTES = 256 * 1024;

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const utf8Encoder = new TextEncoder();

/** Decode a standard base64 string into a `Uint8Array` without Node `Buffer` dependency. */
export const decodeBase64ToBytes = (base64: string): Uint8Array => {
  const sanitized = base64.replace(/[\r\n\s]/g, '');
  if (sanitized.length === 0) return new Uint8Array(0);
  const binary = globalThis.atob(sanitized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

/**
 * Determine how many trailing bytes in `bytes` belong to an incomplete, valid UTF-8
 * multi-byte sequence so they can be held until the next `terminal_output_chunk`.
 */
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

  let expectedLength = 0;
  if (lead >= 0xc2 && lead <= 0xdf) {
    expectedLength = 2;
  } else if (lead >= 0xe0 && lead <= 0xef) {
    expectedLength = 3;
  } else if (lead >= 0xf0 && lead <= 0xf4) {
    expectedLength = 4;
  } else {
    return 0;
  }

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

/**
 * Pure streaming UTF-8 decoder: joins `pendingBytes` (0–3 trailing incomplete bytes)
 * with `incomingBytes`, decodes all complete UTF-8 sequences, and returns the new
 * `remainder` bytes without mutating any stateful `TextDecoder`.
 */
export const decodeStreamingUtf8 = (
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

  if (combined.length === 0) {
    return { text: '', remainder: new Uint8Array(0) };
  }

  if (flush) {
    return {
      text: utf8Decoder.decode(combined),
      remainder: new Uint8Array(0),
    };
  }

  const incomplete = countTrailingIncompleteUtf8Bytes(combined);
  if (incomplete === 0) {
    return {
      text: utf8Decoder.decode(combined),
      remainder: new Uint8Array(0),
    };
  }

  const completeSlice = combined.subarray(0, combined.length - incomplete);
  const remainder = combined.slice(combined.length - incomplete);
  return {
    text: completeSlice.length > 0 ? utf8Decoder.decode(completeSlice) : '',
    remainder,
  };
};

/**
 * Merge snapshot-style terminal updates by suffix/prefix overlap (used when V1
 * providers send cumulative output snapshots rather than byte deltas).
 */
export const mergeSnapshotTerminalOutput = (previous: string, snapshot: string): string => {
  if (!previous) return snapshot;
  if (!snapshot) return previous;
  if (snapshot.startsWith(previous)) return snapshot;
  if (previous.endsWith(snapshot)) return previous;

  const maxOverlap = Math.min(previous.length, snapshot.length);
  for (let len = maxOverlap; len > 0; len -= 1) {
    if (previous.endsWith(snapshot.slice(0, len))) {
      return previous + snapshot.slice(len);
    }
  }
  return snapshot;
};

/** Trim a runtime string tail to `maxBytes` UTF-8 bytes without splitting surrogate pairs. */
const boundUtf8Tail = (
  value: string,
  maxBytes: number
): { readonly text: string; readonly truncated: boolean } => {
  if (value.length * 3 <= maxBytes) {
    return { text: value, truncated: false };
  }
  const encoded = utf8Encoder.encode(value);
  if (encoded.byteLength <= maxBytes) {
    return { text: value, truncated: false };
  }
  let start = value.length;
  let bytes = 0;
  while (start > 0) {
    const prev = value.charCodeAt(start - 1);
    const beforePrev = start >= 2 ? value.charCodeAt(start - 2) : 0;
    const isPair = prev >= 0xdc00 && prev <= 0xdfff && beforePrev >= 0xd800 && beforePrev <= 0xdbff;
    const width = isPair ? 4 : prev < 0x80 ? 1 : prev < 0x800 ? 2 : 3;
    if (bytes + width > maxBytes) break;
    bytes += width;
    start -= isPair ? 2 : 1;
  }
  return { text: value.slice(start), truncated: true };
};

/** Authoritative message entity materialized in `AcpEntityStore`. */
export interface StoredMessageEntity {
  readonly messageId: string;
  readonly sequence: number;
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
  readonly sequence: number;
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
  readonly sequence: number;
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
  readonly sequence: number;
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
  readonly sequence: number;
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
  readonly nextSequence: number;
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
  readonly cursorIdByTargetKey: ReadonlyMap<string, string>;
}

/** Atomic state transition emitted by `applyDomainEvent` for downstream consumers (`HistoryProjector`). */
export type EntityTransition =
  | {
      readonly kind: 'activity_updated';
      readonly scope: SessionScope;
      readonly previous: SessionActivitySnapshot;
      readonly current: SessionActivitySnapshot;
    }
  | {
      readonly kind: 'message_changed';
      readonly scope: SessionScope;
      readonly entity: StoredMessageEntity;
      readonly isResetOnly: boolean;
    }
  | {
      readonly kind: 'tool_call_changed';
      readonly scope: SessionScope;
      readonly entity: StoredToolCallEntity;
      readonly linkedTerminals: readonly StoredTerminalEntity[];
    }
  | {
      readonly kind: 'standalone_terminal_changed';
      readonly scope: SessionScope;
      readonly entity: StoredTerminalEntity;
    }
  | {
      readonly kind: 'compaction_changed';
      readonly scope: SessionScope;
      readonly entity: StoredCompactionEntity;
      readonly isResetOnly: boolean;
    }
  | {
      readonly kind: 'plan_changed';
      readonly scope: SessionScope;
      readonly planId: string;
      readonly plan: DomainPlanDocument | null;
    }
  | {
      readonly kind: 'subagent_changed';
      readonly scope: SessionScope;
      readonly entity: StoredSubagentEntity;
    }
  | {
      readonly kind: 'commands_changed';
      readonly scope: SessionScope;
      readonly commands: readonly DomainAvailableCommand[];
    }
  | {
      readonly kind: 'config_options_changed';
      readonly scope: SessionScope;
      readonly configOptions: readonly DomainConfigOption[];
    }
  | {
      readonly kind: 'session_info_changed';
      readonly scope: SessionScope;
      readonly sessionInfo: StoredSessionInfo;
    }
  | {
      readonly kind: 'usage_changed';
      readonly scope: SessionScope;
      readonly usage: DomainUsageBreakdown;
    }
  | {
      readonly kind: 'notice_emitted';
      readonly scope: SessionScope;
      readonly level: 'info' | 'warning' | 'error';
      readonly message: string;
      readonly code?: string;
    }
  | {
      readonly kind: 'replay_completed';
      readonly scope: SessionScope;
    };

/** Result of applying an event or acknowledgement to `AcpEntityStore`. */
export interface EntityStoreStep {
  readonly store: AcpEntityStore;
  readonly transitions: readonly EntityTransition[];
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
  nextSequence: 1,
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

/** Create an empty `AcpEntityStore`, optionally pre-seeded with a root session scope and `cwd`. */
export const createAcpEntityStore = (options?: {
  readonly rootSessionId?: AgentWireSessionId;
  readonly cwd?: string | null;
}): AcpEntityStore => {
  const partitions = new Map<AgentWireSessionId, SessionEntityPartition>();
  if (options?.rootSessionId) {
    partitions.set(
      options.rootSessionId,
      createEmptyPartition(
        {
          rootSessionId: options.rootSessionId,
          sessionId: options.rootSessionId,
          parentSessionId: null,
        },
        options.cwd ?? null
      )
    );
  }
  return {
    rootSessionId: options?.rootSessionId ?? null,
    partitions,
    cursorsById: new Map(),
    cursorIdByTargetKey: new Map(),
  };
};

/** Look up a forkable `cursorId` associated with a message, tool call, or turn. */
export const getForkCursorId = (
  store: AcpEntityStore,
  sessionId: AgentWireSessionId,
  targetType: 'message' | 'tool_call' | 'turn',
  targetId: string
): string | undefined =>
  store.cursorIdByTargetKey.get(makeCursorTargetKey(sessionId, targetType, targetId));

/**
 * Record an authoritative `PromptResponse.messageId` for echo deduplication.
 * Works identically whether `PromptResponse` arrives before or after `user_message`.
 */
export const acknowledgePromptMessageId = (
  store: AcpEntityStore,
  scope: SessionScope,
  messageId: string
): EntityStoreStep => {
  if (!messageId) return { store, transitions: [] };
  const existingPartition = store.partitions.get(scope.sessionId) ?? createEmptyPartition(scope);
  if (existingPartition.acknowledgedPromptMessageIds.has(messageId)) {
    return { store, transitions: [] };
  }

  const nextAck = new Set(existingPartition.acknowledgedPromptMessageIds);
  nextAck.add(messageId);

  let nextMessages = existingPartition.messages;
  const transitions: EntityTransition[] = [];
  const existingMsg = existingPartition.messages.get(messageId);
  if (existingMsg && !existingMsg.isAcknowledgedLocalEcho) {
    const updatedMsg: StoredMessageEntity = {
      ...existingMsg,
      isAcknowledgedLocalEcho: true,
    };
    const copy = new Map(existingPartition.messages);
    copy.set(messageId, updatedMsg);
    nextMessages = copy;
    transitions.push({
      kind: 'message_changed',
      scope,
      entity: updatedMsg,
      isResetOnly: false,
    });
  }

  const nextPartitions = new Map(store.partitions);
  nextPartitions.set(scope.sessionId, {
    ...existingPartition,
    acknowledgedPromptMessageIds: nextAck,
    messages: nextMessages,
  });

  return {
    store: {
      ...store,
      rootSessionId: store.rootSessionId ?? scope.rootSessionId,
      partitions: nextPartitions,
    },
    transitions,
  };
};

/** Reset child-session state upon re-resuming a parent session (per ACP v2 Child Sessions RFD). */
export const resetSessionForReplay = (
  store: AcpEntityStore,
  sessionId: AgentWireSessionId
): AcpEntityStore => {
  const target = store.partitions.get(sessionId);
  if (!target) return store;

  const toRemove = new Set<AgentWireSessionId>();
  const collectDescendants = (parentId: AgentWireSessionId) => {
    for (const [candidateId, partition] of store.partitions.entries()) {
      if (partition.scope.parentSessionId === parentId && !toRemove.has(candidateId)) {
        toRemove.add(candidateId);
        collectDescendants(candidateId);
      }
    }
  };
  collectDescendants(sessionId);

  const nextPartitions = new Map(store.partitions);
  for (const childId of toRemove) {
    nextPartitions.delete(childId);
  }
  nextPartitions.set(sessionId, {
    ...createEmptyPartition(target.scope, target.cwd),
    acknowledgedPromptMessageIds: target.acknowledgedPromptMessageIds,
    configOptions: target.configOptions,
    commands: target.commands,
    sessionInfo: target.sessionInfo,
  });

  return {
    ...store,
    partitions: nextPartitions,
  };
};

const mergeAdjacentTextBlocks = (
  existing: readonly DomainContentBlock[],
  incoming: DomainContentBlock
): readonly DomainContentBlock[] => {
  if (incoming.type === 'text' && existing.length > 0) {
    const last = existing[existing.length - 1]!;
    if (last.type === 'text') {
      const merged: DomainContentBlock = {
        ...last,
        text: last.text + incoming.text,
        meta: applyMetaKeyPatch(last.meta ?? null, incoming.meta),
      };
      return [...existing.slice(0, -1), merged];
    }
  }
  return [...existing, incoming];
};

const extractDiffsFromToolContent = (
  blocks: readonly DomainToolCallContentBlock[]
): readonly CanonicalDiff[] => {
  const diffs: CanonicalDiff[] = [];
  for (const block of blocks) {
    if (block.type === 'diff') {
      diffs.push(block.diff);
    }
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

const collectLinkedTerminals = (
  partition: SessionEntityPartition,
  toolCall: StoredToolCallEntity
): readonly StoredTerminalEntity[] => {
  const seen = new Set<string>();
  const result: StoredTerminalEntity[] = [];
  for (const id of toolCall.linkedTerminalIds) {
    const term = partition.terminals.get(id);
    if (term && !seen.has(id)) {
      seen.add(id);
      result.push(term);
    }
  }
  for (const term of partition.terminals.values()) {
    if (term.toolCallId === toolCall.toolCallId && !seen.has(term.terminalId)) {
      seen.add(term.terminalId);
      result.push(term);
    }
  }
  return result;
};

/**
 * Pure reducer applying one `AgentDomainEvent` to `AcpEntityStore` and returning
 * the updated store alongside precise `EntityTransition` descriptors.
 */
export const applyDomainEvent = (
  store: AcpEntityStore,
  event: AgentDomainEvent
): EntityStoreStep => {
  const scope = event.scope;
  const inheritedCwd =
    scope.parentSessionId !== null
      ? (store.partitions.get(scope.parentSessionId)?.cwd ?? null)
      : null;
  const partition =
    store.partitions.get(scope.sessionId) ?? createEmptyPartition(scope, inheritedCwd);

  const commitPartition = (
    nextPartition: SessionEntityPartition,
    transitions: readonly EntityTransition[],
    extraPartitions?: ReadonlyMap<AgentWireSessionId, SessionEntityPartition>
  ): EntityStoreStep => {
    const nextPartitions = new Map(extraPartitions ?? store.partitions);
    nextPartitions.set(scope.sessionId, nextPartition);
    return {
      store: {
        ...store,
        rootSessionId: store.rootSessionId ?? scope.rootSessionId,
        partitions: nextPartitions,
      },
      transitions,
    };
  };

  switch (event.kind) {
    case 'activity_changed': {
      if (areActivitySnapshotsEqual(partition.activity, event.snapshot)) {
        return { store, transitions: [] };
      }
      const previous = partition.activity;
      const nextUsage = event.snapshot.usage ?? partition.latestUsage;
      const transitions: EntityTransition[] = [
        {
          kind: 'activity_updated',
          scope,
          previous,
          current: event.snapshot,
        },
      ];
      if (event.snapshot.usage) {
        transitions.push({
          kind: 'usage_changed',
          scope,
          usage: event.snapshot.usage,
        });
      }
      return commitPartition(
        {
          ...partition,
          activity: event.snapshot,
          activeStreamingMessageByRole:
            event.snapshot.state === 'idle' ? {} : partition.activeStreamingMessageByRole,
          latestUsage: nextUsage,
        },
        transitions
      );
    }

    case 'message_upserted': {
      const existing = partition.messages.get(event.messageId);
      const sequence = existing?.sequence ?? partition.nextSequence;
      const nextSequence = existing ? partition.nextSequence : partition.nextSequence + 1;
      const isEcho =
        event.role === 'user' && partition.acknowledgedPromptMessageIds.has(event.messageId);

      let nextBlocks = existing?.blocks ?? [];
      let awaitingPostResetChunks = existing?.awaitingPostResetChunks ?? false;
      if (event.content.kind === 'clear') {
        nextBlocks = [];
        awaitingPostResetChunks = false;
      } else if (event.content.kind === 'set') {
        nextBlocks = event.content.value;
        awaitingPostResetChunks = event.content.value.length === 0;
      }

      const entity: StoredMessageEntity = {
        messageId: event.messageId,
        sequence,
        role: event.role,
        blocks: nextBlocks,
        phase: event.phase ?? existing?.phase,
        senderSessionId: event.senderSessionId ?? existing?.senderSessionId,
        recipientSessionId: event.recipientSessionId ?? existing?.recipientSessionId,
        isAcknowledgedLocalEcho: existing?.isAcknowledgedLocalEcho === true || isEcho,
        awaitingPostResetChunks,
        meta: applyMetaKeyPatch(existing?.meta ?? null, event.meta),
      };

      const nextMessages = new Map(partition.messages);
      nextMessages.set(event.messageId, entity);
      const nextActiveByRole = {
        ...partition.activeStreamingMessageByRole,
        [event.role]: event.messageId,
      };
      const isResetOnly = awaitingPostResetChunks && nextBlocks.length === 0;

      return commitPartition(
        {
          ...partition,
          nextSequence,
          messages: nextMessages,
          activeStreamingMessageByRole: nextActiveByRole,
        },
        [{ kind: 'message_changed', scope, entity, isResetOnly }]
      );
    }

    case 'message_chunk': {
      const roleKey = `${event.role}:${event.phase ?? ''}`;
      const resolvedId =
        event.messageId ??
        partition.activeStreamingMessageByRole[roleKey] ??
        partition.activeStreamingMessageByRole[event.role] ??
        `stream-${event.role}-${partition.nextSequence}`;
      const existing = partition.messages.get(resolvedId);
      const canAppendToExisting =
        existing !== undefined &&
        existing.role === event.role &&
        (event.messageId !== undefined ||
          (existing.phase ?? undefined) === (event.phase ?? undefined));

      const targetId = canAppendToExisting
        ? resolvedId
        : (event.messageId ?? `stream-${event.role}-${partition.nextSequence}`);
      const base = canAppendToExisting ? existing : partition.messages.get(targetId);
      const sequence = base?.sequence ?? partition.nextSequence;
      const nextSequence = base ? partition.nextSequence : partition.nextSequence + 1;
      const isEcho = event.role === 'user' && partition.acknowledgedPromptMessageIds.has(targetId);

      const nextBlocks = mergeAdjacentTextBlocks(base?.blocks ?? [], event.block);
      const entity: StoredMessageEntity = {
        messageId: targetId,
        sequence,
        role: event.role,
        blocks: nextBlocks,
        phase: event.phase ?? base?.phase,
        isAcknowledgedLocalEcho: base?.isAcknowledgedLocalEcho === true || isEcho,
        awaitingPostResetChunks: false,
        meta: applyMetaKeyPatch(base?.meta ?? null, event.meta),
      };

      const nextMessages = new Map(partition.messages);
      nextMessages.set(targetId, entity);
      const nextActiveByRole = {
        ...partition.activeStreamingMessageByRole,
        [event.role]: targetId,
        [roleKey]: targetId,
      };

      return commitPartition(
        {
          ...partition,
          nextSequence,
          messages: nextMessages,
          activeStreamingMessageByRole: nextActiveByRole,
        },
        [{ kind: 'message_changed', scope, entity, isResetOnly: false }]
      );
    }

    case 'tool_call_upserted': {
      const existing = partition.toolCalls.get(event.toolCallId);
      const sequence = existing?.sequence ?? partition.nextSequence;
      const nextSequence = existing ? partition.nextSequence : partition.nextSequence + 1;

      let baseTitle = existing?.baseTitle ?? null;
      let refinedTitle = existing?.refinedTitle ?? null;
      if (event.title.kind === 'clear') {
        refinedTitle = null;
        if (event.isInitial) baseTitle = null;
      } else if (event.title.kind === 'set') {
        const incomingTitle = event.title.value;
        if (!existing || event.isInitial || baseTitle === null) {
          baseTitle = incomingTitle;
        } else if (incomingTitle.length > 0 && incomingTitle !== baseTitle) {
          refinedTitle = incomingTitle;
        }
      }
      const effectiveTitle = refinedTitle ?? baseTitle;

      const toolKind = applyOptionalPatch(existing?.toolKind, event.toolKind);
      const status = applyRequiredPatch(
        existing?.status ?? 'pending',
        event.status,
        existing?.status ?? 'pending'
      );

      let content = existing?.content ?? [];
      let accumulatedDiffs = existing?.accumulatedDiffs ?? [];
      if (event.content.kind === 'clear') {
        content = [];
        accumulatedDiffs = [];
      } else if (event.content.kind === 'set') {
        content = event.content.value;
        if (event.content.value.length === 0 && !event.isInitial) {
          accumulatedDiffs = [];
        } else {
          accumulatedDiffs = mergeAccumulatedDiffs(
            accumulatedDiffs,
            extractDiffsFromToolContent(event.content.value)
          );
        }
      }

      const locations =
        event.locations.kind === 'clear'
          ? []
          : event.locations.kind === 'set'
            ? event.locations.value
            : (existing?.locations ?? []);

      const rawInput = applyOptionalPatch(existing?.rawInput, event.rawInput);
      const rawOutput = applyOptionalPatch(existing?.rawOutput, event.rawOutput);
      const cancellable = applyRequiredPatch(
        existing?.cancellable ?? false,
        event.cancellable,
        false
      );

      const contentTermIds = extractTerminalRefsFromToolContent(content);
      const mergedTermIds = Array.from(
        new Set([...(existing?.linkedTerminalIds ?? []), ...contentTermIds])
      );

      const entity: StoredToolCallEntity = {
        toolCallId: event.toolCallId,
        sequence,
        baseTitle,
        refinedTitle,
        effectiveTitle,
        toolKind,
        status,
        content,
        accumulatedDiffs,
        streamedTextBuffer:
          event.content.kind === 'clear' ||
          (event.content.kind === 'set' && event.content.value.length > 0)
            ? ''
            : (existing?.streamedTextBuffer ?? ''),
        locations,
        rawInput,
        rawOutput,
        cancellable,
        linkedTerminalIds: mergedTermIds,
        meta: applyMetaKeyPatch(existing?.meta ?? null, event.meta),
      };

      const nextToolCalls = new Map(partition.toolCalls);
      nextToolCalls.set(event.toolCallId, entity);
      const nextPartition: SessionEntityPartition = {
        ...partition,
        nextSequence,
        toolCalls: nextToolCalls,
      };

      return commitPartition(nextPartition, [
        {
          kind: 'tool_call_changed',
          scope,
          entity,
          linkedTerminals: collectLinkedTerminals(nextPartition, entity),
        },
      ]);
    }

    case 'tool_call_chunk': {
      const existing = partition.toolCalls.get(event.toolCallId);
      const sequence = existing?.sequence ?? partition.nextSequence;
      const nextSequence = existing ? partition.nextSequence : partition.nextSequence + 1;
      const streamedTextBuffer = (existing?.streamedTextBuffer ?? '') + event.deltaText;

      const entity: StoredToolCallEntity = existing
        ? {
            ...existing,
            streamedTextBuffer,
          }
        : {
            toolCallId: event.toolCallId,
            sequence,
            baseTitle: null,
            refinedTitle: null,
            effectiveTitle: null,
            toolKind: undefined,
            status: 'in_progress',
            content: [],
            accumulatedDiffs: [],
            streamedTextBuffer,
            locations: [],
            rawInput: undefined,
            rawOutput: undefined,
            cancellable: false,
            linkedTerminalIds: [],
            meta: null,
          };

      const nextToolCalls = new Map(partition.toolCalls);
      nextToolCalls.set(event.toolCallId, entity);
      const nextPartition: SessionEntityPartition = {
        ...partition,
        nextSequence,
        toolCalls: nextToolCalls,
      };

      return commitPartition(nextPartition, [
        {
          kind: 'tool_call_changed',
          scope,
          entity,
          linkedTerminals: collectLinkedTerminals(nextPartition, entity),
        },
      ]);
    }

    case 'terminal_upserted': {
      const existing = partition.terminals.get(event.terminalId);
      const sequence = existing?.sequence ?? partition.nextSequence;
      const nextSequence = existing ? partition.nextSequence : partition.nextSequence + 1;
      const status = applyRequiredPatch(
        existing?.status ?? 'running',
        event.status,
        existing?.status ?? 'running'
      );
      const isSettled = status !== 'running';

      let output = existing?.output ?? '';
      let pendingUtf8Bytes = existing?.pendingUtf8Bytes ?? new Uint8Array(0);
      if (isSettled && pendingUtf8Bytes.length > 0) {
        const flushed = decodeStreamingUtf8(pendingUtf8Bytes, new Uint8Array(0), true);
        output += flushed.text;
        pendingUtf8Bytes = flushed.remainder;
      }

      const entity: StoredTerminalEntity = {
        terminalId: event.terminalId,
        sequence,
        toolCallId: applyNullablePatch(existing?.toolCallId ?? null, event.toolCallId),
        command: applyNullablePatch(existing?.command ?? null, event.command),
        args: applyNullablePatch(existing?.args ?? null, event.args),
        cwd: applyNullablePatch(existing?.cwd ?? partition.cwd, event.cwd),
        status,
        output,
        pendingUtf8Bytes,
        truncated: existing?.truncated ?? false,
        exitStatus: applyNullablePatch(existing?.exitStatus ?? null, event.exitStatus),
        cancellable: applyRequiredPatch(existing?.cancellable ?? false, event.cancellable, false),
        meta: applyMetaKeyPatch(existing?.meta ?? null, event.meta),
      };

      const nextTerminals = new Map(partition.terminals);
      nextTerminals.set(event.terminalId, entity);

      let nextToolCalls = partition.toolCalls;
      let linkedToolEntity: StoredToolCallEntity | undefined;
      if (entity.toolCallId) {
        const parentTool = partition.toolCalls.get(entity.toolCallId);
        if (parentTool) {
          const updatedIds = parentTool.linkedTerminalIds.includes(entity.terminalId)
            ? parentTool.linkedTerminalIds
            : [...parentTool.linkedTerminalIds, entity.terminalId];
          linkedToolEntity =
            updatedIds === parentTool.linkedTerminalIds
              ? parentTool
              : { ...parentTool, linkedTerminalIds: updatedIds };
          if (linkedToolEntity !== parentTool) {
            const copy = new Map(partition.toolCalls);
            copy.set(parentTool.toolCallId, linkedToolEntity);
            nextToolCalls = copy;
          }
        }
      }

      const nextPartition: SessionEntityPartition = {
        ...partition,
        nextSequence,
        terminals: nextTerminals,
        toolCalls: nextToolCalls,
      };

      const transitions: EntityTransition[] = linkedToolEntity
        ? [
            {
              kind: 'tool_call_changed',
              scope,
              entity: linkedToolEntity,
              linkedTerminals: collectLinkedTerminals(nextPartition, linkedToolEntity),
            },
          ]
        : [{ kind: 'standalone_terminal_changed', scope, entity }];

      return commitPartition(nextPartition, transitions);
    }

    case 'terminal_output_chunk': {
      const existing = partition.terminals.get(event.terminalId);
      const sequence = existing?.sequence ?? partition.nextSequence;
      const nextSequence = existing ? partition.nextSequence : partition.nextSequence + 1;

      let nextOutput = existing?.output ?? '';
      let nextRemainder = existing?.pendingUtf8Bytes ?? new Uint8Array(0);

      if (event.dataBase64 !== undefined) {
        const incomingBytes = decodeBase64ToBytes(event.dataBase64);
        const decoded = decodeStreamingUtf8(
          nextRemainder,
          incomingBytes,
          existing !== undefined && existing.status !== 'running'
        );
        nextOutput += decoded.text;
        nextRemainder = decoded.remainder;
      } else if (event.textDelta !== undefined) {
        nextOutput += event.textDelta;
      } else if (event.snapshotText !== undefined) {
        nextOutput = mergeSnapshotTerminalOutput(nextOutput, event.snapshotText);
      }

      const bounded = boundUtf8Tail(nextOutput, MAX_ENTITY_STORE_TERMINAL_BUFFER_BYTES);
      const entity: StoredTerminalEntity = existing
        ? {
            ...existing,
            output: bounded.text,
            pendingUtf8Bytes: nextRemainder,
            truncated: existing.truncated || bounded.truncated || event.truncated === true,
          }
        : {
            terminalId: event.terminalId,
            sequence,
            toolCallId: null,
            command: null,
            args: null,
            cwd: partition.cwd,
            status: 'running',
            output: bounded.text,
            pendingUtf8Bytes: nextRemainder,
            truncated: bounded.truncated || event.truncated === true,
            exitStatus: null,
            cancellable: false,
            meta: null,
          };

      const nextTerminals = new Map(partition.terminals);
      nextTerminals.set(event.terminalId, entity);
      const nextPartition: SessionEntityPartition = {
        ...partition,
        nextSequence,
        terminals: nextTerminals,
      };

      const owningTool =
        (entity.toolCallId ? nextPartition.toolCalls.get(entity.toolCallId) : undefined) ??
        Array.from(nextPartition.toolCalls.values()).find((tc) =>
          tc.linkedTerminalIds.includes(entity.terminalId)
        );

      const transitions: EntityTransition[] = owningTool
        ? [
            {
              kind: 'tool_call_changed',
              scope,
              entity: owningTool,
              linkedTerminals: collectLinkedTerminals(nextPartition, owningTool),
            },
          ]
        : [{ kind: 'standalone_terminal_changed', scope, entity }];

      return commitPartition(nextPartition, transitions);
    }

    case 'compaction_upserted': {
      const existing = partition.compactions.get(event.compactionId);
      const sequence = existing?.sequence ?? partition.nextSequence;
      const nextSequence = existing ? partition.nextSequence : partition.nextSequence + 1;

      let summaryBlocks = existing?.summaryBlocks ?? [];
      let awaitingPostResetChunks = existing?.awaitingPostResetChunks ?? false;
      if (event.summary.kind === 'clear') {
        summaryBlocks = [];
        awaitingPostResetChunks = false;
      } else if (event.summary.kind === 'set') {
        summaryBlocks = event.summary.value;
        awaitingPostResetChunks = event.summary.value.length === 0;
      }

      const entity: StoredCompactionEntity = {
        compactionId: event.compactionId,
        sequence,
        status: applyRequiredPatch(
          existing?.status ?? 'in_progress',
          event.status,
          existing?.status ?? 'in_progress'
        ),
        trigger: applyNullablePatch(existing?.trigger ?? null, event.trigger),
        preTokens: applyNullablePatch(existing?.preTokens ?? null, event.preTokens),
        summaryBlocks,
        awaitingPostResetChunks,
        meta: applyMetaKeyPatch(existing?.meta ?? null, event.meta),
      };

      const nextCompactions = new Map(partition.compactions);
      nextCompactions.set(event.compactionId, entity);
      const isResetOnly =
        awaitingPostResetChunks &&
        summaryBlocks.length === 0 &&
        existing !== undefined &&
        existing.status === entity.status;

      return commitPartition(
        {
          ...partition,
          nextSequence,
          compactions: nextCompactions,
        },
        [{ kind: 'compaction_changed', scope, entity, isResetOnly }]
      );
    }

    case 'compaction_summary_chunk': {
      const existing = partition.compactions.get(event.compactionId);
      const sequence = existing?.sequence ?? partition.nextSequence;
      const nextSequence = existing ? partition.nextSequence : partition.nextSequence + 1;

      const entity: StoredCompactionEntity = existing
        ? {
            ...existing,
            summaryBlocks: mergeAdjacentTextBlocks(existing.summaryBlocks, event.block),
            awaitingPostResetChunks: false,
          }
        : {
            compactionId: event.compactionId,
            sequence,
            status: 'in_progress',
            trigger: null,
            preTokens: null,
            summaryBlocks: [event.block],
            awaitingPostResetChunks: false,
            meta: null,
          };

      const nextCompactions = new Map(partition.compactions);
      nextCompactions.set(event.compactionId, entity);

      return commitPartition(
        {
          ...partition,
          nextSequence,
          compactions: nextCompactions,
        },
        [{ kind: 'compaction_changed', scope, entity, isResetOnly: false }]
      );
    }

    case 'plan_upserted': {
      const nextPlans = new Map(partition.plans);
      nextPlans.set(event.plan.planId, event.plan);
      return commitPartition(
        {
          ...partition,
          plans: nextPlans,
        },
        [{ kind: 'plan_changed', scope, planId: event.plan.planId, plan: event.plan }]
      );
    }

    case 'plan_removed': {
      if (!partition.plans.has(event.planId)) return { store, transitions: [] };
      const nextPlans = new Map(partition.plans);
      nextPlans.delete(event.planId);
      return commitPartition(
        {
          ...partition,
          plans: nextPlans,
        },
        [{ kind: 'plan_changed', scope, planId: event.planId, plan: null }]
      );
    }

    case 'subagent_upserted': {
      const existing = partition.subagents.get(event.subagentId);
      const sequence = existing?.sequence ?? partition.nextSequence;
      const nextSequence = existing ? partition.nextSequence : partition.nextSequence + 1;
      const resolvedCwd = applyNullablePatch(existing?.cwd ?? partition.cwd, event.cwd);

      const entity: StoredSubagentEntity = {
        subagentId: event.subagentId,
        sequence,
        parentSessionId: scope.sessionId,
        childSessionId: event.childSessionId,
        name: applyNullablePatch(existing?.name ?? null, event.name),
        role: applyNullablePatch(existing?.role ?? null, event.role),
        description: applyNullablePatch(existing?.description ?? null, event.description),
        status: applyRequiredPatch(
          existing?.status ?? 'pending',
          event.status,
          existing?.status ?? 'pending'
        ),
        toolCallId: applyNullablePatch(existing?.toolCallId ?? null, event.toolCallId),
        cwd: resolvedCwd,
        modelId: applyNullablePatch(existing?.modelId ?? null, event.modelId),
        cancellable: applyRequiredPatch(existing?.cancellable ?? false, event.cancellable, false),
        summary: applyNullablePatch(existing?.summary ?? null, event.summary),
        error: applyNullablePatch(existing?.error ?? null, event.error),
        meta: applyMetaKeyPatch(existing?.meta ?? null, event.meta),
      };

      const nextSubagents = new Map(partition.subagents);
      nextSubagents.set(event.subagentId, entity);
      const nextChildMap = new Map(partition.childSessionToSubagentId);
      nextChildMap.set(event.childSessionId, event.subagentId);

      const extraPartitions = new Map(store.partitions);
      const childScope: SessionScope = {
        rootSessionId: scope.rootSessionId,
        sessionId: event.childSessionId,
        parentSessionId: scope.sessionId,
      };
      const existingChild = extraPartitions.get(event.childSessionId);
      extraPartitions.set(
        event.childSessionId,
        existingChild
          ? { ...existingChild, scope: childScope, cwd: resolvedCwd ?? existingChild.cwd }
          : createEmptyPartition(childScope, resolvedCwd)
      );

      return commitPartition(
        {
          ...partition,
          nextSequence,
          subagents: nextSubagents,
          childSessionToSubagentId: nextChildMap,
        },
        [{ kind: 'subagent_changed', scope, entity }],
        extraPartitions
      );
    }

    case 'cursor_updated': {
      const targetKey = makeCursorTargetKey(scope.sessionId, event.targetType, event.targetId);
      const nextCursorsById = new Map(store.cursorsById);
      const nextCursorIdByTargetKey = new Map(store.cursorIdByTargetKey);

      if (!event.canFork) {
        nextCursorsById.delete(event.cursorId);
        if (nextCursorIdByTargetKey.get(targetKey) === event.cursorId) {
          nextCursorIdByTargetKey.delete(targetKey);
        }
      } else {
        const record: StoredCursorRecord = {
          cursorId: event.cursorId,
          sessionId: scope.sessionId,
          targetType: event.targetType,
          targetId: event.targetId,
        };
        nextCursorsById.set(event.cursorId, record);
        nextCursorIdByTargetKey.set(targetKey, event.cursorId);
      }

      return {
        store: {
          ...store,
          cursorsById: nextCursorsById,
          cursorIdByTargetKey: nextCursorIdByTargetKey,
        },
        transitions: [],
      };
    }

    case 'commands_updated': {
      return commitPartition(
        {
          ...partition,
          commands: event.commands,
        },
        [{ kind: 'commands_changed', scope, commands: event.commands }]
      );
    }

    case 'config_options_updated': {
      return commitPartition(
        {
          ...partition,
          configOptions: event.configOptions,
        },
        [{ kind: 'config_options_changed', scope, configOptions: event.configOptions }]
      );
    }

    case 'session_info_updated': {
      const sessionInfo: StoredSessionInfo = {
        title: applyNullablePatch(partition.sessionInfo.title, event.title),
        titleSource: event.titleSource ?? partition.sessionInfo.titleSource,
        updatedAt: applyNullablePatch(partition.sessionInfo.updatedAt, event.updatedAt),
        archived: applyRequiredPatch(
          partition.sessionInfo.archived,
          event.archived,
          partition.sessionInfo.archived
        ),
        meta: applyMetaKeyPatch(partition.sessionInfo.meta, event.meta),
      };
      return commitPartition(
        {
          ...partition,
          sessionInfo,
        },
        [{ kind: 'session_info_changed', scope, sessionInfo }]
      );
    }

    case 'usage_updated': {
      return commitPartition(
        {
          ...partition,
          latestUsage: event.usage,
        },
        [{ kind: 'usage_changed', scope, usage: event.usage }]
      );
    }

    case 'notice': {
      return {
        store,
        transitions: [
          {
            kind: 'notice_emitted',
            scope,
            level: event.level,
            message: event.message,
            code: event.code,
          },
        ],
      };
    }

    case 'replay_completed': {
      return commitPartition(
        {
          ...partition,
          replayCompleted: true,
        },
        [{ kind: 'replay_completed', scope }]
      );
    }
  }
};
