/**
 * Protocol-neutral session activity state, submission outcomes, and domain events.
 *
 * Models ACP v2's decoupled execution paradigm directly:
 * 1. `SubmissionOutcome` confirms whether an input was inserted into the agent's
 *    conversation history (covering both idle prompts and mid-turn steering).
 * 2. `SessionActivitySnapshot` tracks foreground state (`running`, `idle`,
 *    `requires_action`, `unknown`) and active background entities independently.
 * 3. `AgentDomainEvent` streams entity-keyed upserts and chunks across the entire
 *    parent/child session tree.
 */

import type {
  AgentWireSessionId,
  DomainAvailableCommand,
  DomainConfigOption,
  DomainContentBlock,
  DomainPlanDocument,
  DomainTerminalExitStatus,
  DomainToolCallContentBlock,
  DomainToolCallLocation,
  DomainToolCallStatus,
  DomainToolKind,
  DomainUsageBreakdown,
  RootSessionScope,
  SessionScope,
} from './types';

/** Reason why foreground turn execution transitioned to `idle`. */
export type DomainStopReason =
  | 'end_turn'
  | 'max_tokens'
  | 'max_turn_requests'
  | 'refusal'
  | 'cancelled'
  | 'error'
  | (string & {});

/** Structured error carried by `state_update(idle, stopReason: 'error')` or failed RPCs. */
export interface DomainRpcErrorInfo {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
  readonly isAuthRequired?: boolean;
}

/** Active background work reference advertised in `state_update.background`. */
export interface BackgroundEntityRef {
  readonly kind: 'terminal' | 'tool_call' | 'subagent';
  readonly id: string;
  readonly title?: string;
}

/** Foreground execution state of an agent session. */
export type SessionActivityState = 'idle' | 'running' | 'requires_action' | 'unknown';

/**
 * Idempotent snapshot of foreground execution state and active background tasks.
 * `stopReason` is only representable when `state === 'idle'`, and `error` is only
 * representable when `state === 'idle'` with `stopReason === 'error'`.
 */
export type SessionActivitySnapshot =
  | {
      readonly state: 'idle';
      readonly stopReason: 'error';
      readonly error?: DomainRpcErrorInfo;
      readonly usage?: DomainUsageBreakdown;
      readonly background: readonly BackgroundEntityRef[];
    }
  | {
      readonly state: 'idle';
      readonly stopReason?: Exclude<DomainStopReason, 'error'>;
      readonly error?: undefined;
      readonly usage?: DomainUsageBreakdown;
      readonly background: readonly BackgroundEntityRef[];
    }
  | {
      readonly state: 'running' | 'requires_action' | 'unknown';
      readonly usage?: DomainUsageBreakdown;
      readonly background: readonly BackgroundEntityRef[];
    };

/** Settled idle activity snapshot returned when an active foreground turn completes. */
export type IdleSessionActivitySnapshot = Extract<
  SessionActivitySnapshot,
  { readonly state: 'idle' }
>;

/**
 * Advisory session activity snapshot carried by out-of-band extension notifications
 * (such as `_lody/session/activity_update`). Expresses coarse foreground activity and
 * background task presence only — never protocol turn settlement (`stopReason`, `error`, `usage`).
 */
export type AdvisorySessionActivitySnapshot =
  | {
      readonly state: 'idle';
      readonly stopReason?: never;
      readonly error?: never;
      readonly usage?: never;
      readonly background: readonly BackgroundEntityRef[];
    }
  | {
      readonly state: 'running' | 'requires_action' | 'unknown';
      readonly stopReason?: never;
      readonly error?: never;
      readonly usage?: never;
      readonly background: readonly BackgroundEntityRef[];
    };

/** Initial `unknown` activity snapshot prior to receiving the first `state_update`. */
export const INITIAL_SESSION_ACTIVITY_SNAPSHOT: SessionActivitySnapshot = Object.freeze({
  state: 'unknown',
  background: Object.freeze([]),
});

