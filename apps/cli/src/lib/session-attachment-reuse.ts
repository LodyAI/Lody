import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import {
  SESSION_FILE_MAX_COUNT,
  type LodyOperationCompletion,
  type MachineId,
  type MessageContent,
  type OperationCompletionContent,
  type SessionFilePayload,
  type SessionId,
  type SessionImagePayload,
  type WorkspaceId,
} from '@lody/shared';
import { collectMessageAttachmentPayloads } from '@/orchestration/coordinator-model';
import { type SessionInputAttachment } from './session-input-content';
import { type SessionAttachmentTransfer } from './session-attachment-transfer';
import {
  ATTACHMENTS_DIR_RELATIVE,
  buildAttachmentFileName,
  sha256Hex,
} from './session-file-attachments';
import { prepareSessionInputAttachments } from './session-input-attachments';

export type AttachmentHistoryTurn = {
  readonly role?: string;
  readonly items?: readonly unknown[];
};

export type ParsedAttachmentReference = {
  kind: 'image' | 'file';
  id: string;
};

const ATTACHMENT_REF_RE = /^(image|file):([A-Za-z0-9._-]+)$/;

export const parseAttachmentReference = (input: string): ParsedAttachmentReference | null => {
  const match = ATTACHMENT_REF_RE.exec(input.trim());
  if (!match) return null;
  const [, kind, id] = match;
  if ((kind !== 'image' && kind !== 'file') || !id) return null;
  return { kind, id };
};

const toReusedImageBlock = (
  image: SessionImagePayload,
  ownerSessionId: SessionId
): Extract<SessionInputAttachment, { type: 'image' }> => ({
  type: 'image',
  imageId: image.imageId,
  ...(image.localImageId ? { localImageId: image.localImageId } : {}),
  ...(image.transport ? { transport: image.transport } : {}),
  ...(image.machineId ? { machineId: image.machineId } : {}),
  ...(image.encryption ? { encryption: image.encryption } : {}),
  mimeType: image.mimeType,
  ...(image.fileName ? { fileName: image.fileName } : {}),
  sizeBytes: image.sizeBytes,
  ...(image.width !== undefined ? { width: image.width } : {}),
  ...(image.height !== undefined ? { height: image.height } : {}),
  storageSessionId: image.storageSessionId ?? ownerSessionId,
});

const toReusedFileBlock = (
  file: SessionFilePayload,
  ownerSessionId: SessionId
): Extract<SessionInputAttachment, { type: 'file' }> => ({
  ...file,
  storageSessionId: file.storageSessionId ?? ownerSessionId,
});

const collectTurnAttachmentBlocks = (
  turn: AttachmentHistoryTurn,
  ownerSessionId: SessionId
): SessionInputAttachment[] =>
  collectMessageAttachmentPayloads(turn.items ?? []).map((entry) =>
    entry.kind === 'image'
      ? toReusedImageBlock(entry.payload, ownerSessionId)
      : toReusedFileBlock(entry.payload, ownerSessionId)
  );

const matchesReference = (
  block: SessionInputAttachment,
  ref: ParsedAttachmentReference
): boolean =>
  ref.kind === 'image'
    ? block.type === 'image' && block.imageId === ref.id
    : block.type === 'file' && block.fileId === ref.id;

const extractCompletionItems = (completion: LodyOperationCompletion) =>
  completion.type === 'result'
    ? completion.value.items
    : completion.type === 'cancelled'
      ? (completion.partial?.items ?? [])
      : [];

const iterOperationCompletions = (item: MessageContent): OperationCompletionContent[] => {
  if (item.type === 'operation_completion') return [item];
  if (item.type === 'operation_completion_batch') return item.members ?? [];
  return [];
};

