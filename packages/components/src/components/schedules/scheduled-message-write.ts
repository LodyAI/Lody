import { requireWorkspaceFeature } from '@/lib/workspace-feature';
import {
  ScheduledMessageSchema,
  getServerNow,
  scheduledMessagePrompt,
  type McpServerId,
  type ScheduleDraft,
  type ScheduledMessage,
  type SessionId,
  type MachineId,
  type SessionInputBlock,
} from '@lody/shared';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import type { SessionAttachmentDraft } from '@/lib/session-attachment-draft';
import { prepareDraftAttachments } from '@/lib/session-attachment-preparation';
import { assertProtectedAttachmentReferences } from '@/lib/encrypted-session-attachment';
import {
  getCanonicalWorkspaceTransportProvider,
  isCanonicalUnsupportedError,
} from '../../providers/canonical-app-server-registry';

/** One-time message reservations share delivery policy across the composer and quota continue. */
export const SCHEDULED_MESSAGE_POLICY = {
  misfirePolicy: { kind: 'run_once' },
  overlapPolicy: 'queue_one',
  retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 },
} as const satisfies Pick<ScheduleDraft, 'misfirePolicy' | 'overlapPolicy' | 'retryPolicy'>;

/** Mean transfer progress, or null when there is nothing to transfer. */
export function scheduledAttachmentProgress(attachments: SessionAttachmentDraft[]): number | null {
  return attachments.length
    ? Math.round(
        attachments.reduce((sum, item) => sum + (item.progress ?? 0), 0) / attachments.length
      )
    : null;
}

/** Use the same owned attachment transfers as Send, without publishing a user turn. */
export async function prepareScheduledMessage(args: {
  runtime: WorkspaceRuntime;
  scheduleId: string;
  sessionId: SessionId;
  machineId: MachineId;
  actorId: string;
  inputBlocks: SessionInputBlock[];
  attachments: SessionAttachmentDraft[];
  message?: Omit<ScheduledMessage, 'inputBlocks'>;
  token: string | null;
  localMachineId: MachineId | null;
  signal: AbortSignal;
  onAttachments: (attachments: SessionAttachmentDraft[]) => void;
}): Promise<ScheduledMessage> {
  const content = {
    mode: args.runtime.contentMode === 'e2ee' ? 'protected' : 'plaintext',
  } as const;
  if (
    args.attachments.length ||
    args.inputBlocks.some((block) => block.type === 'file' || block.type === 'image')
  )
    requireWorkspaceFeature(content, 'attachments');
  const prepared = await prepareDraftAttachments({
    content,
    resources: args.runtime.sendResources,
    signal: args.signal,
    token: () => args.token,
    attachmentToken: content.mode === 'protected' ? args.runtime.attachmentToken : undefined,
    localMachineId: () => args.localMachineId,
    record: {
      workspaceId: args.runtime.workspaceId,
      sessionId: args.sessionId,
      targetMachineId: args.machineId,
      attachments: args.attachments,
      entry: {
        id: 'schedule:' + args.scheduleId,
        role: 'user',
        userId: args.actorId,
        timestamp: new Date(getServerNow()).toISOString(),
        items: [],
        finished: true,
        fileDiff: [],
        inputConfig: { inputBlocks: args.inputBlocks },
      },
    },
    update: args.onAttachments,
  });

  if (content.mode === 'protected')
    assertProtectedAttachmentReferences(prepared.entry.inputConfig?.inputBlocks ?? []);

  return ScheduledMessageSchema.parse({
    ...args.message,
    inputBlocks: prepared.entry.inputConfig?.inputBlocks,
  });
}

/**
 * A repeating send, as the prompt-only schedule that carries it. A complete
 * message is consumed by its first dispatch, so it can never repeat; `null`
 * means this content needs that complete form (attachments or references).
 */