/** Structural equality check for `SessionActivitySnapshot` idempotent deduplication. */
export const areActivitySnapshotsEqual = (
  left: SessionActivitySnapshot,
  right: SessionActivitySnapshot
): boolean => {
  if (left.state !== right.state) return false;
  if (left.state === 'idle' && right.state === 'idle') {
    if (left.stopReason !== right.stopReason) return false;
    if ((left.error === undefined) !== (right.error === undefined)) return false;
    if (
      left.error &&
      right.error &&
      (left.error.code !== right.error.code ||
        left.error.message !== right.error.message ||
        Boolean(left.error.isAuthRequired) !== Boolean(right.error.isAuthRequired) ||
        left.error.data !== right.error.data)
    ) {
      return false;
    }
  }
  if (left.background.length !== right.background.length) return false;
  for (let i = 0; i < left.background.length; i += 1) {
    const a = left.background[i];
    const b = right.background[i];
    if (!a || !b || a.kind !== b.kind || a.id !== b.id || a.title !== b.title) {
      return false;
    }
  }
  if ((left.usage === undefined) !== (right.usage === undefined)) return false;
  if (left.usage && right.usage) {
    if (
      left.usage.totalTokens !== right.usage.totalTokens ||
      left.usage.inputTokens !== right.usage.inputTokens ||
      left.usage.outputTokens !== right.usage.outputTokens ||
      left.usage.cachedReadTokens !== right.usage.cachedReadTokens ||
      left.usage.cachedWriteTokens !== right.usage.cachedWriteTokens ||
      left.usage.thoughtTokens !== right.usage.thoughtTokens ||
      left.usage.contextUsedTokens !== right.usage.contextUsedTokens ||
      left.usage.contextWindowSizeTokens !== right.usage.contextWindowSizeTokens ||
      (left.usage.cost ?? null)?.amount !== (right.usage.cost ?? null)?.amount ||
      (left.usage.cost ?? null)?.currency !== (right.usage.cost ?? null)?.currency
    ) {
      return false;
    }
  }
  return true;
};

/**
 * Authoritative receipt of submitting a prompt or mid-turn steer to the agent:
 * - `inserted`: accepted into the agent's context (`messageId` echoes on `user_message`).
 * - `rejected_before_insert`: guaranteed non-insertion (e.g. `-32800` cancelled while
 *   held, `-32602` invalid params, `-32000` auth required); safe to requeue in Inbox.
 * - `transport_ambiguous`: connection lost before an insertion verdict arrived;
 *   retry must reuse the same `idempotencyKey` or surface `delivery_unknown`.
 */
export type SubmissionOutcome =
  | {
      readonly status: 'inserted';
      readonly messageId?: string;
    }
  | {
      readonly status: 'rejected_before_insert';
      readonly code: number;
      readonly reason: string;
      readonly isCancelled?: boolean;
      readonly isAuthRequired?: boolean;
    }
  | {
      readonly status: 'transport_ambiguous';
      readonly message: string;
      readonly cause?: unknown;
    };

/** Role of a message entity in the conversation transcript. */
export type DomainMessageRole = 'user' | 'assistant' | 'thought' | 'session_message';

/** Optional commentary/final-answer phase marker on assistant messages. */
export type DomainMessagePhase = 'commentary' | 'final_answer';

/** Wire encoding for `terminal_output_chunk` frames (base64 byte stream). */
export interface TerminalOutputChunkPayload {
  readonly encoding: 'base64';
  readonly dataBase64: string;
}

/**
 * Discriminated session activity transition:
 * - `authority: 'protocol'`: authoritative ACP v2 `state_update` (root or child); root `idle`
 *   snapshots settle an active foreground turn.
 * - `authority: 'advisory'`: out-of-band extension notification (such as
 *   `_lody/session/activity_update`); root-only, carries no turn-settlement metadata, and
 *   updates session activity state without settling foreground turns.
 */
export type DomainActivityChangedEvent =
  | {
      readonly kind: 'activity_changed';
      readonly authority: 'protocol';
      readonly scope: SessionScope;
      readonly snapshot: SessionActivitySnapshot;
    }
  | {
      readonly kind: 'activity_changed';
      readonly authority: 'advisory';
      readonly scope: RootSessionScope;
      readonly snapshot: AdvisorySessionActivitySnapshot;
    };

/** Discriminated message upsert variants enforcing role-specific fields. */
export type DomainMessageUpsertedEvent =
  | {
      readonly kind: 'message_upserted';
      readonly scope: SessionScope;
      readonly role: 'assistant';
      readonly messageId: string;
      readonly content?: readonly DomainContentBlock[] | null;
      readonly phase?: DomainMessagePhase;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'message_upserted';
      readonly scope: SessionScope;
      readonly role: 'session_message';
      readonly messageId: string;
      readonly content?: readonly DomainContentBlock[] | null;
      readonly senderSessionId?: AgentWireSessionId;
      readonly recipientSessionId?: AgentWireSessionId;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'message_upserted';
      readonly scope: SessionScope;
      readonly role: 'user' | 'thought';
      readonly messageId: string;
      readonly content?: readonly DomainContentBlock[] | null;
      readonly meta?: Record<string, unknown> | null;
    };