const findDelegatedAttachmentSource = (
  history: readonly AttachmentHistoryTurn[],
  rawRef: string
): { targetSessionId: SessionId; assistantTurnId: string } | undefined => {
  for (let turnIndex = history.length - 1; turnIndex >= 0; turnIndex -= 1) {
    const turn = history[turnIndex];
    const items = turn?.items ?? [];
    for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
      const rawItem = items[itemIndex];
      if (!rawItem || typeof rawItem !== 'object') continue;
      const completions = iterOperationCompletions(rawItem as MessageContent);
      for (let cIndex = completions.length - 1; cIndex >= 0; cIndex -= 1) {
        const completion = completions[cIndex];
        if (!completion) continue;
        const opItems = extractCompletionItems(completion.completion);
        for (let rIndex = opItems.length - 1; rIndex >= 0; rIndex -= 1) {
          const result = opItems[rIndex];
          if (
            result?.status === 'succeeded' &&
            result.output?.attachments?.some((attachment) => attachment.ref === rawRef)
          ) {
            return {
              targetSessionId: result.target.sessionId,
              assistantTurnId: result.assistantTurnId,
            };
          }
        }
      }
    }
  }
  return undefined;
};

const isBlockTransportCompatible = (
  block: SessionInputAttachment,
  targetMachineId: MachineId | undefined
): boolean => {
  if (!targetMachineId) return true;
  if (block.transport !== 'local') return true;
  return block.machineId === targetMachineId;
};

const attachmentPrefix = (id: string): string => buildAttachmentFileName(id, 'x').slice(0, -1);

const attachmentBlockKey = (block: SessionInputAttachment): string =>
  block.type === 'image' ? `image:${block.imageId}` : `file:${block.fileId}`;

/**
 * Opens a non-empty regular file without following symlinks and hashes via the
 * same open descriptor to avoid a stat-then-reopen TOCTOU race.
 */
const openVerifiedRegularAttachment = async <T>(
  filePath: string,
  fn: (file: { readonly size: number; readonly readSha256: () => Promise<string> }) => Promise<T>
): Promise<T | undefined> => {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(
      filePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
  } catch {
    return undefined;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0) return undefined;
    let cachedSha256: string | undefined;
    return await fn({
      size: stat.size,
      readSha256: async () => {
        cachedSha256 ??= sha256Hex(await handle.readFile()).toLowerCase();
        return cachedSha256;
      },
    });
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
};

const uploadPendingAttachments = async (args: {
  uploadEntries: ReadonlyArray<{ index: number; input: string }>;
  resolved: Map<number, SessionInputAttachment>;
  cwd: string;
  workspaceId: WorkspaceId;
  targetSessionId: SessionId;
  sourceMachineId: MachineId;
  targetMachineId?: MachineId;
  relay?: SessionAttachmentTransfer;
}): Promise<void> => {
  if (args.uploadEntries.length === 0) return;
  const uploaded = await prepareSessionInputAttachments({
    paths: args.uploadEntries.map((entry) => entry.input),
    cwd: args.cwd,
    workspaceId: args.workspaceId,
    sessionId: args.targetSessionId,
    sourceMachineId: args.sourceMachineId,
    targetMachineId: args.targetMachineId ?? args.sourceMachineId,
    ...(args.relay ? { relay: args.relay } : {}),
  });
  args.uploadEntries.forEach((entry, uploadedIndex) => {
    const attachment = uploaded[uploadedIndex];
    if (attachment) args.resolved.set(entry.index, attachment);
  });
};

const findMaterializedAttachmentPath = async (args: {
  block: SessionInputAttachment;
  containWithin: string;
}): Promise<string | undefined> => {
  let realContainWithin: string;
  try {
    realContainWithin = await fs.realpath(args.containWithin);
  } catch {
    return undefined;
  }
  const attachmentsRoot = path.join(realContainWithin, ATTACHMENTS_DIR_RELATIVE);
  let entries: string[];
  try {
    entries = await fs.readdir(attachmentsRoot);
  } catch {
    return undefined;
  }
  const prefix = attachmentPrefix(
    args.block.type === 'image' ? args.block.imageId : args.block.fileId
  );
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const candidate = path.join(attachmentsRoot, name);
    const matched = await openVerifiedRegularAttachment(candidate, async ({ size, readSha256 }) => {
      if (size !== args.block.sizeBytes) return false;
      return (
        args.block.type === 'image' || (await readSha256()) === args.block.sha256.toLowerCase()
      );
    });
    if (matched) return path.join(ATTACHMENTS_DIR_RELATIVE, name);
  }
  return undefined;
};

