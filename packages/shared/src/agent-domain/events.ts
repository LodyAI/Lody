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
  CanonicalDiff,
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
  Patch,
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

/** Idempotent snapshot of foreground execution state and active background tasks. */
export interface SessionActivitySnapshot {
  readonly state: SessionActivityState;
  readonly stopReason?: DomainStopReason;
  readonly error?: DomainRpcErrorInfo;
  readonly usage?: DomainUsageBreakdown;
  readonly background: readonly BackgroundEntityRef[];
  readonly isReplay?: boolean;
}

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
  if (
    left.state !== right.state ||
    left.stopReason !== right.stopReason ||
    Boolean(left.isReplay) !== Boolean(right.isReplay)
  ) {
    return false;
  }
  if ((left.error === undefined) !== (right.error === undefined)) return false;
  if (
    left.error &&
    right.error &&
    (left.error.code !== right.error.code || left.error.message !== right.error.message)
  ) {
    return false;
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
      left.usage.contextUsedTokens !== right.usage.contextUsedTokens ||
      left.usage.contextWindowSizeTokens !== right.usage.contextWindowSizeTokens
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

/**
 * Protocol-neutral event stream emitted by `V2ProtocolDriver` directly and by
 * `V1LegacyProtocolDriver` via uplift mapping.
 */
export type AgentDomainEvent =
  | {
      readonly kind: 'activity_changed';
      readonly scope: SessionScope;
      readonly snapshot: SessionActivitySnapshot;
    }
  | {
      readonly kind: 'message_upserted';
      readonly scope: SessionScope;
      readonly role: DomainMessageRole;
      readonly messageId: string;
      readonly content: Patch<readonly DomainContentBlock[]>;
      readonly phase?: DomainMessagePhase;
      readonly senderSessionId?: AgentWireSessionId;
      readonly recipientSessionId?: AgentWireSessionId;
      readonly isReplay?: boolean;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'message_chunk';
      readonly scope: SessionScope;
      readonly role: 'user' | 'assistant' | 'thought';
      readonly messageId?: string;
      readonly block: DomainContentBlock;
      readonly phase?: DomainMessagePhase;
      readonly isReplay?: boolean;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'tool_call_upserted';
      readonly scope: SessionScope;
      readonly toolCallId: string;
      readonly isInitial: boolean;
      readonly title: Patch<string>;
      readonly toolKind: Patch<DomainToolKind>;
      readonly status: Patch<DomainToolCallStatus>;
      readonly content: Patch<readonly DomainToolCallContentBlock[]>;
      readonly locations: Patch<readonly DomainToolCallLocation[]>;
      readonly rawInput: Patch<unknown>;
      readonly rawOutput: Patch<unknown>;
      readonly cancellable: Patch<boolean>;
      readonly isReplay?: boolean;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'tool_call_chunk';
      readonly scope: SessionScope;
      readonly toolCallId: string;
      readonly deltaText: string;
      readonly isReplay?: boolean;
    }
  | {
      readonly kind: 'terminal_upserted';
      readonly scope: SessionScope;
      readonly terminalId: string;
      readonly toolCallId: Patch<string>;
      readonly command: Patch<string>;
      readonly args: Patch<readonly string[]>;
      readonly cwd: Patch<string>;
      readonly status: Patch<'running' | 'completed' | 'failed' | 'cancelled'>;
      readonly exitStatus: Patch<DomainTerminalExitStatus>;
      readonly cancellable: Patch<boolean>;
      readonly isReplay?: boolean;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'terminal_output_chunk';
      readonly scope: SessionScope;
      readonly terminalId: string;
      readonly dataBase64?: string;
      readonly textDelta?: string;
      readonly snapshotText?: string;
      readonly stream?: 'stdout' | 'stderr' | 'combined';
      readonly truncated?: boolean;
      readonly isReplay?: boolean;
    }
  | {
      readonly kind: 'compaction_upserted';
      readonly scope: SessionScope;
      readonly compactionId: string;
      readonly status: Patch<'in_progress' | 'completed' | 'failed' | 'cancelled'>;
      readonly trigger: Patch<'auto' | 'manual'>;
      readonly preTokens: Patch<number>;
      readonly summary: Patch<readonly DomainContentBlock[]>;
      readonly isReplay?: boolean;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'compaction_summary_chunk';
      readonly scope: SessionScope;
      readonly compactionId: string;
      readonly block: DomainContentBlock;
      readonly isReplay?: boolean;
    }
  | {
      readonly kind: 'plan_upserted';
      readonly scope: SessionScope;
      readonly plan: DomainPlanDocument;
      readonly isReplay?: boolean;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'plan_removed';
      readonly scope: SessionScope;
      readonly planId: string;
      readonly isReplay?: boolean;
    }
  | {
      readonly kind: 'subagent_upserted';
      readonly scope: SessionScope;
      readonly subagentId: string;
      readonly childSessionId: AgentWireSessionId;
      readonly name: Patch<string>;
      readonly role: Patch<string>;
      readonly description: Patch<string>;
      readonly status: Patch<'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled'>;
      readonly toolCallId: Patch<string>;
      readonly cwd: Patch<string>;
      readonly modelId: Patch<string>;
      readonly cancellable: Patch<boolean>;
      readonly summary: Patch<string>;
      readonly error: Patch<string>;
      readonly isReplay?: boolean;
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
      readonly title: Patch<string>;
      readonly titleSource?: 'auto' | 'user' | 'fallback';
      readonly updatedAt: Patch<string>;
      readonly archived: Patch<boolean>;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'usage_updated';
      readonly scope: SessionScope;
      readonly usage: DomainUsageBreakdown;
    }
  | {
      readonly kind: 'notice';
      readonly scope: SessionScope;
      readonly level: 'info' | 'warning' | 'error';
      readonly message: string;
      readonly code?: string;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'replay_completed';
      readonly scope: SessionScope;
    };

/** Helper type extracting a single `AgentDomainEvent` variant by `kind`. */
export type AgentDomainEventOf<K extends AgentDomainEvent['kind']> = Extract<
  AgentDomainEvent,
  { readonly kind: K }
>;

/** Summary of normalized diff block emitted for Code Collab turn-diff indexing. */
export interface ProjectedDiffEvidence {
  readonly sessionId: AgentWireSessionId;
  readonly toolCallId: string;
  readonly diff: CanonicalDiff;
}
