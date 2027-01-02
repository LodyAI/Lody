/**
 * Pure, deterministic, protocol-neutral `AcpEntityStore` (`agent-domain/entity-store.ts`).
 *
 * Consolidates per-session entity state for ACP v2 streams (and uplifted V1 streams)
 * with zero dependencies on `@agentclientprotocol/sdk`, `acp-extension-core`, or Node APIs:
 *
 * - Three-state field upsert (`undefined` keep / `null` clear / `T` set) and top-level
 *   `_meta` key-level replacement (`applyMetaKeyPatch`).
 * - Streaming UTF-8 decoding (`TextDecoder` with `{ stream: true }`) over base64
 *   `terminal_output_chunk` frames with bidirectional `terminalId <-> toolCallId` linking
 *   and bounded UTF-8 tail retention.
 * - Replay `content: []` / `summary: []` buffer resets without emitting blank frames.
 * - Live `user_message` echo deduplication keyed by `session/prompt` `{ messageId }` receipts
 *   (cleared on replay reset).
 * - Multi-level subagent tree lineage with monotonic terminal-state guards and disconnect
 *   reconciliation.
 * - Unified `ForkCursorStore` ownership and recursive descendant purge on replay reset.
 */

import type {
  AgentDomainEvent,
  DomainMessagePhase,
  DomainMessageRole,
  SessionActivitySnapshot,
} from './events';
import {
  applyForkCursorEvent,
  createForkCursorStore,
  resetSessionCursorsForReplay,
  resolveForkCursorId as resolveForkCursorFromStore,
  type ForkCursorStore,
} from './fork-cursor-store';
import {
  applyMetaKeyPatch,
  rootSessionScope,
  type AgentWireSessionId,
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

/** Upper UTF-8 byte ceiling retained per live terminal buffer inside `AcpEntityStore`. */
export const MAX_ENTITY_TERMINAL_TAIL_BYTES = 16 * 1024;

/** Stored authoritative state of a conversation message entity. */
export interface StoredMessageEntity {
  readonly messageId: string;
  readonly role: DomainMessageRole;
  readonly content: readonly DomainContentBlock[];
  readonly phase?: DomainMessagePhase;
  readonly senderSessionId?: AgentWireSessionId;
  readonly recipientSessionId?: AgentWireSessionId;
  readonly meta?: Record<string, unknown>;
}

/** Stored authoritative state of a tool call entity after three-state upsert merging. */
export interface StoredToolCallEntity {
  readonly toolCallId: string;
  readonly title?: string;
  readonly toolKind?: DomainToolKind;
  readonly status?: DomainToolCallStatus;
  readonly content?: readonly DomainToolCallContentBlock[];
  readonly locations?: readonly DomainToolCallLocation[];
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
  readonly cancellable?: boolean;
  readonly meta?: Record<string, unknown>;
  readonly terminalIds: readonly string[];
}

/** Immutable snapshot of a stored agent-managed terminal entity. */
export interface StoredTerminalSnapshot {
  readonly terminalId: string;
  readonly toolCallId?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly status: 'running' | 'completed' | 'failed' | 'cancelled';
  readonly exitStatus?: DomainTerminalExitStatus;
  readonly cancellable?: boolean;
  readonly outputTail: string;
  readonly truncated: boolean;
  readonly stream: 'stdout' | 'stderr' | 'combined';
  readonly meta?: Record<string, unknown>;
}

/** Stored authoritative state of a timeline compaction entity. */
export interface StoredCompactionEntity {
  readonly compactionId: string;
  readonly status: 'in_progress' | 'completed' | 'failed' | 'cancelled';
  readonly trigger?: 'auto' | 'manual';
  readonly preTokens?: number;
  readonly summary: readonly DomainContentBlock[];
  readonly meta?: Record<string, unknown>;
}

/** Subagent lifecycle status stored in `AcpEntityStore`. */
export type StoredSubagentStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'unknown';

/** Stored authoritative state of a subagent child session in the session tree. */
export interface StoredSubagentEntity {
  readonly subagentId: string;
  readonly childSessionId: AgentWireSessionId;
  readonly parentSessionId: AgentWireSessionId;
  readonly rootSessionId: AgentWireSessionId;
  readonly name?: string;
  readonly role?: string;
  readonly description?: string;
  readonly status: StoredSubagentStatus;
  readonly toolCallId?: string;
  readonly cwd?: string;
  readonly modelId?: string;
  readonly cancellable?: boolean;
  readonly summary?: string;
  readonly error?: string;
  readonly disconnected?: boolean;
  readonly meta?: Record<string, unknown>;
}

/** Authoritative transition produced when applying one `AgentDomainEvent` to `AcpEntityStore`. */
export type EntityStoreTransition =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'message_delta';
      readonly scope: SessionScope;
      readonly role: DomainMessageRole;
      readonly messageId?: string;
      readonly block: DomainContentBlock;
      readonly phase?: DomainMessagePhase;
      readonly meta?: Record<string, unknown>;
    }
  | {
      readonly kind: 'message_snapshot';
      readonly scope: SessionScope;
      readonly entity: StoredMessageEntity;
    }
  | {
      readonly kind: 'tool_call';
      readonly scope: SessionScope;
      readonly isInitial: boolean;
      readonly entity: StoredToolCallEntity;
      readonly linkedTerminal?: StoredTerminalSnapshot;
    }
  | {
      readonly kind: 'terminal';
      readonly scope: SessionScope;
      readonly isInitial: boolean;
      readonly terminal: StoredTerminalSnapshot;
      readonly deltaText?: string;
      readonly ownerToolCallId?: string;
    }
  | {
      readonly kind: 'compaction';
      readonly scope: SessionScope;
      readonly isInitial: boolean;
      readonly entity: StoredCompactionEntity;
    }
  | {
      readonly kind: 'subagent';
      readonly scope: SessionScope;
      readonly isInitial: boolean;
      readonly entity: StoredSubagentEntity;
    }
  | {
      readonly kind: 'plan';
      readonly scope: SessionScope;
      readonly plan: DomainPlanDocument;
      readonly meta?: Record<string, unknown>;
    }
  | {
      readonly kind: 'plan_removed';
      readonly scope: SessionScope;
      readonly planId: string;
    }
  | {
      readonly kind: 'commands';
      readonly scope: SessionScope;
      readonly commands: readonly DomainAvailableCommand[];
    }
  | {
      readonly kind: 'config_options';
      readonly scope: SessionScope;
      readonly configOptions: readonly DomainConfigOption[];
    }
  | {
      readonly kind: 'session_info';
      readonly scope: SessionScope;
      readonly title?: string | null;
      readonly titleSource?: 'auto' | 'user' | 'fallback';
      readonly updatedAt?: string | null;
      readonly archived?: boolean;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'usage';
      readonly scope: SessionScope;
      readonly usage: DomainUsageBreakdown;
    }
  | {
      readonly kind: 'activity';
      readonly scope: SessionScope;
      readonly snapshot: SessionActivitySnapshot;
    }
  | {
      readonly kind: 'replay_completed';
      readonly scope: SessionScope;
    };