export function repeatingMessageDraft(args: {
  inputBlocks: readonly SessionInputBlock[];
  attachments: readonly SessionAttachmentDraft[];
  agent: ScheduleDraft['agent'];
  message: Omit<ScheduledMessage, 'inputBlocks'>;
}): Pick<ScheduleDraft, 'prompt' | 'agent' | 'mcpServerIds'> | null {
  const textBlocks = args.inputBlocks.filter((block) => block.type === 'text');
  if (args.attachments.length || textBlocks.length !== args.inputBlocks.length) return null;
  const { mcpServerIds, agentRoleId, agentRoleRevision, agentRoleSnapshot, rolePromptPrefix } =
    args.message;
  return {
    prompt: scheduledMessagePrompt({ inputBlocks: textBlocks }),
    agent: agentRoleId
      ? {
          ...args.agent,
          agentRole: {
            id: agentRoleId,
            ...(agentRoleRevision !== undefined ? { revision: agentRoleRevision } : {}),
            ...(agentRoleSnapshot ? { snapshot: agentRoleSnapshot } : {}),
            ...(rolePromptPrefix ? { promptPrefix: rolePromptPrefix } : {}),
          },
        }
      : args.agent,
    ...(mcpServerIds !== undefined ? { mcpServerIds: mcpServerIds as McpServerId[] } : {}),
  };
}

function isCanonicalLosslessScheduleDraft(draft: ScheduleDraft): boolean {
  if (draft.message !== undefined) return false;
  if (!draft.title.trim() || !draft.prompt.trim()) return false;
  if (
    draft.project &&
    ((draft.project.kind !== 'local' && draft.project.kind !== 'github') ||
      (draft.project.kind === 'local' &&
        (Object.keys(draft.project).length !== 2 || !draft.project.localProjectId?.trim())))
  ) {
    return false;
  }
  return true;
}

function buildCanonicalScheduleDraft(draft: ScheduleDraft): Readonly<Record<string, unknown>> {
  return {
    title: draft.title,
    machineId: draft.machineId,
    trigger: draft.trigger,
    misfirePolicy: draft.misfirePolicy,
    overlapPolicy: draft.overlapPolicy,
    retryPolicy: draft.retryPolicy,
    agent: draft.agent,
    ...(draft.project !== undefined ? { project: draft.project } : {}),
    ...(draft.mcpServerIds !== undefined ? { mcpServerIds: draft.mcpServerIds } : {}),
    destination: draft.destination ?? { kind: 'new_session' },
    prompt: draft.prompt,
  };
}

/** Stable identity is supplied by the draft, including after an uncertain save. */
export async function saveScheduledMessage(args: {
  runtime: WorkspaceRuntime;
  actorId: string;
  scheduleId: string;
  activationId: string;
  activityId: string;
  draft: ScheduleDraft;
  create: boolean;
  now?: number;
}) {
  const now = args.now ?? getServerNow();
  const { trigger } = args.draft;
  const firstSend =
    trigger.kind === 'once' ? trigger.at : trigger.kind === 'interval' ? trigger.anchorAt : '';
  if (!(Date.parse(firstSend) > now)) throw new Error('SCHEDULE_TIME_PASSED');

  // Rust `schedule/save` only carries plaintext, prompt-only creates without
  // losing fields (no `message` payload, no E2EE declaration signing, and
  // edits require an explicit expected revision/activation version token).
  const commandTransport =
    args.create &&
    args.runtime.contentMode !== 'e2ee' &&
    isCanonicalLosslessScheduleDraft(args.draft)
      ? getCanonicalWorkspaceTransportProvider()?.createWorkspaceCommandTransport?.(
          args.runtime.workspaceId
        )
      : null;
  if (commandTransport?.saveSchedule) {
    try {
      return await commandTransport.saveSchedule({
        scheduleId: args.scheduleId,
        requestId: args.activityId,
        draft: buildCanonicalScheduleDraft(args.draft),
      });
    } catch (error) {
      if (!isCanonicalUnsupportedError(error)) {
        throw error;
      }
    }
  }

  // Boot-path module: keep `loro-mirror`/`loro-crdt` out of the initial
  // chunk; the repository loads on first use.
  const { ScheduleRepository } = await import('@lody/shared/schedule-repository');
  return args.runtime.withScheduleStore(
    args.scheduleId,
    () =>
      new ScheduleRepository(args.runtime.repo, args.runtime.workspaceId, {
        protectedContent: args.runtime.contentMode === 'e2ee',
        signDeclaration: args.runtime.signScheduleDeclaration,
      }).save({ ...args, now }),
    { create: args.create }
  );
}