/**
 * Resolves attachments from the triggering user turn of a coordinator session
 * so delegated child conversations receive the user's images and files
 * automatically without relying on the model to transcribe attachment paths.
 */
export async function resolveTurnInheritedAttachments(args: {
  sourceTurn: AttachmentHistoryTurn | undefined;
  cwd: string;
  containWithin?: string;
  workspaceId: WorkspaceId;
  callerSessionId: SessionId;
  targetSessionId: SessionId;
  sourceMachineId: MachineId;
  targetMachineId?: MachineId;
  relay?: SessionAttachmentTransfer;
}): Promise<SessionInputAttachment[]> {
  if (!args.sourceTurn || args.sourceTurn.role !== 'user') return [];
  const rawBlocks = collectTurnAttachmentBlocks(args.sourceTurn, args.callerSessionId);
  if (rawBlocks.length === 0) return [];

  const deduped: SessionInputAttachment[] = [];
  const seen = new Set<string>();
  for (const block of rawBlocks) {
    const key = attachmentBlockKey(block);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(block);
    if (deduped.length >= SESSION_FILE_MAX_COUNT) break;
  }

  const resolved = new Map<number, SessionInputAttachment>();
  const uploadEntries: Array<{ index: number; input: string }> = [];

  for (const [index, block] of deduped.entries()) {
    if (isBlockTransportCompatible(block, args.targetMachineId)) {
      resolved.set(index, block);
      continue;
    }
    if (args.relay) {
      const materializedRelativePath = await findMaterializedAttachmentPath({
        block,
        containWithin: args.containWithin ?? args.cwd,
      });
      if (materializedRelativePath) {
        uploadEntries.push({ index, input: materializedRelativePath });
      }
    }
  }

  await uploadPendingAttachments({
    uploadEntries,
    resolved,
    cwd: args.cwd,
    workspaceId: args.workspaceId,
    targetSessionId: args.targetSessionId,
    sourceMachineId: args.sourceMachineId,
    targetMachineId: args.targetMachineId,
    relay: args.relay,
  });

  return deduped.flatMap((_, index) => {
    const entry = resolved.get(index);
    return entry ? [entry] : [];
  });
}

const tryReuseMaterializedPath = async (args: {
  input: string;
  containWithin: string;
  callerSessionId: SessionId;
  callerHistory: readonly AttachmentHistoryTurn[];
  targetMachineId?: MachineId;
}): Promise<SessionInputAttachment | undefined> => {
  let absolutePath: string;
  let realContainWithin: string;
  try {
    const candidate = path.isAbsolute(args.input)
      ? path.resolve(args.input)
      : path.resolve(args.containWithin, args.input);
    absolutePath = await fs.realpath(candidate);
    realContainWithin = await fs.realpath(args.containWithin);
  } catch {
    return undefined;
  }
  const attachmentsRoot = path.join(realContainWithin, ATTACHMENTS_DIR_RELATIVE);
  const relative = path.relative(attachmentsRoot, absolutePath);
  if (
    !relative ||
    relative.startsWith('..') ||
    path.isAbsolute(relative) ||
    relative.includes(path.sep)
  ) {
    return undefined;
  }

  return await openVerifiedRegularAttachment(absolutePath, async ({ size, readSha256 }) => {
    for (let turnIndex = args.callerHistory.length - 1; turnIndex >= 0; turnIndex -= 1) {
      const turn = args.callerHistory[turnIndex];
      if (!turn) continue;
      const blocks = collectTurnAttachmentBlocks(turn, args.callerSessionId);
      for (let blockIndex = blocks.length - 1; blockIndex >= 0; blockIndex -= 1) {
        const block = blocks[blockIndex];
        if (!block || !isBlockTransportCompatible(block, args.targetMachineId)) continue;
        const id = block.type === 'file' ? block.fileId : block.imageId;
        if (!relative.startsWith(attachmentPrefix(id)) || block.sizeBytes !== size) continue;
        if (block.type === 'image' || (await readSha256()) === block.sha256.toLowerCase()) {
          return block;
        }
      }
    }
    return undefined;
  });
};