interface MutableTerminalState {
  terminalId: string;
  toolCallId?: string;
  command?: string;
  args?: readonly string[];
  cwd?: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  exitStatus?: DomainTerminalExitStatus;
  cancellable?: boolean;
  outputTail: string;
  truncated: boolean;
  stream: 'stdout' | 'stderr' | 'combined';
  meta?: Record<string, unknown>;
  decoder: TextDecoder;
  flushed: boolean;
}

interface MutableSessionEntityState {
  readonly messages: Map<string, StoredMessageEntity>;
  readonly toolCalls: Map<string, StoredToolCallEntity>;
  readonly terminals: Map<string, MutableTerminalState>;
  readonly terminalToToolCall: Map<string, string>;
  readonly compactions: Map<string, StoredCompactionEntity>;
  readonly acknowledgedUserMessageIds: Set<string>;
  inFlightUserSubmissions: number;
}

const ENTITY_STORE_INTERNAL = Symbol('AcpEntityStoreInternal');

interface AcpEntityStoreInternal {
  rootSessionId: AgentWireSessionId | null;
  cursors: ForkCursorStore;
  readonly sessions: Map<AgentWireSessionId, MutableSessionEntityState>;
  readonly parentBySession: Map<AgentWireSessionId, AgentWireSessionId>;
  readonly subagentsByChildSession: Map<AgentWireSessionId, StoredSubagentEntity>;
}

/** Opaque handle for the pure per-runtime entity & cursor state machine. */
export interface AcpEntityStore {
  readonly [ENTITY_STORE_INTERNAL]: AcpEntityStoreInternal;
}

const createEmptySessionState = (): MutableSessionEntityState => ({
  messages: new Map(),
  toolCalls: new Map(),
  terminals: new Map(),
  terminalToToolCall: new Map(),
  compactions: new Map(),
  acknowledgedUserMessageIds: new Set(),
  inFlightUserSubmissions: 0,
});

const getOrCreateSessionState = (
  internal: AcpEntityStoreInternal,
  sessionId: AgentWireSessionId
): MutableSessionEntityState => {
  let state = internal.sessions.get(sessionId);
  if (!state) {
    state = createEmptySessionState();
    internal.sessions.set(sessionId, state);
  }
  return state;
};

const isTerminalSubagentStatus = (status: StoredSubagentStatus): boolean =>
  status === 'completed' || status === 'failed' || status === 'cancelled';

const isTerminalTerminalStatus = (status: MutableTerminalState['status']): boolean =>
  status === 'completed' || status === 'failed' || status === 'cancelled';

/** Pure three-state field merge: `undefined` keeps, `null` clears, concrete value overwrites. */
const applyThreeStatePatch = <T>(
  previous: T | undefined,
  incoming: T | null | undefined
): T | undefined => {
  if (incoming === undefined) return previous;
  if (incoming === null) return undefined;
  return incoming;
};

