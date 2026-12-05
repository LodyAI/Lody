import type { ACPSessionId, AgentConfigCliType, AgentSwitchedMeta } from './ai';
import type { AgentConfigId } from './ids';
import type { SessionMeta, SessionPendingAgentSwitchHandover } from './schema';

export const AGENT_SWITCHED_TURN_ID_PREFIX = 'agent-switched:' as const;

export type AgentSwitchedTurnId = `${typeof AGENT_SWITCHED_TURN_ID_PREFIX}${string}`;

export type SessionAgentIdentity = {
  readonly agentConfigId?: AgentConfigId;
  readonly cliType: AgentConfigCliType;
  readonly agentType: string;
};

export type PartialSessionAgentIdentity = {
  readonly agentConfigId?: AgentConfigId | null;
  readonly cliType?: AgentConfigCliType | null;
  readonly agentType?: string | null;
};

export type AgentSwitchedHistoryEntryCandidate = {
  readonly id?: unknown;
  readonly role?: unknown;
  readonly items?: unknown;
};

export function formatAgentSwitchedTurnId(triggerUserTurnId: string): AgentSwitchedTurnId {
  return `${AGENT_SWITCHED_TURN_ID_PREFIX}${triggerUserTurnId}`;
}

export function isAgentSwitchedTurnId(id: unknown): id is AgentSwitchedTurnId {
  return typeof id === 'string' && id.startsWith(AGENT_SWITCHED_TURN_ID_PREFIX);
}

const isAgentSwitchedSystemNoticeItem = (item: unknown): item is { meta?: AgentSwitchedMeta } =>
  typeof item === 'object' &&
  item !== null &&
  (item as { type?: unknown }).type === 'system_notice' &&
  (item as { name?: unknown }).name === 'agent_switched';

export function findAgentSwitchedNoticeMeta(
  entry: AgentSwitchedHistoryEntryCandidate | null | undefined
): AgentSwitchedMeta | undefined {
  if (entry?.role !== 'system' || !Array.isArray(entry.items)) return undefined;
  for (const item of entry.items) {
    if (!isAgentSwitchedSystemNoticeItem(item)) continue;
    const meta = item.meta;
    return meta && typeof meta === 'object' ? meta : undefined;
  }
  return undefined;
}

/**
 * Match both hydrated `agent_switched` system notices and unhydrated/evicted
 * index or metadata rows identified by the `agent-switched:<turnId>` prefix.
 */
export function isAgentSwitchedEntry(
  entry: AgentSwitchedHistoryEntryCandidate | null | undefined
): boolean {
  if (entry?.role !== 'system') return false;
  if (isAgentSwitchedTurnId(entry.id)) return true;
  return Array.isArray(entry.items) && entry.items.some(isAgentSwitchedSystemNoticeItem);
}

export function findLastAgentSwitchedIndex(
  history: readonly (AgentSwitchedHistoryEntryCandidate | null | undefined)[]
): number {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    if (isAgentSwitchedEntry(history[index])) return index;
  }
  return -1;
}

export function hasAgentSwitchAfterTurn(
  history: readonly (AgentSwitchedHistoryEntryCandidate | null | undefined)[],
  turnId: string | null | undefined
): boolean {
  if (!turnId) return false;
  const idx = history.findIndex((entry) => entry?.id === turnId);
  const afterSlice = idx < 0 ? history : history.slice(idx + 1);
  return afterSlice.some(isAgentSwitchedEntry);
}

/**
 * Symmetric equality between two resolved daemon/session identities. Preserves
 * differences where one side is bound to an `agentConfigId` and the other is legacy.
 */
export function areConcreteAgentIdentitiesEqual(
  a: SessionAgentIdentity,
  b: SessionAgentIdentity
): boolean {
  return (
    (a.agentConfigId ?? undefined) === (b.agentConfigId ?? undefined) &&
    a.cliType === b.cliType &&
    a.agentType === b.agentType
  );
}

/**
 * Compare an incoming or partial identity candidate against a base identity.
 * Explicit fields on `candidate` trigger mismatch; omitted fields do not so legacy
 * clients without `agentConfigId` remain compatible.
 */
export function isAgentIdentityDifferent(
  base: PartialSessionAgentIdentity | undefined,
  candidate: PartialSessionAgentIdentity | undefined
): boolean {
  if (!base || !candidate) return false;
  const baseConfigId =
    typeof base.agentConfigId === 'string' && base.agentConfigId.trim()
      ? (base.agentConfigId.trim() as AgentConfigId)
      : undefined;
  const candidateConfigId =
    typeof candidate.agentConfigId === 'string' && candidate.agentConfigId.trim()
      ? (candidate.agentConfigId.trim() as AgentConfigId)
      : undefined;
  if (candidateConfigId !== undefined && candidateConfigId !== baseConfigId) {
    return true;
  }
  if (candidate.cliType && base.cliType && candidate.cliType !== base.cliType) {
    return true;
  }
  if (candidate.agentType && base.agentType && candidate.agentType !== base.agentType) {
    return true;
  }
  return false;
}

export function resolvePendingAgentSwitchHandover(
  meta: Pick<SessionMeta, 'pendingAgentSwitchHandover'> | null | undefined
): SessionPendingAgentSwitchHandover | undefined {
  const pending = meta?.pendingAgentSwitchHandover;
  if (!pending || typeof pending !== 'object') return undefined;
  const triggerUserTurnId =
    typeof pending.triggerUserTurnId === 'string' ? pending.triggerUserTurnId.trim() : '';
  const acpSessionId = typeof pending.acpSessionId === 'string' ? pending.acpSessionId.trim() : '';
  if (!triggerUserTurnId || !acpSessionId) return undefined;
  const stage =
    pending.stage === 'committed' || pending.stage === 'prompt_submitted'
      ? pending.stage
      : undefined;
  return {
    triggerUserTurnId,
    acpSessionId: acpSessionId as ACPSessionId,
    ...(typeof pending.expectedPriorHistory === 'boolean'
      ? { expectedPriorHistory: pending.expectedPriorHistory }
      : {}),
    ...(stage !== undefined ? { stage } : {}),
  };
}
