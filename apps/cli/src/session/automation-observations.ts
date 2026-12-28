import { createHash } from 'node:crypto';
import type { RateLimitsSnapshot } from 'acp-extension-core';
import type {
  AcpCommandSummary,
  SessionId,
  SessionMeta,
  SessionTurnInputConfig,
  SessionContextWindowUsage,
  SessionPromptCacheObservation,
} from '@lody/shared';

/** A same-named skill takes precedence when the client expands slash commands. */
export function supportsNativeCompact(commands: readonly AcpCommandSummary[] | undefined): boolean {
  const matches = commands?.filter(({ name }) => name === 'compact' || name === '/compact');
  return !!matches?.length && matches.every(({ kind }) => kind !== 'skill');
}

export type ProviderBinding = { bindingId: string; fingerprint: string };

/** Machine-local launch identity. Never publish credential-derived hashes to synced metadata. */
export function providerBindingFingerprint(config: {
  id?: string;
  cliType: string;
  agentType: string;
  env?: Record<string, string>;
  customAcp?: unknown;
  runtimeOverrides?: unknown;
  codexAuth?: unknown;
  accountProfile?: unknown;
  profileSharedAssets?: boolean;
  magpieGatewayUrl?: string;
}): string {
  const ordered = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(ordered)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, child]) => [key, ordered(child)])
          )
        : value;
  return createHash('sha256')
    .update(
      JSON.stringify(
        ordered({
          id: config.id,
          cliType: config.cliType,
          agentType: config.agentType,
          env: config.env ?? {},
          customAcp: config.customAcp,
          runtimeOverrides: config.runtimeOverrides,
          codexAuth: config.codexAuth,
          accountProfile: config.accountProfile,
          profileSharedAssets: config.profileSharedAssets === true ? true : undefined,
          magpieGatewayUrl: config.magpieGatewayUrl,
        })
      )
    )
    .digest('hex');
}

export type SessionAutomationObservation = {
  sessionId: SessionId;
  turnId: string;
  assistantTurnId: string;
  userId: string;
  nativeSessionId?: string;
  binding?: ProviderBinding;
  modelId?: string;
  outcome: 'completed' | 'failed' | 'cancelled' | 'unknown';
  capacityFailure?: 'rate_limited' | 'quota_exhausted' | 'provider_overloaded';
  inputConfig: SessionTurnInputConfig;
  /** Effective inherited selections for system turns; never changes the prompt's configuration. */
  compactInputConfig?: SessionTurnInputConfig;
  /** Frozen before Inbox release; omitted for staged observations written by older builds. */
  compactRuntime?: Pick<SessionMeta, 'cliType' | 'agentType' | 'agentConfigId'>;
  /** Frozen before Inbox wake so a successor cannot replace the source boundary. */
  inputPointers?: {
    latestUserMsgId: string | null;
    lastHandledUserMsgId: string | null;
  };
  released: boolean;
  finalized: boolean;
  capacity?: RateLimitsSnapshot;
  context?: SessionContextWindowUsage;
  /** Agent-reported prompt-cache facts (Sorbet usage metadata); absent when the agent does not publish them. */
  promptCache?: SessionPromptCacheObservation;
  observedAt: number;
};
export type AutomationObservationSink = {
  stage(observation: SessionAutomationObservation): void;
  turn(observation: SessionAutomationObservation): Promise<void>;
  capacity(
    binding: ProviderBinding,
    snapshot: RateLimitsSnapshot,
    source: 'query' | 'push'
  ): Promise<void>;
  idle?(sessionId: SessionId): void;
};