const flattenTextContent = (blocks: readonly DomainContentBlock[] | undefined): string | null => {
  if (!blocks || blocks.length === 0) return null;
  let text = '';
  for (const block of blocks) {
    if (block.type !== 'text') return null;
    text += block.text;
  }
  return text;
};

// Only a whole-message upsert has a known origin in the stored message. A chunk
// with the same messageId is still a delta, even if it repeats the entire text.
const streamedSnapshotSuffix = (
  previous: StoredMessageEntity | undefined,
  next: StoredMessageEntity
): string | undefined => {
  if (!previous || previous.role !== next.role || previous.phase !== next.phase) return;
  const prevText = flattenTextContent(previous.content);
  const nextText = flattenTextContent(next.content);
  if (prevText === null || nextText === null) return;
  if (next.role === 'assistant' || next.role === 'thought') {
    return nextText.startsWith(prevText) ? nextText.slice(prevText.length) : undefined;
  }
  return prevText === nextText &&
    JSON.stringify(previous.meta ?? null) === JSON.stringify(next.meta ?? null)
    ? ''
    : undefined;
};

const mergeMeta = (
  previous: Record<string, unknown> | undefined,
  incoming: Record<string, unknown> | null | undefined
): Record<string, unknown> | undefined =>
  applyMetaKeyPatch(previous ?? null, incoming) ?? undefined;

/** Pure RFC 4648 base64 decoder with zero Node or browser-global dependencies. */
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < alphabet.length; i += 1) {
    table[alphabet.charCodeAt(i)] = i;
  }
  return table;
})();

const decodeBase64ToBytes = (base64: string): Uint8Array => {
  const cleaned = base64.replace(/[\r\n\s]+/g, '');
  if (cleaned.length === 0) return new Uint8Array(0);

  let padding = 0;
  if (cleaned.endsWith('==')) padding = 2;
  else if (cleaned.endsWith('=')) padding = 1;

  const outputLength = Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
  const bytes = new Uint8Array(outputLength);
  let outIndex = 0;

  for (let i = 0; i < cleaned.length; i += 4) {
    const c0 = cleaned.charCodeAt(i);
    const c1 = cleaned.charCodeAt(i + 1);
    const c2 = i + 2 < cleaned.length ? cleaned.charCodeAt(i + 2) : 61;
    const c3 = i + 3 < cleaned.length ? cleaned.charCodeAt(i + 3) : 61;

    const v0 = c0 < 128 ? (BASE64_LOOKUP[c0] ?? -1) : -1;
    const v1 = c1 < 128 ? (BASE64_LOOKUP[c1] ?? -1) : -1;
    const v2 = c2 === 61 ? 0 : c2 < 128 ? (BASE64_LOOKUP[c2] ?? -1) : -1;
    const v3 = c3 === 61 ? 0 : c3 < 128 ? (BASE64_LOOKUP[c3] ?? -1) : -1;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) {
      break;
    }

    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (outIndex < outputLength) bytes[outIndex++] = (triple >> 16) & 0xff;
    if (c2 !== 61 && outIndex < outputLength) bytes[outIndex++] = (triple >> 8) & 0xff;
    if (c3 !== 61 && outIndex < outputLength) bytes[outIndex++] = triple & 0xff;
  }

  return outIndex === outputLength ? bytes : bytes.subarray(0, outIndex);
};

/** Keep a valid UTF-8 tail within `maxBytes` without splitting UTF-16 surrogate pairs. */
const truncateUtf8TailPure = (
  value: string,
  maxBytes: number
): { readonly text: string; readonly truncated: boolean } => {
  let bytes = 0;
  let index = value.length;
  while (index > 0) {
    const prev = value.charCodeAt(index - 1);
    const beforePrev = index >= 2 ? value.charCodeAt(index - 2) : 0;
    const isSurrogatePair =
      prev >= 0xdc00 && prev <= 0xdfff && beforePrev >= 0xd800 && beforePrev <= 0xdbff;
    const width = isSurrogatePair ? 4 : prev < 0x80 ? 1 : prev < 0x800 ? 2 : 3;
    if (bytes + width > maxBytes) {
      return { text: value.slice(index), truncated: true };
    }
    bytes += width;
    index -= isSurrogatePair ? 2 : 1;
  }
  return { text: value, truncated: false };
};

const snapshotTerminal = (state: MutableTerminalState): StoredTerminalSnapshot => ({
  terminalId: state.terminalId,
  ...(state.toolCallId !== undefined ? { toolCallId: state.toolCallId } : {}),
  ...(state.command !== undefined ? { command: state.command } : {}),
  ...(state.args !== undefined ? { args: state.args } : {}),
  ...(state.cwd !== undefined ? { cwd: state.cwd } : {}),
  status: state.status,
  ...(state.exitStatus !== undefined ? { exitStatus: state.exitStatus } : {}),
  ...(state.cancellable !== undefined ? { cancellable: state.cancellable } : {}),
  outputTail: state.outputTail,
  truncated: state.truncated,
  stream: state.stream,
  ...(state.meta !== undefined ? { meta: state.meta } : {}),
});