/**
 * Protocol-neutral event stream emitted by `V2ProtocolDriver` directly and by
 * `V1LegacyProtocolDriver` via uplift mapping.
 *
 * Patch semantics on upsert events:
 * - Omitted (`undefined`): retain the stored field value.
 * - Explicit `null` (on `T | null` fields): clear the stored field value.
 * - Concrete `T`: overwrite the stored field value.
 */
export type AgentDomainEvent =
  | DomainActivityChangedEvent
  | DomainMessageUpsertedEvent
  | {
      readonly kind: 'message_chunk';
      readonly scope: SessionScope;
      readonly role: DomainMessageRole;
      readonly messageId?: string;
      readonly block: DomainContentBlock;
      readonly phase?: DomainMessagePhase;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'tool_call_upserted';
      readonly scope: SessionScope;
      readonly toolCallId: string;
      readonly isInitial: boolean;
      readonly title?: string | null;
      readonly toolKind?: DomainToolKind | null;
      readonly status?: DomainToolCallStatus;
      readonly content?: readonly DomainToolCallContentBlock[] | null;
      readonly locations?: readonly DomainToolCallLocation[] | null;
      readonly rawInput?: unknown | null;
      readonly rawOutput?: unknown | null;
      readonly cancellable?: boolean;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'tool_call_chunk';
      readonly scope: SessionScope;
      readonly toolCallId: string;
      readonly deltaText: string;
    }
  | {
      readonly kind: 'terminal_upserted';
      readonly scope: SessionScope;
      readonly terminalId: string;
      readonly toolCallId?: string | null;
      readonly command?: string | null;
      readonly args?: readonly string[] | null;
      readonly cwd?: string | null;
      readonly status?: 'running' | 'completed' | 'failed' | 'cancelled';
      readonly exitStatus?: DomainTerminalExitStatus | null;
      readonly cancellable?: boolean;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'terminal_output_chunk';
      readonly scope: SessionScope;
      readonly terminalId: string;
      readonly payload: TerminalOutputChunkPayload;
      readonly stream?: 'stdout' | 'stderr' | 'combined';
      readonly truncated?: boolean;
    }
  | {
      readonly kind: 'compaction_upserted';
      readonly scope: SessionScope;
      readonly compactionId: string;
      readonly status?: 'in_progress' | 'completed' | 'failed' | 'cancelled';
      readonly trigger?: 'auto' | 'manual' | null;
      readonly preTokens?: number | null;
      readonly summary?: readonly DomainContentBlock[] | null;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'compaction_summary_chunk';
      readonly scope: SessionScope;
      readonly compactionId: string;
      readonly block: DomainContentBlock;
    }
  | {
      readonly kind: 'plan_upserted';
      readonly scope: SessionScope;
      readonly plan: DomainPlanDocument;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'plan_removed';
      readonly scope: SessionScope;
      readonly planId: string;
    }
  | {
      readonly kind: 'subagent_upserted';
      readonly scope: SessionScope;
      readonly subagentId: string;
      readonly childSessionId: AgentWireSessionId;
      readonly name?: string | null;
      readonly role?: string | null;
      readonly description?: string | null;
      readonly status?: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled';
      readonly toolCallId?: string | null;
      readonly cwd?: string | null;
      readonly modelId?: string | null;
      readonly cancellable?: boolean;
      readonly summary?: string | null;
      readonly error?: string | null;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'cursor_updated';
      readonly scope: SessionScope;
      readonly cursorId: string;
      readonly targetType: 'message' | 'tool_call' | 'turn';
      readonly targetId: string;
      readonly canFork: boolean;
    }
  | {
      readonly kind: 'commands_updated';
      readonly scope: SessionScope;
      readonly commands: readonly DomainAvailableCommand[];
    }
  | {
      readonly kind: 'config_options_updated';
      readonly scope: SessionScope;
      readonly configOptions: readonly DomainConfigOption[];
    }
  | {
      readonly kind: 'session_info_updated';
      readonly scope: SessionScope;
      readonly title?: string | null;
      readonly titleSource?: 'auto' | 'user' | 'fallback';
      readonly updatedAt?: string | null;
      readonly archived?: boolean;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'usage_updated';
      readonly scope: SessionScope;
      readonly usage: DomainUsageBreakdown;
    }
  | {
      readonly kind: 'replay_completed';
      readonly scope: SessionScope;
    };
