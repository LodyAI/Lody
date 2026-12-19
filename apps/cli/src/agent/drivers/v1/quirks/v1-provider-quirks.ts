/**
 * V1-exclusive provider compatibility quirks (`drivers/v1/quirks/v1-provider-quirks.ts`).
 *
 * Isolates legacy V1 workarounds (Devin `cognition.ai/subagent_context` filtering,
 * Grok `clientIdentifier` + Always Approve `allow_once` policy + default terminal off,
 * Codex V1 `codex-retry` synthetic rows + `set_mode`, Kimi/Pi `resume` over `load`,
 * Antigravity `update.name` tool projection + `update_steps` -> `plan` translation + verification error banner recognition, and V1 legacy AskUserQuestion dual-write
 * metadata) strictly inside `drivers/v1/` so `runtime/` and `drivers/v2/` remain
 * 100% provider-neutral.
 */

import type * as acp from '@agentclientprotocol/sdk/unstable';
import {
  getDevinSubagentContextId,
  hasOtherDevinSubagentMeta,
  isAskUserQuestionPermissionRequest,
  parseDevinSubagentTaskMeta,
  parseSessionNotification,
  type AcpSessionNotification,
  type AgentConfigCliType,
  type AskUserQuestionElicitation,
} from '@lody/shared';
import { z } from 'zod';
import { isPlainRecord } from '../../shared/wire-codecs';

/** Minimal provider identity descriptor supplied by Agent Config / Session config. */
export interface ProviderIdentityRef {
  readonly cliType: AgentConfigCliType;
  readonly agentType: string;
}

const CodexRetryErrorSchema = z.object({
  error: z.object({
    message: z.string(),
    turnId: z.string().min(1),
    willRetry: z.literal(true),
  }),
});

/**
 * Default client `terminal` capability advertisement.
 * Builtin Grok defaults to `false` so its adapter executes commands via its native local runner.
 */
export const resolveDefaultTerminalCapabilityEnabled = (
  agentConfig?: ProviderIdentityRef,
  explicitOverride?: boolean
): boolean => {
  if (explicitOverride !== undefined) return explicitOverride;
  return !(agentConfig?.cliType === 'builtin' && agentConfig.agentType === 'grok');
};

/**
 * Whether a V1 builtin runtime advertises `loadSession` only for history import and must
 * prefer `session/resume` during live session restoration so prior turns are not replayed.
 */
export const prefersV1ResumeOverLoad = (agentConfig?: ProviderIdentityRef): boolean =>
  agentConfig?.cliType === 'builtin' &&
  (agentConfig.agentType === 'kimi' || agentConfig.agentType === 'pi');

/**
 * Whether V1 permission/sandbox mode switches must invoke legacy `session/set_mode`
 * directly instead of routing through generic `session/set_config_option`.
 */
export const usesLegacyV1ProtocolSetMode = (agentConfig?: ProviderIdentityRef): boolean =>
  agentConfig?.agentType === 'codex';

/**
 * Grok's official TUI policy for `permission_mode === 'always-approve'`:
 * automatically selects `allow_once` (never a lasting grant) for non-question tool permissions,
 * and cancels already-queued pending requests that lack `allow_once`.
 */
export function getBuiltinToolPermissionOutcome(args: {
  agentConfig?: ProviderIdentityRef;
  configOptions: readonly acp.SessionConfigOption[];
  request: acp.RequestPermissionRequest;
  pending: boolean;
}): acp.RequestPermissionResponse['outcome'] | undefined {
  if (
    args.agentConfig?.cliType !== 'builtin' ||
    args.agentConfig.agentType !== 'grok' ||
    isAskUserQuestionPermissionRequest(args.request)
  ) {
    return undefined;
  }
  const permission = args.configOptions.find((option) => option.id === 'permission_mode');
  if (permission?.type !== 'select' || permission.currentValue !== 'always-approve') {
    return undefined;
  }
  const allowOnce = args.request.options.find((option) => option.kind === 'allow_once');
  if (allowOnce) return { outcome: 'selected', optionId: allowOnce.optionId };
  return args.pending ? { outcome: 'cancelled' } : undefined;
}

/** Grok V1 `_meta.clientIdentifier` handshake/session tag. */
export const getV1GrokClientIdentifier = (
  sessionId: string,
  agentConfig?: ProviderIdentityRef
): string | undefined =>
  agentConfig?.cliType === 'builtin' && agentConfig.agentType === 'grok'
    ? `lody:${sessionId}`
    : undefined;