const createTerminalState = (terminalId: string): MutableTerminalState => ({
  terminalId,
  status: 'running',
  outputTail: '',
  truncated: false,
  stream: 'combined',
  decoder: new TextDecoder('utf-8', { fatal: false }),
  flushed: false,
});

const appendTerminalText = (
  state: MutableTerminalState,
  delta: string,
  incomingTruncated?: boolean
): void => {
  if (delta.length > 0) {
    const bounded = truncateUtf8TailPure(state.outputTail + delta, MAX_ENTITY_TERMINAL_TAIL_BYTES);
    state.outputTail = bounded.text;
    if (bounded.truncated) state.truncated = true;
  }
  if (incomingTruncated === true) {
    state.truncated = true;
  }
};

const flushTerminalDecoder = (state: MutableTerminalState): string => {
  if (state.flushed) return '';
  state.flushed = true;
  const trailing = state.decoder.decode(new Uint8Array(0), { stream: false });
  if (trailing.length > 0) {
    appendTerminalText(state, trailing);
  }
  return trailing;
};

/** Create an empty `AcpEntityStore`. */
export const createAcpEntityStore = (): AcpEntityStore => ({
  [ENTITY_STORE_INTERNAL]: {
    rootSessionId: null,
    cursors: createForkCursorStore(),
    sessions: new Map(),
    parentBySession: new Map(),
    subagentsByChildSession: new Map(),
  },
});

/** Set (or replace) the active root wire session, optionally resetting all session state. */
export const setRootWireSession = (
  store: AcpEntityStore,
  wireSessionId: AgentWireSessionId,
  resetForReplay = false
): void => {
  const internal = store[ENTITY_STORE_INTERNAL];
  internal.rootSessionId = wireSessionId;
  if (resetForReplay) {
    resetSessionEntitiesForReplay(store, wireSessionId);
  }
};

/** Clear all entity, subagent, echo-dedup, and cursor state in the store. */
export const clearAcpEntityStore = (store: AcpEntityStore): void => {
  const internal = store[ENTITY_STORE_INTERNAL];
  internal.rootSessionId = null;
  internal.cursors = createForkCursorStore();
  internal.sessions.clear();
  internal.parentBySession.clear();
  internal.subagentsByChildSession.clear();
};

/**
 * Reset `sessionId` and all of its recursive child sessions for a fresh replay
 * (clearing entities, acknowledged user message echo IDs, subagents, and fork cursors).
 */
export const resetSessionEntitiesForReplay = (
  store: AcpEntityStore,
  sessionId: AgentWireSessionId
): void => {
  const internal = store[ENTITY_STORE_INTERNAL];
  const affected = new Set<AgentWireSessionId>([sessionId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [childId, parentId] of internal.parentBySession) {
      if (affected.has(parentId) && !affected.has(childId)) {
        affected.add(childId);
        grew = true;
      }
    }
  }

  for (const target of affected) {
    internal.sessions.delete(target);
    if (target !== sessionId) {
      internal.parentBySession.delete(target);
      internal.subagentsByChildSession.delete(target);
    }
  }

  internal.cursors = resetSessionCursorsForReplay(internal.cursors, sessionId);
};

/**
 * Bracket a live `session/prompt` (foreground or steer) RPC so echoed `user_message` /
 * `user_message_chunk` notifications that arrive on the stream ahead of the JSON-RPC
 * `{ messageId }` response are suppressed without touching replay frames.
 */
export const beginUserMessageSubmission = (
  store: AcpEntityStore,
  sessionId: AgentWireSessionId
): void => {
  const session = getOrCreateSessionState(store[ENTITY_STORE_INTERNAL], sessionId);
  session.inFlightUserSubmissions += 1;
};

export const endUserMessageSubmission = (
  store: AcpEntityStore,
  sessionId: AgentWireSessionId
): void => {
  const session = store[ENTITY_STORE_INTERNAL].sessions.get(sessionId);
  if (!session) return;
  session.inFlightUserSubmissions = Math.max(0, session.inFlightUserSubmissions - 1);
};

/**
 * Register a `messageId` confirmed by `session/prompt` `{ status: 'inserted', messageId }`
 * so live echoed `user_message` / `user_message_chunk` frames with that ID are suppressed.
 */
export const registerSubmittedUserMessageId = (
  store: AcpEntityStore,
  sessionId: AgentWireSessionId,
  messageId: string
): void => {
  if (!messageId) return;
  const session = getOrCreateSessionState(store[ENTITY_STORE_INTERNAL], sessionId);
  session.acknowledgedUserMessageIds.add(messageId);
};

