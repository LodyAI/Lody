import type { AgentMessageAuthor } from './message-author';
import { z } from 'zod';

import type { MachineId, SessionId, WorkspaceId } from './ids';
import type { SessionTurnInputConfig } from './ai';
import { LodyFailureReasonSchema } from './session-failure';

export const LODY_OPERATION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
export const LODY_OPERATION_ID_MAX_LENGTH = 64;
export const LODY_OPERATION_DEFAULT_DEADLINE_SECONDS = 86_400;
export const LODY_OPERATION_MIN_DEADLINE_SECONDS = 60;
export const LODY_OPERATION_MAX_DEADLINE_SECONDS = 604_800;
export const LODY_OPERATION_COMMAND_MAX_BYTES = 256 * 1024;
export const LODY_OPERATION_COMPLETION_MAX_BYTES = 128 * 1024;
export const LODY_OPERATION_OUTPUT_MAX_ATTACHMENTS = 16;
export const LODY_MAX_CHAIN_DEPTH = 16;
/** Dispatches from a Turn at or beyond this depth report the remaining chain budget. */
export const LODY_CHAIN_DEPTH_SOFT_LIMIT = 8;

/** Remaining causal chain budget reported to the dispatching Agent past the soft limit. */
export type LodyChainBudget = {
  /** Depth of the delegated target Turn this Operation starts. */
  hop: number;
  max: number;
  /** Further hops the chain may take after `hop`. */
  remaining: number;
  warning: string;
};

export const describeLodyChainBudget = (
  initiatorChainDepth: number
): LodyChainBudget | undefined => {
  if (initiatorChainDepth < LODY_CHAIN_DEPTH_SOFT_LIMIT) return undefined;
  const hop = initiatorChainDepth + 1;
  const remaining = Math.max(0, LODY_MAX_CHAIN_DEPTH - hop);
  return {
    hop,
    max: LODY_MAX_CHAIN_DEPTH,
    remaining,
    warning: `This delegation chain is at hop ${hop} of ${LODY_MAX_CHAIN_DEPTH}; ${remaining} hops remain. Each delegated Turn uses one hop, and a Turn at hop ${LODY_MAX_CHAIN_DEPTH} cannot create Sessions or send chats.`,
  };
};

export const LodyOperationIdSchema = z
  .string()
  .min(1)
  .max(LODY_OPERATION_ID_MAX_LENGTH)
  .regex(LODY_OPERATION_ID_PATTERN);

export const LodyErrorSchema = z
  .object({
    code: z.string().trim().min(1),
    message: z.string(),
    retryable: z.boolean(),
    /** Normalized cause when a failed target recorded one. */
    reason: LodyFailureReasonSchema.optional(),
    /** Redacted provider text for the failed turn, bounded by the producer. */
    detail: z.string().optional(),
    /** Reset instant for quota failures, as an ISO timestamp. */
    resetAt: z.string().optional(),
    /** The failed assistant Turn when one was recorded before the failure. */
    assistantTurnId: z.string().optional(),
  })
  .strict();

export type LodyError = z.infer<typeof LodyErrorSchema>;

const OperationTargetSchema = z.object({ sessionId: z.string(), userTurnId: z.string() }).strict();
export const LodyOperationOutputAttachmentSchema = z
  .object({
    kind: z.enum(['image', 'file']),
    ref: z.string().trim().min(1).max(256),
    fileName: z.string().max(255).optional(),
    mimeType: z.string().max(255),
    sizeBytes: z.number().int().nonnegative().optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
  })
  .strict();

export type LodyOperationOutputAttachment = z.infer<typeof LodyOperationOutputAttachmentSchema>;

const CharacterOffsetSchema = z.number().int().nonnegative();
const OperationOutputPreviewSchema = z
  .object({
    truncated: z.literal(true).optional(),
    totalChars: CharacterOffsetSchema.optional(),
    omitted: z
      .object({ from: CharacterOffsetSchema, to: CharacterOffsetSchema })
      .strict()
      .optional(),
    continue: z
      .object({ sessionId: z.string(), turnId: z.string(), offset: CharacterOffsetSchema })
      .strict()
      .optional(),
    text: z.string(),
    attachments: z
      .array(LodyOperationOutputAttachmentSchema)
      .max(LODY_OPERATION_OUTPUT_MAX_ATTACHMENTS)
      .optional(),
    omittedBytes: z.number().int().nonnegative().optional(),
  })
  .strict();

