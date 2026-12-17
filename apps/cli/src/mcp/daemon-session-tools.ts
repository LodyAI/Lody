import {
  buildSessionToolServer,
  runWithMcpSessionContext,
  type McpSessionContext,
} from './lody-mcp-server';
import type { SessionToolHandlers } from './session-tool-router';
import {
  getSessionRoomId,
  isBotSession,
  isLodyMemoryBinding,
  isLoroRepoDocDeleted,
  readSessionBotId,
  SessionToolResultSchema,
  verifyWorkspaceBotOwnership,
  type SessionMeta,
  type WorkspaceBot,
} from '@lody/shared';
import { readWorkspaceBotByIdStrict, readWorkspaceBotForSession } from '@/bot/bot-catalog';
import {
  isToolAllowedForBotExposure,
  resolveBotToolsExposureForSession,
} from '@/bot/bot-tools-policy';
import {
  getDaemonWorkspace,
  getSessionCommandEnvironment,
} from '@/lib/session-command-environment';

// Registration is stateless (tools read scope from ALS), so build the handler table once.
let handlers: SessionToolHandlers | undefined;
const getHandlers = () => {
  if (!handlers) {
    handlers = new Map();
    void buildSessionToolServer(handlers, { botTools: 'owner_primary', memoryTools: true });
  }
  return handlers;
};

/** Only explicitly registered Session/catalog tools cross this IPC boundary. */
export async function executeDaemonSessionTool(
  context: McpSessionContext,
  name: string,
  args: unknown
) {
  const daemon = getDaemonWorkspace();
  if (
    !daemon ||
    context.machineId !== daemon.machineId ||
    context.workspaceId !== daemon.workspaceId
  )
    throw new Error('Session tool scope mismatch');
  // Only the Turn driving this Session may invoke its tools: the registered Turn,
  // or the last uncancelled one while the same Agent keeps working after it
  // (background-task wake-up, ScheduleWakeup, cron). The local platform has one
  // user; on a shared cloud machine a collaborator may drive it.
  const invocation = daemon.readInvocation(context.sessionId);
  if (getSessionCommandEnvironment()) {
    if (!invocation.active || invocation.requesterUserId !== daemon.userId)
      throw new Error('Session tool requires an active local user Turn');
  } else if (!invocation.active) throw new Error('Session tool requires an active Turn');
  const frozenRequesterUserId = invocation.requesterUserId?.trim();
  if (!frozenRequesterUserId) throw new Error('Session tool requires an authenticated Turn user');
  const row = await daemon.manager.repo.getDocMeta(getSessionRoomId(context.sessionId));
  if (
    !row?.meta ||
    isLoroRepoDocDeleted(row) ||
    (row.meta as SessionMeta).machineId !== daemon.machineId
  )
    throw new Error('Requester Session does not belong to this machine');
  const meta = row.meta as SessionMeta;
  let verifiedBot: WorkspaceBot | null = null;
  if (isBotSession(meta)) {
    const botId = readSessionBotId(meta);
    if (botId) {
      const read = await readWorkspaceBotByIdStrict(daemon.manager.repo, daemon.workspaceId, botId);
      if (read.ok && read.bot && verifyWorkspaceBotOwnership(read.bot, daemon.workspaceId)) {
        verifiedBot = read.bot;
      }
    } else {
      const candidate = await readWorkspaceBotForSession(
        daemon.manager.repo,
        daemon.workspaceId,
        meta
      );
      if (candidate && verifyWorkspaceBotOwnership(candidate, daemon.workspaceId)) {
        verifiedBot = candidate;
      }
    }
  }
  const exposure = resolveBotToolsExposureForSession(meta, verifiedBot, frozenRequesterUserId);
  if (!isToolAllowedForBotExposure(exposure, name)) {
    throw new Error(
      exposure === 'collab_request'
        ? `Tool "${name}" is not permitted in an isolated collaboration request context`
        : `Tool "${name}" is not permitted in this session context (${exposure})`
    );
  }
  const handler = getHandlers().get(name);
  if (!handler) throw new Error(`Unsupported daemon Session tool: ${name}`);
  const frozenContext: McpSessionContext = {
    ...context,
    frozenInvocation: {
      requesterUserId: frozenRequesterUserId,
      sourceTurnId: invocation.sourceTurnId,
      ...(exposure !== 'collab_request' &&
      exposure !== 'none' &&
      isLodyMemoryBinding(verifiedBot?.memory)
        ? { botMemory: verifiedBot.memory }
        : {}),
    },
  };
  const result = await runWithMcpSessionContext(frozenContext, () => handler(args));
  return SessionToolResultSchema.parse({ type: 'session/tool-result', ...result });
}