/** Resolve a wire session ID into its `SessionScope` (`root` or `child` with parent lineage). */
export const resolveEntitySessionScope = (
  store: AcpEntityStore,
  wireSessionId: AgentWireSessionId
): SessionScope => {
  const internal = store[ENTITY_STORE_INTERNAL];
  const parentId = internal.parentBySession.get(wireSessionId);
  if (parentId !== undefined) {
    return {
      kind: 'child',
      rootSessionId: internal.rootSessionId ?? parentId,
      sessionId: wireSessionId,
      parentSessionId: parentId,
    };
  }
  return rootSessionScope(wireSessionId);
};

/** True if `wireSessionId` is the active root session or a known descendant child session. */
export const isKnownEntitySession = (
  store: AcpEntityStore,
  wireSessionId: AgentWireSessionId
): boolean => {
  const internal = store[ENTITY_STORE_INTERNAL];
  return (
    internal.rootSessionId === null ||
    wireSessionId === internal.rootSessionId ||
    internal.parentBySession.has(wireSessionId)
  );
};

/** True if `wireSessionId` is a known child subagent session. */
export const isChildEntitySession = (
  store: AcpEntityStore,
  wireSessionId: AgentWireSessionId
): boolean => store[ENTITY_STORE_INTERNAL].parentBySession.has(wireSessionId);

/** Resolve the authoritative fork cursor for `targetId` within `sessionId`. */
export const resolveEntityForkCursorId = (
  store: AcpEntityStore,
  sessionId: AgentWireSessionId,
  targetId: string
): string | undefined =>
  resolveForkCursorFromStore(store[ENTITY_STORE_INTERNAL].cursors, sessionId, targetId);

/** Read a stored tool call entity (for inspection/tests). */
export const getStoredToolCall = (
  store: AcpEntityStore,
  sessionId: AgentWireSessionId,
  toolCallId: string
): StoredToolCallEntity | undefined =>
  store[ENTITY_STORE_INTERNAL].sessions.get(sessionId)?.toolCalls.get(toolCallId);

/** Read a stored terminal snapshot (for inspection/tests). */
export const getStoredTerminal = (
  store: AcpEntityStore,
  sessionId: AgentWireSessionId,
  terminalId: string
): StoredTerminalSnapshot | undefined => {
  const state = store[ENTITY_STORE_INTERNAL].sessions.get(sessionId)?.terminals.get(terminalId);
  return state ? snapshotTerminal(state) : undefined;
};

/** Read a stored compaction entity (for inspection/tests). */
export const getStoredCompaction = (
  store: AcpEntityStore,
  sessionId: AgentWireSessionId,
  compactionId: string
): StoredCompactionEntity | undefined =>
  store[ENTITY_STORE_INTERNAL].sessions.get(sessionId)?.compactions.get(compactionId);

/** Read a stored subagent entity by its child wire session ID. */
export const getStoredSubagent = (
  store: AcpEntityStore,
  childSessionId: AgentWireSessionId
): StoredSubagentEntity | undefined =>
  store[ENTITY_STORE_INTERNAL].subagentsByChildSession.get(childSessionId);

/**
 * Mark all non-terminal subagents (`pending` or `in_progress`) as disconnected (`unknown`)
 * and return their transitions so callers can update durable history on transport drop.
 */
export const markActiveSubagentsDisconnected = (
  store: AcpEntityStore
): readonly Extract<EntityStoreTransition, { kind: 'subagent' }>[] => {
  const internal = store[ENTITY_STORE_INTERNAL];
  const transitions: Extract<EntityStoreTransition, { kind: 'subagent' }>[] = [];
  for (const [childId, previous] of internal.subagentsByChildSession) {
    if (previous.status !== 'pending' && previous.status !== 'in_progress') continue;
    const updated: StoredSubagentEntity = {
      ...previous,
      status: 'unknown',
      disconnected: true,
    };
    internal.subagentsByChildSession.set(childId, updated);
    transitions.push({
      kind: 'subagent',
      scope: rootSessionScope(previous.rootSessionId),
      isInitial: false,
      entity: updated,
    });
  }
  return transitions;
};

/**
 * Apply one `AgentDomainEvent` to `store`, mutating the internal entity state
 * deterministically and returning the canonical `EntityStoreTransition`.
 */
