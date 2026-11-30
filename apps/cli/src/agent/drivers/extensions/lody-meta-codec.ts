/**
 * Dual-stack Lody extension `_meta` codec (`drivers/extensions/lody-meta-codec.ts`).
 *
 * Supports both V2 key-level-patch-safe reverse-DNS top-level keys (`ai.lody/<feature>`)
 * and legacy V1 nested `_meta.lody.<property>` payloads so V2 upserts never clobber
 * sibling extension keys while V1 adapters remain 100% compatible.
 */

import {
  sanitizeGoalObjective,
  trustsUntaggedAcpSessionTitle,
  type AgentConfigCliType,
  type SessionGoalContent,
} from '@lody/shared';
import { readLodyExtensionMeta, type AgentProtocolVersion } from '@lody/shared/agent-domain';
import type { LodySessionConfig, LodyWorktreeProject } from 'acp-extension-core';
import { z } from 'zod';

const LodyGoalSnapshotSchema = z.object({
  objective: z.string(),
  status: z.enum(['active', 'paused', 'blocked', 'limited', 'complete']),
  tokenBudget: z.number().nullable().optional(),
  tokensUsed: z.number().optional(),
  timeUsedSeconds: z.number().optional(),
  createdAtEpochSeconds: z.number().nonnegative().optional(),
  updatedAtEpochSeconds: z.number().nonnegative().optional(),
});

const LodyNoticeInnerSchema = z.object({
  level: z.enum(['info', 'warning', 'error']),
  message: z.string(),
  source: z.string().optional(),
});

const LodySessionTitleSchema = z.object({
  titleSource: z.enum(['explicit', 'generated', 'fallback', 'unset']),
});

/** Build `_meta` extension payload for `session/new`, `session/load`, `session/resume`, or `session/fork`. */
export const encodeSessionSetupExtensionMeta = (args: {
  readonly protocolVersion: AgentProtocolVersion;
  readonly clientIdentifier?: string;
  readonly worktreeProject?: LodyWorktreeProject;
  readonly forkAtTurnId?: string;
  readonly modelId?: string;
  readonly configOptionValues?: Readonly<Record<string, string | boolean>>;
  readonly includeSessionConfigInMeta: boolean;
}): {
  readonly additionalDirectories?: readonly string[];
  readonly _meta?: Record<string, unknown>;
} => {
  const sessionConfig: LodySessionConfig | undefined =
    args.includeSessionConfigInMeta &&
    (args.modelId || (args.configOptionValues && Object.keys(args.configOptionValues).length > 0))
      ? {
          version: 1,
          ...(args.modelId ? { modelId: args.modelId } : {}),
          configOptionValues: { ...(args.configOptionValues ?? {}) },
        }
      : undefined;

  if (args.protocolVersion === 2) {
    const v2Meta: Record<string, unknown> = {};
    if (args.worktreeProject) {
      v2Meta['ai.lody/worktree_project'] = args.worktreeProject;
    }
    if (args.forkAtTurnId !== undefined) {
      v2Meta['ai.lody/fork_at_turn'] = { version: 1, turnId: args.forkAtTurnId };
    }
    if (sessionConfig) {
      v2Meta['ai.lody/session_config'] = sessionConfig;
    }
    const legacyMirror: Record<string, unknown> = {
      ...(args.worktreeProject ? { worktreeProject: args.worktreeProject } : {}),
      ...(args.forkAtTurnId !== undefined
        ? { forkAtTurn: { version: 1, turnId: args.forkAtTurnId } }
        : {}),
      ...(sessionConfig ? { sessionConfig } : {}),
    };
    if (Object.keys(legacyMirror).length > 0) {
      v2Meta.lody = legacyMirror;
    }
    return Object.keys(v2Meta).length > 0 ? { _meta: v2Meta } : {};
  }

  const lody: Record<string, unknown> = {
    ...(args.worktreeProject ? { worktreeProject: args.worktreeProject } : {}),
    ...(args.forkAtTurnId !== undefined
      ? { forkAtTurn: { version: 1 as const, turnId: args.forkAtTurnId } }
      : {}),
    ...(sessionConfig ? { sessionConfig } : {}),
  };

  if (args.clientIdentifier === undefined && Object.keys(lody).length === 0) {
    return {};
  }

  return {
    _meta: {
      ...(args.clientIdentifier !== undefined ? { clientIdentifier: args.clientIdentifier } : {}),
      ...(Object.keys(lody).length > 0 ? { lody } : {}),
    },
  };
};