export const LodyOperationItemSchema = z.union([
  z.discriminatedUnion('status', [
    z
      .object({
        status: z.literal('active'),
        label: z.string().optional(),
        target: OperationTargetSchema,
        inputDurable: z.boolean(),
      })
      .strict(),
    z
      .object({
        status: z.literal('failed'),
        label: z.string().optional(),
        target: OperationTargetSchema.optional(),
        error: LodyErrorSchema,
      })
      .strict(),
    z
      .object({
        status: z.literal('cancelled'),
        cancellationReason: z.literal('user_stop').optional(),
        label: z.string().optional(),
        target: OperationTargetSchema.optional(),
      })
      .strict(),
  ]),
  z
    .object({
      status: z.literal('succeeded'),
      label: z.string().optional(),
      target: OperationTargetSchema,
      assistantTurnId: z.string(),
      output: OperationOutputPreviewSchema.optional(),
    })
    .strict(),
  z
    .object({
      status: z.literal('succeeded'),
      label: z.string().optional(),
      target: OperationTargetSchema,
      standalone: z.literal(true),
    })
    .strict(),
]);

const OperationResultSchema = z.object({ items: z.array(LodyOperationItemSchema) }).strict();
const CompletionTruncationSchema = z
  .object({ truncated: z.literal(true), omittedBytes: z.number().int().nonnegative() })
  .strict();
export const LodyOperationCompletionSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('result'),
      value: OperationResultSchema,
      truncation: CompletionTruncationSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('error'),
      error: LodyErrorSchema,
      truncation: CompletionTruncationSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('cancelled'),
      partial: OperationResultSchema.optional(),
      truncation: CompletionTruncationSchema.optional(),
    })
    .strict(),
]);

export type LodyOperationKind =
  | 'session_create'
  | 'session_create_many'
  | 'session_chat'
  | 'session_chat_many';

export type OperationProgressKind = LodyOperationKind;

export type OperationProgressStatus = 'created' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export type OperationProgressItem = {
  target: LodyOperationItemTarget;
  label?: string;
  status: OperationProgressStatus;
};

export type OperationProgressContent = {
  type: 'operation_progress';
  operationId: string;
  operationKind: OperationProgressKind;
  originThreadId?: string;
  items: OperationProgressItem[];
};

/**
 * Durable batch Operations intentionally bypass the cooperative session quotas;
 * single-target Commands stay subject to them (specs/session-orchestration.md).
 */
export function shouldBypassSessionQuota(kind: LodyOperationKind): boolean {
  return kind === 'session_create_many' || kind === 'session_chat_many';
}

export type LodyOperationItemTarget = {
  sessionId: SessionId;
  userTurnId: string;
};

/**
 * Keys are written in this order so a reader that keeps only the start of the JSON still
 * sees the omitted range and the `lody_session_history` read that returns it. Offsets
 * count Unicode code points. Previews stored before this shape carry only `truncated`
 * and `omittedBytes`.
 */
export type LodyOperationOutputPreview = {
  truncated?: true;
  totalChars?: number;
  omitted?: { from: number; to: number };
  continue?: { sessionId: string; turnId: string; offset: number };
  text: string;
  attachments?: LodyOperationOutputAttachment[];
  omittedBytes?: number;
};

export type LodyOperationItemResult =
  | {
      status: 'active';
      label?: string;
      target: LodyOperationItemTarget;
      inputDurable: boolean;
    }
  | {
      status: 'succeeded';
      label?: string;
      target: LodyOperationItemTarget;
      standalone?: undefined;
      assistantTurnId: string;
      output?: LodyOperationOutputPreview;
    }
  | {
      status: 'succeeded';
      label?: string;
      target: LodyOperationItemTarget;
      /** True when a standalone create finished upon durable dispatch without waiting for turn completion. */
      standalone: true;
      assistantTurnId?: undefined;
      output?: undefined;
    }
  | {
      status: 'failed';
      label?: string;
      target?: LodyOperationItemTarget;
      error: LodyError;
    }
  | {
      status: 'cancelled';
      cancellationReason?: 'user_stop';
      label?: string;
      target?: LodyOperationItemTarget;
    };

