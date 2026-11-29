import {
  canonicalScheduleJson,
  getServerNow,
  type MessageContent,
  type ScheduleEditProposalMeta,
  type ScheduleProposalMeta,
} from '@lody/shared';
import type { SessionBackend } from '@/session/session-backend';

export type ScheduleProposalDraft = Pick<
  ScheduleProposalMeta,
  'proposalId' | 'title' | 'prompt' | 'rule' | 'destination' | 'target'
>;

export type ScheduleProposalActor = { agentConfigId?: string; name?: string };

export type ScheduleProposalPublishResult =
  | { pending: true }
  | { pending: false; outcome: 'created'; scheduleId?: string }
  | { pending: false; outcome: 'dismissed' };

type ProposalBackend = Pick<SessionBackend, 'readTurn' | 'appendHistoryTurn'>;

const sameDraft = (current: ScheduleProposalMeta, desired: ScheduleProposalMeta): boolean =>
  JSON.stringify({
    ...current,
    outcome: undefined,
    scheduleId: undefined,
  }) === JSON.stringify({ ...desired, outcome: undefined, scheduleId: undefined });

/**
 * Write a schedule proposal card into the invoking conversation.
 *
 * It is a `system_notice` history item, so it survives
 * the turn and stays actionable days later. Idempotent on `proposalId`: a retry
 * with the same draft is a no-op, a retry with a different draft is a conflict,
 * and a proposal the person already acted on reports that outcome instead of
 * being rewritten.
 */
export async function publishScheduleProposal(
  backend: ProposalBackend,
  draft: ScheduleProposalDraft,
  actor: ScheduleProposalActor,
  now: () => number = getServerNow,
  prepareDraft?: (draft: ScheduleProposalDraft) => Promise<ScheduleProposalDraft>
): Promise<ScheduleProposalPublishResult> {
  const buildDesired = (resolved: ScheduleProposalDraft): ScheduleProposalMeta => ({
    ...resolved,
    proposedBy: {
      kind: 'agent',
      ...(actor.agentConfigId ? { agentConfigId: actor.agentConfigId } : {}),
      ...(actor.name ? { name: actor.name } : {}),
    },
  });
  const entryId = `schedule-proposal-${draft.proposalId}`;
  const read = await backend.readTurn(entryId);
  const existing = read.state === 'ready' ? read.turn : undefined;
  if (!existing) {
    const resolvedDraft = prepareDraft ? await prepareDraft(draft) : draft;
    const item: MessageContent = {
      type: 'system_notice',
      name: 'schedule_proposal',
      meta: buildDesired(resolvedDraft),
    };
    await backend.appendHistoryTurn({
      id: entryId,
      role: 'system',
      timestamp: new Date(now()).toISOString(),
      items: [item],
      fileDiff: [],
      finished: true,
    });
    return { pending: true };
  }
  const prior = (existing.items as MessageContent[] | undefined)?.find(
    (candidate) => candidate.type === 'system_notice' && candidate.name === 'schedule_proposal'
  );
  const current =
    prior?.type === 'system_notice' && prior.name === 'schedule_proposal'
      ? (prior.meta as ScheduleProposalMeta | undefined)
      : undefined;
  const matchesPrior =
    current !== undefined &&
    (sameDraft(current, buildDesired(draft)) ||
      (prepareDraft ? sameDraft(current, buildDesired(await prepareDraft(draft))) : false));
  if (!current || !matchesPrior) throw new Error('Idempotency key conflict');
  if (current.outcome === 'created')
    return { pending: false, outcome: 'created', scheduleId: current.scheduleId };
  if (current.outcome === 'dismissed') return { pending: false, outcome: 'dismissed' };
  return { pending: true };
}

/**
 * Write a card proposing a change to an existing schedule, idempotent on
 * `proposalId`. Only the request (`scheduleId`, `patch`) decides a match:
 * `describe` reads the live schedule, which differs after Apply, so it runs
 * only for a proposal that is not in the conversation yet.
 */
export async function publishScheduleEditProposal(
  backend: ProposalBackend,
  request: Pick<ScheduleEditProposalMeta, 'proposalId' | 'scheduleId' | 'patch'>,
  describe: () => Promise<Pick<ScheduleEditProposalMeta, 'title' | 'baseActivityId'>>,
  actor: ScheduleProposalActor,
  now: () => number = getServerNow
): Promise<{ pending: boolean; outcome?: 'applied' | 'dismissed' }> {
  const entryId = `schedule-edit-proposal-${request.proposalId}`;
  const read = await backend.readTurn(entryId);
  if (read.state === 'missing') {
    const meta: ScheduleEditProposalMeta = {
      ...request,
      ...(await describe()),
      proposedBy: {
        kind: 'agent',
        ...(actor.agentConfigId ? { agentConfigId: actor.agentConfigId } : {}),
        ...(actor.name ? { name: actor.name } : {}),
      },
    };
    await backend.appendHistoryTurn({
      id: entryId,
      role: 'system',
      timestamp: new Date(now()).toISOString(),
      items: [{ type: 'system_notice', name: 'schedule_edit_proposal', meta }],
      fileDiff: [],
      finished: true,
    });
    return { pending: true };
  }
  if (read.state !== 'ready')
    throw new Error('Proposal history is unavailable; retry with the same requestId');
  const prior = (read.turn.items as MessageContent[] | undefined)?.find(
    (candidate) => candidate.type === 'system_notice' && candidate.name === 'schedule_edit_proposal'
  );
  const current =
    prior?.type === 'system_notice' && prior.name === 'schedule_edit_proposal'
      ? (prior.meta as ScheduleEditProposalMeta | undefined)
      : undefined;
  if (
    !current ||
    canonicalScheduleJson({ scheduleId: current.scheduleId, patch: current.patch }) !==
      canonicalScheduleJson({ scheduleId: request.scheduleId, patch: request.patch })
  )
    throw new Error('Idempotency key conflict');
  return { pending: !current.outcome, ...(current.outcome ? { outcome: current.outcome } : {}) };
}
