import {
  buildConversationMarkdown,
  FORKED_CONVERSATION_MIME_TYPE,
  isForkedConversationBlock,
  type ForkedConversationContext,
  type MachineId,
  type ProjectRef,
  type SessionFilePayload,
  type SessionId,
  type SessionLocalAttachment,
  type SessionProjectRun,
} from '@lody/shared';
import type { WorkspaceRuntime } from '../atoms/runtime';
import type { ChatLandingEffectiveSelection } from '../components/chat/chat-landing-derived';
import { decodeFilePreviewText } from './code-collab-session-file-provider';
import { collectFileDownload } from './file-download';
import { fetchSessionFileBlob } from './session-file-download';

type ExportOptions = Parameters<typeof buildConversationMarkdown>[0];

/** The source conversation's own target, so a fork opens where the work was. */
export function getForkedConversationSelection(session: {
  machineId: string;
  project?: ProjectRef;
  projectRun?: SessionProjectRun;
}): ChatLandingEffectiveSelection {
  if (session.projectRun) return { kind: 'group', projectId: session.projectRun.id };
  const { project } = session;
  switch (project?.kind) {
    case 'local':
      return {
        kind: 'local',
        machineId: session.machineId,
        localProjectId: project.localProjectId,
      };
    case 'github':
      return { kind: 'github', repoFullName: project.repoFullName };
    case 'gitlab':
      return { kind: 'gitlab', machineId: session.machineId, remoteRepo: project.remoteRepo };
    default:
      return { kind: 'chat' };
  }
}

/** The attachment holding the history a conversation was itself forked from. */
export function findForkedConversationBlock(
  history: readonly { role: string; items?: readonly unknown[] }[]
): SessionFilePayload | SessionLocalAttachment | undefined {
  for (const entry of history) {
    if (entry.role !== 'user') continue;
    const block = entry.items?.find(isForkedConversationBlock);
    if (block) return block as SessionFilePayload | SessionLocalAttachment;
  }
  return undefined;
}

/** Whole text of an earlier forked history, from wherever its bytes live. */
export async function readForkedConversationText(
  runtime: WorkspaceRuntime,
  args: {
    block: SessionFilePayload | SessionLocalAttachment;
    sessionId: SessionId;
    ownerSessionId: SessionId;
    localMachineId: string | null;
    token: string | null;
  }
): Promise<string> {
  const { block, sessionId, ownerSessionId } = args;
  if (block.type === 'file') {
    if (!args.token) throw new Error('Missing workspace credentials');
    const blob = await fetchSessionFileBlob({
      workspaceId: runtime.workspaceId,
      sessionId: block.storageSessionId ?? sessionId,
      fileId: block.fileId,
      token: args.token,
      encryption: block.encryption,
      attachmentToken: runtime.attachmentToken,
      sizeBytes: block.sizeBytes,
    });
    return blob.text();
  }
  if (block.machineId === args.localMachineId) {
    const preview = await runtime.requestFilePreview(
      block.machineId as MachineId,
      { sessionId, path: block.path },
      { ownerSessionId }
    );
    if (preview.status !== 'ok' || preview.kind !== 'text')
      throw new Error('Forked history is unavailable');
    return decodeFilePreviewText(preview);
  }
  const result = await collectFileDownload((range) =>
    runtime.requestFileDownloadChunk(
      block.machineId as MachineId,
      { sessionId, path: block.path, attachment: block, ...range },
      ownerSessionId
    )
  );
  if (result.status === 'error') throw new Error(result.code);
  return new TextDecoder().decode(result.bytes);
}

const forkedConversationFileName = (title: string): string => {
  const name = title
    // Characters a file system or a daemon would rewrite.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '')
    .slice(0, 80)
    .trim();
  return `${name || 'conversation'}.md`;
};

/** Snapshot of a conversation, ready to attach to a new one. */
export function buildForkedConversationDraft(
  options: ExportOptions & { title: string },
  source: { sessionId: SessionId; throughTurnId?: string }
): { file: File; context: ForkedConversationContext } {
  const { markdown, stats } = buildConversationMarkdown(options);
  return {
    file: new File([markdown], forkedConversationFileName(options.title), {
      type: FORKED_CONVERSATION_MIME_TYPE,
    }),
    context: {
      v: 1,
      sourceSessionId: source.sessionId,
      sourceTitle: options.title.slice(0, 1_000),
      ...(source.throughTurnId ? { throughTurnId: source.throughTurnId } : {}),
      estimatedTokens: stats.estimatedTokens,
      ...(stats.overBudget ? { overBudget: true } : {}),
    },
  };
}