export type LodyOperationResult = {
  items: LodyOperationItemResult[];
};

export type LodyCompletionTruncation = {
  truncated: true;
  omittedBytes: number;
};

export type LodyOperationCompletion =
  | { type: 'result'; value: LodyOperationResult; truncation?: LodyCompletionTruncation }
  | { type: 'error'; error: LodyError; truncation?: LodyCompletionTruncation }
  | {
      type: 'cancelled';
      partial?: LodyOperationResult;
      truncation?: LodyCompletionTruncation;
    };

export type LodyOperationSnapshot =
  | {
      id: string;
      kind: LodyOperationKind;
      state: 'active';
      createdAt: string;
      deadlineAt: string;
      progress?: { totalItems: number; terminalItems: number };
      items: LodyOperationItemResult[];
      chainBudget?: LodyChainBudget;
    }
  | {
      id: string;
      kind: LodyOperationKind;
      state: 'finished';
      createdAt: string;
      deadlineAt: string;
      finishedAt: string;
      completion: LodyOperationCompletion;
      chainBudget?: LodyChainBudget;
    };

export type FrozenOperationContinuationConfig = {
  agentConfigId?: string;
  inputConfig: SessionTurnInputConfig;
  /** Frozen causal Turn for delegated Operations; recovery must not re-resolve it. */
  sourceTurnId?: string;
  /** Coordinator thread root anchor (`turn:...` or `bubble:...`) active when dispatched. */
  originThreadId?: string;
  /** Human requests whose result this requester is still assembling. Not authorization. */
  notificationOriginTurnIds?: string[];
  /**
   * Effective per-target create config captured at acceptance. Null entries
   * correspond to batch items rejected before a target was accepted.
   */
  targetDispatchConfigs?: Array<{
    mcpServerIds?: string[];
    /** Internal derived-default provenance; never accepted from public MCP input. */
    builtinDefaultModeId?: string;
    /** Legacy inherited-mode provenance, retained for stored config compatibility. */
    inheritedBuiltinDefaultModeId?: string;
    /** Effective inherited selections; never promoted to explicit input during replay. */
    inheritedDispatchConfig?: {
      modeId?: string;
      modelId?: string;
      configOptionValues?: Record<string, string | boolean>;
    };
    modeId?: string;
    modelId?: string;
    configOptionValues?: Record<string, string | boolean>;
    inheritSessionDefaults?: false;
  } | null>;
};

export type StoredLodyOperation = {
  /** Frozen attachment references, stored atomically in the input side table. */
  targetInputAttachments?: Array<
    Array<Extract<import('./ai').SessionInputBlock, { type: 'image' | 'file' }>>
  >;

  /** Immutable source presentation; stored separately for old reader compatibility. */
  author?: AgentMessageAuthor;
  targetRoleSnapshots?: Array<import('./message-author').AgentRoleSnapshot | null>;
  workspaceId: WorkspaceId;
  ownerMachineId: MachineId;
  requesterSessionId: SessionId;
  requesterUserId: string;
  operationId: string;
  kind: LodyOperationKind;
  fingerprint: string;
  canonicalCommand: unknown;
  frozenContinuationConfig: FrozenOperationContinuationConfig;
  initiatorChainDepth: number;
  createdAt: string;
  deadlineAt: string;
  state: 'active' | 'finished';
  items: LodyOperationItemResult[];
  completion?: LodyOperationCompletion;
  finishedAt?: string;
};

export type OperationCompletionContent = {
  type: 'operation_completion';
  deliveryId: string;
  operationId: string;
  operationKind: LodyOperationKind;
  /** Stable system history entry id for the matching operation_progress card, when one exists. */
  progressMessageId?: string;
  /** Coordinator thread root anchor under which this Operation was dispatched, when applicable. */
  originThreadId?: string;
  completion: LodyOperationCompletion;
};

export const makeLodyError = (code: string, message: string, retryable: boolean): LodyError => ({
  code,
  message,
  retryable,
});

export const isTerminalLodyOperationItem = (item: LodyOperationItemResult): boolean =>
  item.status !== 'active';