export const applyDomainEventToEntityStore = (
  store: AcpEntityStore,
  event: AgentDomainEvent
): EntityStoreTransition => {
  const internal = store[ENTITY_STORE_INTERNAL];
  if (internal.rootSessionId === null) {
    internal.rootSessionId = event.scope.rootSessionId;
  }

  internal.cursors = applyForkCursorEvent(internal.cursors, event);

  if (event.scope.kind === 'child') {
    const subagent = internal.subagentsByChildSession.get(event.scope.sessionId);
    if (subagent && isTerminalSubagentStatus(subagent.status)) {
      return { kind: 'none' };
    }
  }

  const session = getOrCreateSessionState(internal, event.scope.sessionId);

  switch (event.kind) {
    case 'cursor_updated':
      return { kind: 'none' };

    case 'activity_changed':
      return { kind: 'activity', scope: event.scope, snapshot: event.snapshot };

    case 'replay_completed':
      return { kind: 'replay_completed', scope: event.scope };

    case 'message_upserted': {
      if (
        event.role === 'user' &&
        (session.inFlightUserSubmissions > 0 ||
          session.acknowledgedUserMessageIds.has(event.messageId))
      ) {
        return { kind: 'none' };
      }
      const previous = session.messages.get(event.messageId);
      const nextMeta = mergeMeta(previous?.meta, event.meta);
      const nextContent =
        event.content === undefined
          ? (previous?.content ?? [])
          : event.content === null
            ? []
            : [...event.content];

      const entity: StoredMessageEntity = {
        messageId: event.messageId,
        role: event.role,
        content: nextContent,
        ...(event.role === 'assistant' && (event.phase ?? previous?.phase) !== undefined
          ? { phase: event.phase ?? previous?.phase }
          : {}),
        ...(event.role === 'session_message' &&
        (event.senderSessionId ?? previous?.senderSessionId) !== undefined
          ? { senderSessionId: event.senderSessionId ?? previous?.senderSessionId }
          : {}),
        ...(event.role === 'session_message' &&
        (event.recipientSessionId ?? previous?.recipientSessionId) !== undefined
          ? { recipientSessionId: event.recipientSessionId ?? previous?.recipientSessionId }
          : {}),
        ...(nextMeta !== undefined ? { meta: nextMeta } : {}),
      };
      session.messages.set(event.messageId, entity);

      if (entity.content.length === 0) return { kind: 'none' };
      const suffix = streamedSnapshotSuffix(previous, entity);
      if (suffix === '') return { kind: 'none' };
      if (suffix !== undefined) {
        return {
          kind: 'message_delta',
          scope: event.scope,
          role: entity.role,
          messageId: entity.messageId,
          block: { type: 'text', text: suffix },
          phase: entity.phase,
          meta: entity.meta,
        };
      }
      return { kind: 'message_snapshot', scope: event.scope, entity };
    }

    case 'message_chunk': {
      if (
        event.role === 'user' &&
        (session.inFlightUserSubmissions > 0 ||
          (event.messageId !== undefined &&
            session.acknowledgedUserMessageIds.has(event.messageId)))
      ) {
        return { kind: 'none' };
      }
      let nextMeta: Record<string, unknown> | undefined;
      if (event.messageId !== undefined) {
        const previous = session.messages.get(event.messageId);
        nextMeta = mergeMeta(previous?.meta, event.meta);
        const entity: StoredMessageEntity = {
          messageId: event.messageId,
          role: event.role,
          content: [...(previous?.content ?? []), event.block],
          ...((event.phase ?? previous?.phase) !== undefined
            ? { phase: event.phase ?? previous?.phase }
            : {}),
          ...(nextMeta !== undefined ? { meta: nextMeta } : {}),
        };
        session.messages.set(event.messageId, entity);
      } else {
        nextMeta = mergeMeta(undefined, event.meta);
      }
      return {
        kind: 'message_delta',
        scope: event.scope,
        role: event.role,
        ...(event.messageId !== undefined ? { messageId: event.messageId } : {}),
        block: event.block,
        ...(event.phase !== undefined ? { phase: event.phase } : {}),
        ...(nextMeta !== undefined ? { meta: nextMeta } : {}),
      };
    }

    case 'tool_call_upserted': {
      const previous = session.toolCalls.get(event.toolCallId);
      const isInitial = previous === undefined;
      const nextContent = applyThreeStatePatch(previous?.content, event.content);
      const nextMeta = mergeMeta(previous?.meta, event.meta);

      const terminalIdSet = new Set<string>(previous?.terminalIds ?? []);
      if (nextContent) {
        for (const block of nextContent) {
          if (block.type === 'terminal') {
            terminalIdSet.add(block.terminalId);
            session.terminalToToolCall.set(block.terminalId, event.toolCallId);
            const existingTerminal = session.terminals.get(block.terminalId);
            if (existingTerminal && !existingTerminal.toolCallId) {
              existingTerminal.toolCallId = event.toolCallId;
            }
          }
        }
      }

      let linkedTerminal: StoredTerminalSnapshot | undefined;
      for (const terminalId of terminalIdSet) {
        const terminalState = session.terminals.get(terminalId);
        if (terminalState) {
          linkedTerminal = snapshotTerminal(terminalState);
          break;
        }
      }

      const nextTitle = applyThreeStatePatch(previous?.title, event.title);
      const nextToolKind = applyThreeStatePatch(previous?.toolKind, event.toolKind);
      const nextLocations = applyThreeStatePatch(previous?.locations, event.locations);
      const nextRawInput = applyThreeStatePatch(previous?.rawInput, event.rawInput);
      const nextRawOutput = applyThreeStatePatch(previous?.rawOutput, event.rawOutput);
      const nextStatus = event.status ?? previous?.status;
      const nextCancellable = event.cancellable ?? previous?.cancellable;

      const entity: StoredToolCallEntity = {
        toolCallId: event.toolCallId,
        ...(nextTitle !== undefined ? { title: nextTitle } : {}),
        ...(nextToolKind !== undefined ? { toolKind: nextToolKind } : {}),
        ...(nextStatus !== undefined ? { status: nextStatus } : {}),
        ...(nextContent !== undefined ? { content: nextContent } : {}),
        ...(nextLocations !== undefined ? { locations: nextLocations } : {}),
        ...(nextRawInput !== undefined ? { rawInput: nextRawInput } : {}),
        ...(nextRawOutput !== undefined ? { rawOutput: nextRawOutput } : {}),
        ...(nextCancellable !== undefined ? { cancellable: nextCancellable } : {}),
        ...(nextMeta !== undefined ? { meta: nextMeta } : {}),
        terminalIds: [...terminalIdSet],
      };
      session.toolCalls.set(event.toolCallId, entity);

      return {
        kind: 'tool_call',
        scope: event.scope,
        isInitial,
        entity,
        ...(linkedTerminal !== undefined ? { linkedTerminal } : {}),
      };
    }

    case 'tool_call_chunk': {
      const previous = session.toolCalls.get(event.toolCallId);
      const isInitial = previous === undefined;
      const priorContent = previous?.content ?? [];
      const nextContent: DomainToolCallContentBlock[] = [
        ...priorContent,
        { type: 'content', content: { type: 'text', text: event.deltaText } },
      ];
      const entity: StoredToolCallEntity = {
        ...(previous ?? { toolCallId: event.toolCallId, terminalIds: [] }),
        content: nextContent,
      };
      session.toolCalls.set(event.toolCallId, entity);
      return { kind: 'tool_call', scope: event.scope, isInitial, entity };
    }

    case 'terminal_upserted': {
      const existing = session.terminals.get(event.terminalId);
      const isInitial = existing === undefined;
      const terminal = existing ?? createTerminalState(event.terminalId);
      if (isInitial) {
        session.terminals.set(event.terminalId, terminal);
      }

      const explicitToolCallId = applyThreeStatePatch(terminal.toolCallId, event.toolCallId);
      const resolvedToolCallId =
        explicitToolCallId ?? session.terminalToToolCall.get(event.terminalId);
      if (resolvedToolCallId !== undefined) {
        terminal.toolCallId = resolvedToolCallId;
        session.terminalToToolCall.set(event.terminalId, resolvedToolCallId);
      }

      terminal.command = applyThreeStatePatch(terminal.command, event.command);
      terminal.args = applyThreeStatePatch(terminal.args, event.args);
      terminal.cwd = applyThreeStatePatch(terminal.cwd, event.cwd);
      terminal.exitStatus = applyThreeStatePatch(terminal.exitStatus, event.exitStatus);
      terminal.meta = mergeMeta(terminal.meta, event.meta);
      if (event.status !== undefined) {
        terminal.status = event.status;
      }
      if (event.cancellable !== undefined) {
        terminal.cancellable = event.cancellable;
      }

      let flushedText = '';
      if (isTerminalTerminalStatus(terminal.status)) {
        flushedText = flushTerminalDecoder(terminal);
      }

      return {
        kind: 'terminal',
        scope: event.scope,
        isInitial,
        terminal: snapshotTerminal(terminal),
        ...(flushedText.length > 0 ? { deltaText: flushedText } : {}),
        ...(terminal.toolCallId !== undefined ? { ownerToolCallId: terminal.toolCallId } : {}),
      };
    }

    case 'terminal_output_chunk': {
      const existing = session.terminals.get(event.terminalId);
      const isInitial = existing === undefined;
      const terminal = existing ?? createTerminalState(event.terminalId);
      if (isInitial) {
        session.terminals.set(event.terminalId, terminal);
      }

      if (!terminal.toolCallId) {
        const linked = session.terminalToToolCall.get(event.terminalId);
        if (linked) terminal.toolCallId = linked;
      }
      if (event.stream !== undefined) {
        terminal.stream = event.stream;
      }

      const bytes = decodeBase64ToBytes(event.payload.dataBase64);
      const decoded =
        bytes.length > 0 ? terminal.decoder.decode(bytes, { stream: !terminal.flushed }) : '';
      appendTerminalText(terminal, decoded, event.truncated);

      return {
        kind: 'terminal',
        scope: event.scope,
        isInitial,
        terminal: snapshotTerminal(terminal),
        ...(decoded.length > 0 ? { deltaText: decoded } : {}),
        ...(terminal.toolCallId !== undefined ? { ownerToolCallId: terminal.toolCallId } : {}),
      };
    }

    case 'compaction_upserted': {
      const previous = session.compactions.get(event.compactionId);
      const isInitial = previous === undefined;
      const nextMeta = mergeMeta(previous?.meta, event.meta);
      const nextTrigger = applyThreeStatePatch(previous?.trigger, event.trigger);
      const nextPreTokens = applyThreeStatePatch(previous?.preTokens, event.preTokens);
      const nextSummary =
        event.summary === undefined
          ? (previous?.summary ?? [])
          : event.summary === null
            ? []
            : [...event.summary];

      const entity: StoredCompactionEntity = {
        compactionId: event.compactionId,
        status: event.status ?? previous?.status ?? 'in_progress',
        ...(nextTrigger !== undefined ? { trigger: nextTrigger } : {}),
        ...(nextPreTokens !== undefined ? { preTokens: nextPreTokens } : {}),
        summary: nextSummary,
        ...(nextMeta !== undefined ? { meta: nextMeta } : {}),
      };
      session.compactions.set(event.compactionId, entity);
      return { kind: 'compaction', scope: event.scope, isInitial, entity };
    }

    case 'compaction_summary_chunk': {
      const previous = session.compactions.get(event.compactionId);
      const isInitial = previous === undefined;
      const entity: StoredCompactionEntity = {
        ...(previous ?? {
          compactionId: event.compactionId,
          status: 'in_progress' as const,
          summary: [],
        }),
        summary: [...(previous?.summary ?? []), event.block],
      };
      session.compactions.set(event.compactionId, entity);
      return { kind: 'compaction', scope: event.scope, isInitial, entity };
    }

    case 'subagent_upserted': {
      const previous = internal.subagentsByChildSession.get(event.childSessionId);
      const isInitial = previous === undefined;
      const incomingStatus: StoredSubagentStatus | undefined = event.status;

      if (
        previous &&
        isTerminalSubagentStatus(previous.status) &&
        incomingStatus !== undefined &&
        incomingStatus !== previous.status
      ) {
        return { kind: 'none' };
      }

      internal.parentBySession.set(event.childSessionId, event.scope.sessionId);

      const nextName = applyThreeStatePatch(previous?.name, event.name);
      const nextRole = applyThreeStatePatch(previous?.role, event.role);
      const nextDescription = applyThreeStatePatch(previous?.description, event.description);
      const nextToolCallId = applyThreeStatePatch(previous?.toolCallId, event.toolCallId);
      const nextCwd = applyThreeStatePatch(previous?.cwd, event.cwd);
      const nextModelId = applyThreeStatePatch(previous?.modelId, event.modelId);
      const nextSummary = applyThreeStatePatch(previous?.summary, event.summary);
      const nextError = applyThreeStatePatch(previous?.error, event.error);
      const nextMeta = mergeMeta(previous?.meta, event.meta);
      const nextStatus: StoredSubagentStatus = incomingStatus ?? previous?.status ?? 'pending';
      const nextCancellable = event.cancellable ?? previous?.cancellable;

      const entity: StoredSubagentEntity = {
        subagentId: event.subagentId,
        childSessionId: event.childSessionId,
        parentSessionId: event.scope.sessionId,
        rootSessionId: event.scope.rootSessionId,
        ...(nextName !== undefined ? { name: nextName } : {}),
        ...(nextRole !== undefined ? { role: nextRole } : {}),
        ...(nextDescription !== undefined ? { description: nextDescription } : {}),
        status: nextStatus,
        ...(nextToolCallId !== undefined ? { toolCallId: nextToolCallId } : {}),
        ...(nextCwd !== undefined ? { cwd: nextCwd } : {}),
        ...(nextModelId !== undefined ? { modelId: nextModelId } : {}),
        ...(nextCancellable !== undefined ? { cancellable: nextCancellable } : {}),
        ...(nextSummary !== undefined ? { summary: nextSummary } : {}),
        ...(nextError !== undefined ? { error: nextError } : {}),
        ...(nextMeta !== undefined ? { meta: nextMeta } : {}),
      };
      internal.subagentsByChildSession.set(event.childSessionId, entity);
      return { kind: 'subagent', scope: event.scope, isInitial, entity };
    }

    case 'plan_upserted':
      return {
        kind: 'plan',
        scope: event.scope,
        plan: event.plan,
        ...(event.meta ? { meta: event.meta } : {}),
      };

    case 'plan_removed':
      return { kind: 'plan_removed', scope: event.scope, planId: event.planId };

    case 'commands_updated':
      return { kind: 'commands', scope: event.scope, commands: event.commands };

    case 'config_options_updated':
      return { kind: 'config_options', scope: event.scope, configOptions: event.configOptions };

    case 'session_info_updated':
      return {
        kind: 'session_info',
        scope: event.scope,
        ...(event.title !== undefined ? { title: event.title } : {}),
        ...(event.titleSource !== undefined ? { titleSource: event.titleSource } : {}),
        ...(event.updatedAt !== undefined ? { updatedAt: event.updatedAt } : {}),
        ...(event.archived !== undefined ? { archived: event.archived } : {}),
        ...(event.meta !== undefined ? { meta: event.meta } : {}),
      };

    case 'usage_updated':
      return { kind: 'usage', scope: event.scope, usage: event.usage };
  }
};
