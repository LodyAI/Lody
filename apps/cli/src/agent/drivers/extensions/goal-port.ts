/**
 * Lody Goal control extension port (`drivers/extensions/goal-port.ts`).
 *
 * Implements status-only out-of-band actions (`pause`, `clear`) over `_lody/session/goal`
 * and prompt-carried work-starting actions (`set`, `resume`) per `specs/session-goal-control.md`.
 */

import type { SessionGoalAction } from '@lody/shared';
import type { AgentWireSessionId, GoalControlPort } from '@lody/shared/agent-domain';
import { LODY_EXTENSION_METHODS, type LodyGoalCapability } from 'acp-extension-core';
import { z } from 'zod';
import {
  buildGoalPromptMeta,
  buildGoalSlashCommandText,
  resolveGoalActionTransport,
  type GoalPromptControl,
} from '../../goal-control';
import type { WireConnectionHandle } from '../protocol-driver';

const GoalControlResponseSchema = z.object({
  goal: z
    .object({
      objective: z.string(),
      status: z.enum(['active', 'paused', 'blocked', 'limited', 'complete']),
      tokenBudget: z.number().nullable().optional(),
      tokensUsed: z.number().optional(),
      timeUsedSeconds: z.number().optional(),
      createdAtEpochSeconds: z.number().nonnegative().optional(),
      updatedAtEpochSeconds: z.number().nonnegative().optional(),
    })
    .nullable()
    .optional(),
});

/** Create a `GoalControlPort` bound to an active `WireConnectionHandle`. */
export const makeLodyGoalControlPort = (
  connection: WireConnectionHandle,
  capability: LodyGoalCapability
): GoalControlPort => ({
  supportedActions: capability.actions,
  async sendStatusAction(
    sessionId: AgentWireSessionId,
    action: Extract<SessionGoalAction, 'pause' | 'clear'>
  ): Promise<Record<string, unknown>> {
    if (resolveGoalActionTransport(capability, action) !== 'request') {
      throw new Error(
        `[ACP_GOAL_UNSUPPORTED] Agent did not advertise out-of-band goal control for ${action}`
      );
    }
    const response = await connection.rawRequest<unknown, { sessionId: string; action: string }>(
      LODY_EXTENSION_METHODS.sessionGoal,
      { sessionId, action }
    );
    const parsed = GoalControlResponseSchema.safeParse(response);
    if (!parsed.success) {
      throw new Error(
        `[ACP_GOAL_INVALID_RESPONSE] Agent returned an invalid goal control response: ${parsed.error.message}`
      );
    }
    return parsed.data as Record<string, unknown>;
  },
});

/** Shape prompt blocks or `_meta` for a prompt-carried goal action (`set` / `resume`). */
export const encodeGoalPromptControl = <Block extends { readonly type: string }>(
  blocks: readonly Block[],
  makeTextBlock: (text: string) => Block,
  capability: LodyGoalCapability | undefined,
  control: GoalPromptControl
): { readonly blocks: readonly Block[]; readonly meta?: Record<string, unknown> } => {
  const transport = resolveGoalActionTransport(capability, control.action, 'prompt');
  if (transport === 'promptMeta') {
    const baseMeta = buildGoalPromptMeta(control);
    return {
      blocks,
      meta: {
        ...baseMeta,
        'ai.lody/goal_control': (baseMeta as { lody?: { goalControl?: unknown } })?.lody
          ?.goalControl,
      },
    };
  }
  if (transport === 'slashCommand') {
    return { blocks: [makeTextBlock(buildGoalSlashCommandText(control))] };
  }
  throw new Error(
    `[ACP_GOAL_UNSUPPORTED] Agent cannot run goal action ${control.action} inside a prompt`
  );
};