/** Devin V1 private `cognition.ai/subagentSupport` capability opt-in. */
export const getV1DevinClientCapabilitiesMeta = (
  agentConfig?: ProviderIdentityRef
): Record<string, unknown> | undefined =>
  agentConfig?.agentType === 'devin' ? { 'cognition.ai/subagentSupport': true } : undefined;

/**
 * Filter Devin V1 `cognition.ai/subagent_context` notifications:
 * registers task IDs from valid tool lifecycle rows and drops non-tool subagent
 * internal updates once their owning task row is known.
 */
export const shouldDropV1DevinSubagentInternalUpdate = (
  update: {
    readonly sessionUpdate: string;
    readonly toolCallId?: unknown;
    readonly _meta?: Record<string, unknown> | null;
  },
  trackedDevinTaskIds: Set<string>
): boolean => {
  const isToolUpdate =
    update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update';
  const devinLifecycle = parseDevinSubagentTaskMeta(update._meta ?? undefined);
  if (
    devinLifecycle !== null &&
    isToolUpdate &&
    typeof update.toolCallId === 'string' &&
    update.toolCallId.length > 0
  ) {
    trackedDevinTaskIds.add(devinLifecycle.taskId);
  }
  const ownerId = getDevinSubagentContextId(update._meta ?? undefined);
  const isInternal =
    ownerId !== null &&
    trackedDevinTaskIds.has(ownerId) &&
    !hasOtherDevinSubagentMeta(update._meta ?? undefined);
  return isInternal && !isToolUpdate;
};

const ANTIGRAVITY_VERIFICATION_BANNER =
  /^\s*⚠\uFE0F?\s*(?:Verification Required|Verify your account to continue(?:\s+using Antigravity)?\.?)\s*$/i;

/**
 * agy reports terminal upstream failures as a normal assistant chunk shaped
 * like `\n⚠ <title>\n` and returns `end_turn`. Recognize only the account
 * verification banner so AgentClient can fail the turn as auth-required
 * instead of saving provider error copy as assistant text. Returns the
 * user-facing auth error message; the verification URL is deliberately not
 * carried into durable history or logs.
 */
export const readV1AntigravityVerificationError = (
  notification: AcpSessionNotification,
  isAntigravity: boolean
): string | null => {
  if (!isAntigravity) return null;
  const update = notification.update;
  if (update.sessionUpdate !== 'agent_message_chunk') return null;
  const content = update.content;
  if (!content || content.type !== 'text' || typeof content.text !== 'string') return null;
  return ANTIGRAVITY_VERIFICATION_BANNER.test(content.text)
    ? 'Verify your account to continue using Antigravity.'
    : null;
};

