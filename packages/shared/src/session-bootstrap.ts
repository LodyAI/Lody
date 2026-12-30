import type { AgentRoleId, MachineId, McpServerId, SessionId } from './index';
import type { AgentConfigCliType, SessionInputBlock, SessionTurnInputConfig } from './ai';
import { AgentConfigCliTypeSchema, ProjectRefSchema } from './message-schemas';
import type { PluginSessionCreateReceipt } from './plugins/machine-rpc';
import { getProjectRefBranch, resolveProjectGitHubRepo } from './project';
import type { SessionHistoryInput, SessionMeta } from './schema';
import { SessionStatusFactory } from './session-status-machine';
import {
  buildPendingUserHistoryEntry,
  buildSessionTurnInputConfig,
  extractPromptPreviewFromInputBlocks,
  normalizeSessionInputBlocks,
} from './session-input';

export const initialSessionBootstrapProjectSchema = ProjectRefSchema.optional();

export type InitialHistoryEntryInput =
  | {
      /** User-visible authored input blocks (rendered in history & attachments). */
      inputBlocks: readonly SessionInputBlock[];
      /**
       * Effective execution text dispatched to the agent (e.g. with Agent Config,
       * Role, or plugin instructions). Never copied into visible history items.
       */
      executionPrompt: string;
      prompt?: never;
    }
  | {
      /**
       * Plain/legacy input where visible and execution text are identical.
       * Callers that prepend Agent Config / Role / plugin instructions must
       * pass `inputBlocks` and `executionPrompt` instead.
       */
      prompt: string | undefined;
      inputBlocks?: readonly SessionInputBlock[];
      executionPrompt?: never;
    };

type InitialHistoryTurnConfigFields = Omit<
  Parameters<typeof buildSessionTurnInputConfig>[0],
  'inputBlocks' | 'prompt'
>;

export const buildInitialHistoryEntry = (
  args: {
    id?: string;
    userId: string;
    timestamp: string;
  } & InitialHistoryTurnConfigFields &
    InitialHistoryEntryInput
): SessionHistoryInput | null => {
  const {
    id,
    userId,
    timestamp,
    inputBlocks,
    executionPrompt,
    prompt: rawPrompt,
    ...turnConfigFields
  } = args;
  const normalizedInputBlocks = normalizeSessionInputBlocks(
    inputBlocks,
    executionPrompt !== undefined ? '' : (rawPrompt ?? '')
  );
  if (normalizedInputBlocks.length === 0) {
    return null;
  }

  const prompt =
    executionPrompt !== undefined
      ? executionPrompt.trim()
      : rawPrompt?.trim() || extractPromptPreviewFromInputBlocks(normalizedInputBlocks);
  const inputConfig: SessionTurnInputConfig = buildSessionTurnInputConfig({
    ...turnConfigFields,
    inputBlocks: normalizedInputBlocks,
    prompt,
  });
  const pendingEntry = buildPendingUserHistoryEntry({
    userId,
    inputBlocks: normalizedInputBlocks,
    timestamp,
    inputConfig,
  });
  if (!pendingEntry) {
    return null;
  }

  return {
    ...pendingEntry,
    id: id ?? crypto.randomUUID(),
  };
};

export type PluginInitialPromptInput = {
  prompt: string;
  skillIds?: readonly string[];
};

export const pluginCreateTurnId = (sessionId: string): string => `plugin-create:${sessionId}`;

/**
 * Split a plugin session-create input into user-visible authored text and
 * composed execution text (with frozen Role/skill instructions).
 */
export function composePluginInitialPrompts(
  input: PluginInitialPromptInput,
  receipt: Pick<PluginSessionCreateReceipt, 'role' | 'skillPrompt'>
): { authored: string; execution: string } {
  const authored = [
    input.prompt.trim(),
    ...(input.skillIds ?? []).filter((id) => !id.startsWith('plugin:')).map((id) => `$${id}`),
  ]
    .filter(Boolean)
    .join(' ');
  const execution = [receipt.role?.prefix?.trim(), receipt.skillPrompt?.trim(), authored]
    .filter(Boolean)
    .join('\n\n');
  return { authored, execution };
}

/**
 * Build the deterministic initial history entry for a reserved plugin session,
 * keeping Role/skill instructions in `inputConfig.prompt` and authored input
 * in visible `items`.
 */
export function buildPluginInitialHistoryEntry(args: {
  userId: string;
  receipt: PluginSessionCreateReceipt;
  authored: string;
  execution: string;
}): SessionHistoryInput | null {
  const role = args.receipt.role;
  return buildInitialHistoryEntry({
    id: pluginCreateTurnId(args.receipt.sessionId),
    userId: args.userId,
    timestamp: args.receipt.createdAt,
    cliType: args.receipt.cliType,
    agentType: args.receipt.agentType,
    inputBlocks: args.authored ? [{ type: 'text', text: args.authored }] : [],
    executionPrompt: args.execution,
    modeId: role?.modeId,
    modelId: role?.modelId,
    configOptionValues: role?.configOptionValues,
    ...(role
      ? {
          agentRoleId: role.snapshot.id as AgentRoleId,
          agentRoleRevision: role.snapshot.revision,
          agentRoleSnapshot: role.snapshot,
          ...(role.mcpServerIds ? { mcpServerIds: role.mcpServerIds as McpServerId[] } : {}),
          ...(role.memory ? { memory: role.memory } : {}),
        }
      : {}),
  });
}

export const buildInitialSessionMetaPatch = (args: {
  sessionId: SessionId;
  machineId: MachineId;
  userId: string;
  cliType: AgentConfigCliType;
  agentType: string;
  createdAt: string;
  project?: SessionMeta['project'];
  parentSessionId?: SessionId;
  fromFeedbackPostId?: string;
}): Partial<SessionMeta> => {
  const repoFullName = resolveProjectGitHubRepo(args.project);
  // A local ProjectRef branch is a user selector and may be an opaque
  // `lody:branch:*` value. The target CLI resolves it before authoring the
  // exact Git ref into baseBranch.
  const baseBranch = args.project?.kind === 'local' ? undefined : getProjectRefBranch(args.project);
  const metaToWrite: Partial<SessionMeta> = {
    id: args.sessionId,
    machineId: args.machineId,
    userId: args.userId,
    status: SessionStatusFactory.idle(),
    isArchived: false,
    createdAt: args.createdAt,
    cliType: args.cliType,
    agentType: args.agentType as SessionMeta['agentType'],
  };
  if (args.project) {
    metaToWrite.project = args.project;
  }
  if (repoFullName) {
    metaToWrite.repoFullName = repoFullName;
  }
  if (baseBranch) {
    metaToWrite.baseBranch = baseBranch;
  }
  if (args.fromFeedbackPostId) {
    metaToWrite.fromFeedbackPostId = args.fromFeedbackPostId;
  }
  if (args.parentSessionId) {
    metaToWrite.parentSessionId = args.parentSessionId;
  }
  return metaToWrite;
};

export const isValidInitialBootstrapCliType = (value: unknown): value is AgentConfigCliType =>
  AgentConfigCliTypeSchema.safeParse(value).success;
