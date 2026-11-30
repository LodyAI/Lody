/**
 * V1-exclusive provider compatibility quirks (`drivers/v1/quirks/v1-provider-quirks.ts`).
 *
 * Isolates legacy V1 workarounds (Devin `cognition.ai/subagent_context` filtering,
 * Grok `clientIdentifier`, Codex V1 `codex-retry` synthetic rows, Antigravity `update.name`
 * tool projection, and V1 legacy AskUserQuestion dual-write metadata) strictly inside
 * `drivers/v1/` so `runtime/` and `drivers/v2/` remain 100% provider-neutral.
 */

import {
  getDevinSubagentContextId,
  hasOtherDevinSubagentMeta,
  parseDevinSubagentTaskMeta,
  parseSessionNotification,
  type AcpSessionNotification,
  type AskUserQuestionElicitation,
} from '@lody/shared';
import { z } from 'zod';
import type { ProviderIdentityRef } from '../../../profiles/provider-profiles';

const CodexRetryErrorSchema = z.object({
  error: z.object({
    message: z.string(),
    turnId: z.string().min(1),
    willRetry: z.literal(true),
  }),
});

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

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