/** Project Antigravity V1 non-standard `update.name` onto `_meta.lody.toolName`. */
export const normalizeV1AntigravityToolNotification = (
  notification: AcpSessionNotification,
  isAntigravity: boolean
): AcpSessionNotification => {
  const update = notification.update;
  if (
    !isAntigravity ||
    (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update')
  ) {
    return notification;
  }
  const native = z.object({ name: z.string().trim().min(1).max(160) }).safeParse(update);
  if (!native.success) return notification;
  const lody = isPlainRecord(update._meta?.lody) ? update._meta.lody : undefined;
  if (typeof lody?.toolName === 'string' && lody.toolName.length > 0) return notification;
  return {
    ...notification,
    update: {
      ...update,
      _meta: { ...update._meta, lody: { ...lody, toolName: native.data.name } },
    },
  };
};

const AntigravityUpdateStepSchema = z.object({
  title: z.string().trim().min(1),
  status: z.enum(['pending', 'in_progress', 'done', 'skipped', 'failed']),
});
type AntigravityUpdateStep = z.infer<typeof AntigravityUpdateStepSchema>;

const ANTIGRAVITY_UPDATE_STEPS_TOOL_NAME = 'update_steps';
const ANTIGRAVITY_UPDATE_STEPS_TOOL_TITLE = 'Run update_steps';
const MAX_TRACKED_ANTIGRAVITY_PLAN_TOOL_CALLS = 256;

export type V1AntigravityPlanResult =
  | { readonly kind: 'pass' }
  | { readonly kind: 'drop' }
  | { readonly kind: 'replace'; readonly notification: AcpSessionNotification };

function extractAntigravityStepsValue(update: Record<string, unknown>): {
  found: boolean;
  value: unknown;
} {
  const rawInput = update.rawInput;
  if (isPlainRecord(rawInput) && Object.prototype.hasOwnProperty.call(rawInput, 'steps')) {
    return { found: true, value: rawInput.steps };
  }
  const args = update.args;
  if (isPlainRecord(args) && Object.prototype.hasOwnProperty.call(args, 'steps')) {
    return { found: true, value: args.steps };
  }
  return { found: false, value: undefined };
}

function parseAntigravityUpdateSteps(
  update: Record<string, unknown>
): AntigravityUpdateStep[] | null {
  const extracted = extractAntigravityStepsValue(update);
  if (!extracted.found) return null;
  let rawSteps: unknown = extracted.value;
  if (typeof rawSteps === 'string') {
    try {
      rawSteps = JSON.parse(rawSteps);
    } catch {
      return null;
    }
  }
  const parsed = z.array(AntigravityUpdateStepSchema).safeParse(rawSteps);
  return parsed.success ? parsed.data : null;
}

function mapAntigravityStepsToPlanEntries(
  steps: readonly AntigravityUpdateStep[]
): acp.PlanEntry[] {
  return steps.map((step) => {
    switch (step.status) {
      case 'pending':
        return { content: step.title, priority: 'medium', status: 'pending' };
      case 'in_progress':
        return { content: step.title, priority: 'medium', status: 'in_progress' };
      case 'done':
        return { content: step.title, priority: 'medium', status: 'completed' };
      case 'skipped':
        return {
          content: step.title.startsWith('[skipped] ') ? step.title : `[skipped] ${step.title}`,
          priority: 'low',
          status: 'completed',
        };
      case 'failed':
        return {
          content: step.title.startsWith('[failed] ') ? step.title : `[failed] ${step.title}`,
          priority: 'high',
          status: 'pending',
        };
    }
  });
}

function isCandidateAntigravityUpdateStepsCall(update: Record<string, unknown>): boolean {
  const lodyMeta =
    isPlainRecord(update._meta) && isPlainRecord(update._meta.lody) ? update._meta.lody : undefined;
  const toolName =
    typeof update.name === 'string'
      ? update.name
      : typeof lodyMeta?.toolName === 'string'
        ? lodyMeta.toolName
        : undefined;
  if (toolName === ANTIGRAVITY_UPDATE_STEPS_TOOL_NAME) return true;
  return (
    toolName === undefined &&
    update.title === ANTIGRAVITY_UPDATE_STEPS_TOOL_TITLE &&
    extractAntigravityStepsValue(update).found
  );
}

/** Stateful V1 translator mapping Antigravity `update_steps` tool calls into ACP `plan` updates. */
export class V1AntigravityPlanTracker {
  private readonly trackedFingerprints = new Map<string, string>();

  clear(): void {
    this.trackedFingerprints.clear();
  }

  private recordTracked(toolCallId: string, fingerprint: string): void {
    if (this.trackedFingerprints.has(toolCallId)) {
      this.trackedFingerprints.delete(toolCallId);
    } else if (this.trackedFingerprints.size >= MAX_TRACKED_ANTIGRAVITY_PLAN_TOOL_CALLS) {
      const oldestKey = this.trackedFingerprints.keys().next().value;
      if (oldestKey !== undefined) {
        this.trackedFingerprints.delete(oldestKey);
      }
    }
    this.trackedFingerprints.set(toolCallId, fingerprint);
  }

  translate(notification: AcpSessionNotification, isAntigravity: boolean): V1AntigravityPlanResult {
    if (!isAntigravity) return { kind: 'pass' };

    const update = notification.update;
    if (update.sessionUpdate === 'tool_call') {
      const updateRecord = update as Record<string, unknown>;
      const toolCallId =
        typeof update.toolCallId === 'string' && update.toolCallId.length > 0
          ? update.toolCallId
          : undefined;

      if (!isCandidateAntigravityUpdateStepsCall(updateRecord)) {
        if (toolCallId !== undefined) this.trackedFingerprints.delete(toolCallId);
        return { kind: 'pass' };
      }

      const steps = parseAntigravityUpdateSteps(updateRecord);
      if (steps === null) {
        if (toolCallId !== undefined) this.trackedFingerprints.delete(toolCallId);
        return { kind: 'pass' };
      }

      const entries = mapAntigravityStepsToPlanEntries(steps);
      const fingerprint = JSON.stringify(entries);
      const previousFingerprint =
        toolCallId !== undefined ? this.trackedFingerprints.get(toolCallId) : undefined;
      const isTerminal = update.status === 'completed' || update.status === 'failed';

      if (isTerminal) {
        if (toolCallId !== undefined) this.trackedFingerprints.delete(toolCallId);
      } else if (toolCallId !== undefined) {
        this.recordTracked(toolCallId, fingerprint);
      }

      if (previousFingerprint !== undefined && previousFingerprint === fingerprint) {
        return { kind: 'drop' };
      }
      return {
        kind: 'replace',
        notification: parseSessionNotification({
          sessionId: notification.sessionId,
          update: { sessionUpdate: 'plan', entries },
        }),
      };
    }

    if (update.sessionUpdate === 'tool_call_update') {
      const toolCallId = update.toolCallId;
      if (typeof toolCallId !== 'string' || !this.trackedFingerprints.has(toolCallId)) {
        return { kind: 'pass' };
      }

      const previousFingerprint = this.trackedFingerprints.get(toolCallId);
      const steps = parseAntigravityUpdateSteps(update as Record<string, unknown>);
      const isTerminal = update.status === 'completed' || update.status === 'failed';

      let replacement: AcpSessionNotification | undefined;
      if (steps !== null) {
        const entries = mapAntigravityStepsToPlanEntries(steps);
        const fingerprint = JSON.stringify(entries);
        if (fingerprint !== previousFingerprint) {
          this.recordTracked(toolCallId, fingerprint);
          replacement = parseSessionNotification({
            sessionId: notification.sessionId,
            update: { sessionUpdate: 'plan', entries },
          });
        }
      }

      if (isTerminal) {
        this.trackedFingerprints.delete(toolCallId);
      }

      return replacement ? { kind: 'replace', notification: replacement } : { kind: 'drop' };
    }

    return { kind: 'pass' };
  }
}

/** Dual-write V1 legacy Claude/Codex AskUserQuestion metadata for older renderers. */
export const buildV1LegacyQuestionCompatMeta = (
  agentConfig: ProviderIdentityRef | undefined,
  elicitation: AskUserQuestionElicitation,
  autoResolveAtMs?: number
): Record<string, unknown> => {
  if (agentConfig?.agentType === 'codex') {
    return {
      codex: {
        requestUserInput: {
          version: 1,
          allowCustomAnswer: elicitation.meta.allowCustomAnswer,
          questions: elicitation.meta.questions,
          ...(autoResolveAtMs !== undefined ? { autoResolveAt: autoResolveAtMs } : {}),
        },
      },
    };
  }
  if (agentConfig?.agentType === 'claude') {
    return {
      claudeCode: {
        requestType: 'askUserQuestion',
        askUserQuestion: {
          version: 1,
          allowCustomAnswer: elicitation.meta.allowCustomAnswer,
          questions: elicitation.meta.questions,
        },
      },
    };
  }
  return {};
};

/** Stateful tracker synthesizing V1 Codex retry tool-call status rows. */
export class V1CodexRetryTracker {
  private active: { readonly sessionId: string; readonly toolCallId: string } | null = null;

  constructor(
    private readonly isCodexAgent: () => boolean,
    private readonly emitSyntheticNotification: (notification: AcpSessionNotification) => void
  ) {}

  handleSessionInfoRetry(notification: AcpSessionNotification): boolean {
    if (!this.isCodexAgent() || notification.update.sessionUpdate !== 'session_info_update') {
      return false;
    }
    const parsed = CodexRetryErrorSchema.safeParse(notification.update._meta?.codex);
    if (!parsed.success) return false;

    const toolCallId = `codex-retry:${parsed.data.error.turnId}`;
    if (this.active?.toolCallId === toolCallId) {
      return true;
    }
    this.completeActive();
    this.active = { sessionId: notification.sessionId, toolCallId };
    this.emitSyntheticNotification(
      parseSessionNotification({
        sessionId: notification.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId,
          title: 'Codex retrying',
          kind: 'other',
          status: 'in_progress',
          _meta: { lody: { activity: { version: 1, kind: 'retry' } } },
        },
      })
    );
    return true;
  }

  checkRecovery(notification: AcpSessionNotification): void {
    if (!this.active) return;
    switch (notification.update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
      case 'tool_call':
      case 'tool_call_update':
        this.completeActive();
        break;
      default:
        break;
    }
  }

  completeActive(): void {
    const active = this.active;
    if (!active) return;
    this.active = null;
    this.emitSyntheticNotification(
      parseSessionNotification({
        sessionId: active.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: active.toolCallId,
          status: 'completed',
          _meta: { lody: { activity: { version: 1, kind: 'retry' } } },
        },
      })
    );
  }
}
