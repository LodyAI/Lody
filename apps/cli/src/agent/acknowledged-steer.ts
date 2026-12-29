import type { PromptRequest, SessionConfigOption } from './drivers/protocol-driver';
import { parseLodySteeringCapability } from './drivers/extensions/lody-extensions';
import {
  isAcpFastModeConfigId,
  normalizeAcpSpeedTierValue,
  type AcpConfigOptionValue,
  type SessionTurnInputConfig,
} from '@lody/shared';
import { LODY_EXTENSION_METHODS } from 'acp-extension-core';
import { z } from 'zod';

const BaseCapabilitySchema = z.object({
  version: z.literal(1),
  appliedNotification: z.string().min(1),
});

const CodexCapabilitySchema = BaseCapabilitySchema.extend({
  method: z.literal('_session/steering'),
  upstreamTurn: z.literal('same'),
  configPolicy: z.literal('active'),
});

const AppliedParamsSchema = z.object({
  sessionId: z.string().min(1),
  steerId: z.string().min(1),
});

export type AcknowledgedSteerCapability = (
  | {
      readonly transport: 'request';
      readonly requestMethod: string;
    }
  | {
      readonly transport: 'prompt';
      readonly promptMetaNamespace?: 'lody' | 'claudeCode';
    }
) & {
  readonly appliedNotificationMethod: string;
  readonly upstreamTurn: 'handoff' | 'same';
  readonly configPolicy: 'apply' | 'active';
};

const normalizeMethod = (method: string): string => method.replace(/^_/, '');

export function parseAcknowledgedSteerCapability(
  meta: Record<string, unknown> | null | undefined
): AcknowledgedSteerCapability | null {
  const canonical = parseLodySteeringCapability(meta);
  if (canonical) {
    const appliedNotificationMethod = normalizeMethod(LODY_EXTENSION_METHODS.sessionSteerApplied);
    return canonical.transport === 'request'
      ? {
          transport: 'request',
          requestMethod: LODY_EXTENSION_METHODS.sessionSteer,
          appliedNotificationMethod,
          upstreamTurn: canonical.upstreamTurn,
          configPolicy: canonical.configPolicy,
        }
      : {
          transport: 'prompt',
          promptMetaNamespace: 'lody',
          appliedNotificationMethod,
          upstreamTurn: canonical.upstreamTurn,
          configPolicy: canonical.configPolicy,
        };
  }

  // One-release compatibility for runtimes predating Core v0.1.
  const codex = meta?.codex;
  const codexSteer =
    typeof codex === 'object' && codex !== null
      ? CodexCapabilitySchema.safeParse((codex as Record<string, unknown>).steer)
      : null;
  if (codexSteer?.success) {
    return {
      transport: 'request',
      requestMethod: codexSteer.data.method,
      appliedNotificationMethod: normalizeMethod(codexSteer.data.appliedNotification),
      upstreamTurn: 'same',
      configPolicy: 'active',
    };
  }

  const claudeCode = meta?.claudeCode;
  const claudeSteer =
    typeof claudeCode === 'object' && claudeCode !== null
      ? BaseCapabilitySchema.safeParse((claudeCode as Record<string, unknown>).steer)
      : null;
  if (claudeSteer?.success) {
    return {
      transport: 'prompt',
      promptMetaNamespace: 'claudeCode',
      appliedNotificationMethod: normalizeMethod(claudeSteer.data.appliedNotification),
      upstreamTurn: 'handoff',
      configPolicy: 'apply',
    };
  }
  return null;
}

export function buildSteerRequestMeta(
  capability: AcknowledgedSteerCapability,
  steerId: string
): PromptRequest['_meta'] | undefined {
  if (capability.transport !== 'prompt') return undefined;
  if (capability.promptMetaNamespace === 'lody') {
    return { lody: { steer: { id: steerId } } };
  }
  if (capability.promptMetaNamespace === 'claudeCode') {
    return { claudeCode: { steer: { id: steerId } } };
  }
  return undefined;
}

export function parseSteerAppliedParams(
  params: unknown
): { sessionId: string; steerId: string } | null {
  const parsed = AppliedParamsSchema.safeParse(params);
  return parsed.success ? parsed.data : null;
}

function areEquivalentFastModeValues(
  configId: string,
  requested: AcpConfigOptionValue,
  other: AcpConfigOptionValue | undefined
): boolean {
  if (!isAcpFastModeConfigId(configId) || other === undefined) return false;
  const requestedTier = normalizeAcpSpeedTierValue(requested);
  const otherTier = normalizeAcpSpeedTierValue(other);
  return requestedTier !== undefined && requestedTier === otherTier;
}

export function findActiveSteerConfigMismatch(
  input: SessionTurnInputConfig,
  configOptions: readonly SessionConfigOption[],
  currentModelId: string | undefined,
  activeTurnInputConfig?: SessionTurnInputConfig
): string | null {
  const byId = new Map(configOptions.map((option) => [option.id, option]));
  const byCategory = new Map(
    configOptions.flatMap((option) => (option.category ? [[option.category, option] as const] : []))
  );
  const mismatches: string[] = [];
  const compare = (
    label: string,
    requested: AcpConfigOptionValue | undefined,
    current: AcpConfigOptionValue | undefined,
    activeRequested?: AcpConfigOptionValue,
    configId?: string
  ) => {
    if (
      requested !== undefined &&
      requested !== current &&
      requested !== activeRequested &&
      !(
        configId &&
        (areEquivalentFastModeValues(configId, requested, current) ||
          areEquivalentFastModeValues(configId, requested, activeRequested))
      )
    ) {
      mismatches.push(`${label} requested ${String(requested)}, active ${String(current)}`);
    }
  };

  compare(
    'model',
    input.modelId,
    byCategory.get('model')?.currentValue ?? currentModelId,
    activeTurnInputConfig?.modelId
  );
  compare(
    'mode',
    input.modeId,
    byCategory.get('mode')?.currentValue,
    activeTurnInputConfig?.modeId
  );
  for (const [configId, requested] of Object.entries(input.configOptionValues ?? {})) {
    compare(
      `config ${configId}`,
      requested,
      byId.get(configId)?.currentValue,
      activeTurnInputConfig?.configOptionValues?.[configId],
      configId
    );
  }
  return mismatches.length > 0 ? mismatches.join('; ') : null;
}