/**
 * Resolves attachment arguments using zero-copy cross-session `storageSessionId`
 * references whenever an entry refers to an attachment already stored in the
 * caller's history or in one of its delegated operation completion receipts.
 * Only genuinely new workspace file paths are snapshotted and uploaded.
 */
export async function resolveOrPrepareSessionAttachments(args: {
  inputs: readonly string[];
  cwd: string;
  containWithin?: string;
  workspaceId: WorkspaceId;
  callerSessionId: SessionId;
  targetSessionId: SessionId;
  sourceMachineId: MachineId;
  targetMachineId?: MachineId;
  relay?: SessionAttachmentTransfer;
  readCallerHistory: () => Promise<readonly AttachmentHistoryTurn[]>;
  readDelegatedTurn: (
    sessionId: SessionId,
    turnId: string
  ) => Promise<AttachmentHistoryTurn | undefined>;
}): Promise<SessionInputAttachment[]> {
  if (!args.inputs.length) return [];
  if (args.inputs.length > SESSION_FILE_MAX_COUNT) {
    throw new Error(`At most ${SESSION_FILE_MAX_COUNT} attachments are allowed`);
  }

  let cachedCallerHistory: readonly AttachmentHistoryTurn[] | undefined;
  const getCallerHistory = async () => {
    cachedCallerHistory ??= await args.readCallerHistory();
    return cachedCallerHistory;
  };

  const resolved = new Map<number, SessionInputAttachment>();
  const uploadEntries: Array<{ index: number; input: string }> = [];

  for (const [index, rawInput] of args.inputs.entries()) {
    const trimmed = rawInput.trim();
    if (!trimmed) throw new Error('Attachment path is empty');

    const ref = parseAttachmentReference(trimmed);
    if (ref) {
      const history = await getCallerHistory();
      let found: SessionInputAttachment | undefined;

      for (let turnIndex = history.length - 1; turnIndex >= 0 && !found; turnIndex -= 1) {
        const turn = history[turnIndex];
        if (!turn) continue;
        const blocks = collectTurnAttachmentBlocks(turn, args.callerSessionId);
        for (let blockIndex = blocks.length - 1; blockIndex >= 0; blockIndex -= 1) {
          const block = blocks[blockIndex];
          if (block && matchesReference(block, ref)) {
            found = block;
            break;
          }
        }
      }

      if (!found) {
        const delegated = findDelegatedAttachmentSource(history, trimmed);
        if (delegated) {
          const turn = await args.readDelegatedTurn(
            delegated.targetSessionId,
            delegated.assistantTurnId
          );
          if (turn) {
            const blocks = collectTurnAttachmentBlocks(turn, delegated.targetSessionId);
            found = blocks.find((block) => matchesReference(block, ref));
          }
        }
      }

      if (!found) {
        throw new Error(
          `Attachment reference not found in this conversation or its delegated results: ${trimmed}`
        );
      }
      if (!isBlockTransportCompatible(found, args.targetMachineId)) {
        throw new Error(
          `Local attachment ${trimmed} is stored only on machine ${found.machineId ?? 'unknown'} and cannot be forwarded to another machine before syncing`
        );
      }
      resolved.set(index, found);
      continue;
    }

    const history = await getCallerHistory();
    const reused = await tryReuseMaterializedPath({
      input: trimmed,
      containWithin: args.containWithin ?? args.cwd,
      callerSessionId: args.callerSessionId,
      callerHistory: history,
      targetMachineId: args.targetMachineId,
    });
    if (reused) {
      resolved.set(index, reused);
      continue;
    }

    uploadEntries.push({ index, input: rawInput });
  }

  await uploadPendingAttachments({
    uploadEntries,
    resolved,
    cwd: args.cwd,
    workspaceId: args.workspaceId,
    targetSessionId: args.targetSessionId,
    sourceMachineId: args.sourceMachineId,
    targetMachineId: args.targetMachineId,
    relay: args.relay,
  });

  return args.inputs.map((_, index) => {
    const entry = resolved.get(index);
    if (!entry) throw new Error(`Missing resolved attachment at index ${index}`);
    return entry;
  });
}