/** Decode a Goal snapshot or explicit clear (`null`) from `session_info_update._meta`. */
export const decodeGoalFromSessionInfoMeta = (
  threadId: string,
  meta: Record<string, unknown> | null | undefined
):
  | { readonly kind: 'absent' }
  | { readonly kind: 'invalid'; readonly message: string }
  | { readonly kind: 'cleared'; readonly threadId: string }
  | { readonly kind: 'updated'; readonly goal: SessionGoalContent } => {
  if (!meta) return { kind: 'absent' };
  const raw = readLodyExtensionMeta(meta, 'goal', 'goal');
  if (raw === undefined) {
    const legacy = meta.lody;
    const explicitlyNullLegacy =
      typeof legacy === 'object' &&
      legacy !== null &&
      !Array.isArray(legacy) &&
      Object.hasOwn(legacy, 'goal') &&
      (legacy as Record<string, unknown>).goal === null;
    if (explicitlyNullLegacy) {
      return { kind: 'cleared', threadId };
    }
    return { kind: 'absent' };
  }
  if (raw === null) {
    return { kind: 'cleared', threadId };
  }
  const parsed = LodyGoalSnapshotSchema.safeParse(raw);
  if (!parsed.success) {
    return { kind: 'invalid', message: parsed.error.message };
  }
  const goal = parsed.data;
  return {
    kind: 'updated',
    goal: {
      type: 'goal',
      threadId,
      objective: sanitizeGoalObjective(goal.objective),
      status: goal.status === 'limited' ? 'blocked' : goal.status,
      tokenBudget: goal.tokenBudget ?? null,
      ...(goal.tokensUsed !== undefined ? { tokensUsed: goal.tokensUsed } : {}),
      ...(goal.timeUsedSeconds !== undefined ? { timeUsedSeconds: goal.timeUsedSeconds } : {}),
      ...(goal.createdAtEpochSeconds !== undefined
        ? { createdAt: goal.createdAtEpochSeconds * 1_000 }
        : {}),
      ...(goal.updatedAtEpochSeconds !== undefined
        ? { updatedAt: goal.updatedAtEpochSeconds * 1_000 }
        : {}),
    },
  };
};

/** Decode a Lody structured notice from `session_info_update._meta`. */
export const decodeNoticeFromSessionInfoMeta = (
  meta: Record<string, unknown> | null | undefined
): {
  readonly level: 'info' | 'warning' | 'error';
  readonly message: string;
  readonly source?: string;
} | null => {
  const raw = readLodyExtensionMeta(meta, 'notice', 'notice');
  if (raw === undefined) return null;
  const parsed = LodyNoticeInnerSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
};

/** Resolve authoritative session title update according to `titleSource` and provider ownership rules. */
export const resolveAuthoritativeSessionTitle = (args: {
  readonly rawTitle: string | null | undefined;
  readonly meta: Record<string, unknown> | null | undefined;
  readonly ownsSessionTitleCapability: boolean;
  readonly cliType?: AgentConfigCliType;
  readonly agentType?: string;
}): string | null => {
  const rawV2Source = args.meta?.['ai.lody/title_source'];
  const legacyLody = args.meta?.lody;
  const hasLegacyTitleSource =
    typeof legacyLody === 'object' && legacyLody !== null && 'titleSource' in legacyLody;

  let parsedSource: 'explicit' | 'generated' | 'fallback' | 'unset' | undefined;
  let hasTitleSourceTag = false;

  if (rawV2Source !== undefined) {
    hasTitleSourceTag = true;
    const v2Check = z.enum(['explicit', 'generated', 'fallback', 'unset']).safeParse(rawV2Source);
    if (v2Check.success) parsedSource = v2Check.data;
  } else if (hasLegacyTitleSource) {
    hasTitleSourceTag = true;
    const legacyCheck = LodySessionTitleSchema.safeParse(legacyLody);
    if (legacyCheck.success) parsedSource = legacyCheck.data.titleSource;
  }

  const trustsUntagged = trustsUntaggedAcpSessionTitle(args.cliType, args.agentType);
  const isAuthoritative = hasTitleSourceTag
    ? parsedSource === 'explicit' ||
      (args.ownsSessionTitleCapability && parsedSource === 'generated')
    : !args.ownsSessionTitleCapability && trustsUntagged;

  if (!isAuthoritative) return null;
  const trimmed = typeof args.rawTitle === 'string' ? args.rawTitle.trim() : '';
  return trimmed.length > 0 ? trimmed : null;
};
