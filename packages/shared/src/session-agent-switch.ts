import type { ACPSessionId, AgentConfigCliType, AgentSwitchedMeta } from './ai';
import type { AgentConfigId } from './ids';
import type { SessionHistoryInput, SessionMeta, SessionPendingAgentSwitchHandover } from './schema';

const AGENT_SWITCHED_TURN_ID_PREFIX = 'agent-switched:' as const;

type AgentSwitchedTurnId = `${typeof AGENT_SWITCHED_TURN_ID_PREFIX}${string}`;

/** Shared cap for durable pre-submit failure receipts on one notice turn and its Zod schema. */
export const MAX_AGENT_SWITCHED_NOT_SUBMITTED_ACP_SESSION_IDS = 32;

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

type AgentSwitchedHistoryEntryCandidate = {
  readonly id?: unknown;
  readonly role?: unknown;
  readonly items?: unknown;
};

export function formatAgentSwitchedTurnId(triggerUserTurnId: string): AgentSwitchedTurnId {
  return `${AGENT_SWITCHED_TURN_ID_PREFIX}${triggerUserTurnId}`;
}

function isAgentSwitchedTurnId(id: unknown): id is AgentSwitchedTurnId {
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

export function buildAgentSwitchedHistoryEntry(
  meta: AgentSwitchedMeta,
  nowMs: number,
  beforeTurnId: string
): SessionHistoryInput {
  return {
    id: formatAgentSwitchedTurnId(beforeTurnId),
    role: 'system',
    timestamp: new Date(nowMs).toISOString(),
    read: undefined,
    userId: undefined,
    fileDiff: [],
    items: [
      {
        type: 'system_notice',
        text: undefined,
        name: 'agent_switched',
        meta,
      },
    ],
  };
}

/**
 * Record an `acpSessionId` in `agent_switched.meta.notSubmittedAcpSessionIds` so
 * restart recovery retains durable proof even if `pendingAgentSwitchHandover`
 * on session metadata kept `stage: 'prompt_submitted'` across a crash.
 */
export function appendNotSubmittedAcpSessionIdToNoticeTurn(
  turn: SessionHistoryInput,
  acpSessionId: ACPSessionId
): SessionHistoryInput | null {
  if (turn.role !== 'system' || !Array.isArray(turn.items)) return null;
  let updated = false;
  const items = turn.items.map((item) => {
    if (
      updated ||
      !isAgentSwitchedSystemNoticeItem(item) ||
      !item.meta ||
      typeof item.meta !== 'object'
    ) {
      return item;
    }
    const existing = Array.isArray(item.meta.notSubmittedAcpSessionIds)
      ? item.meta.notSubmittedAcpSessionIds
      : [];
    const nextIds = existing.includes(acpSessionId)
      ? existing
      : [...existing, acpSessionId].slice(-MAX_AGENT_SWITCHED_NOT_SUBMITTED_ACP_SESSION_IDS);
    updated = true;
    return {
      ...item,
      meta: {
        ...item.meta,
        notSubmittedAcpSessionIds: nextIds,
      },
    };
  });
  return updated ? { ...turn, items } : null;
}

function normalizeAgentConfigId(
  agentConfigId: AgentConfigId | null | undefined
): AgentConfigId | undefined {
  if (typeof agentConfigId !== 'string') return undefined;
  const trimmed = agentConfigId.trim();
  return trimmed ? (trimmed as AgentConfigId) : undefined;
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
    normalizeAgentConfigId(a.agentConfigId) === normalizeAgentConfigId(b.agentConfigId) &&
    a.cliType === b.cliType &&
    a.agentType === b.agentType
  );
}

/**
 * Compare an incoming or partial identity `candidate` against a `base` identity.
 * Explicit fields on `candidate` trigger mismatch; omitted fields do not so legacy
 * clients without `agentConfigId` remain compatible.
 */
export function isAgentIdentityDifferent(args: {
  readonly base: PartialSessionAgentIdentity | undefined;
  readonly candidate: PartialSessionAgentIdentity | undefined;
}): boolean {
  const { base, candidate } = args;
  if (!base || !candidate) return false;
  const baseConfigId = normalizeAgentConfigId(base.agentConfigId);
  const candidateConfigId = normalizeAgentConfigId(candidate.agentConfigId);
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
