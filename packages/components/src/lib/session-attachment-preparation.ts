import i18next from 'i18next';
import { resolveAttachmentRoute } from './session-attachment-routing';
import {
  prepareElectronLocalAttachment,
  type ElectronLocalAttachmentDraft,
} from './electron-local-attachment';
import { isElectronRenderer } from './electron';
import { assertProtectedAttachmentReferences } from './encrypted-session-attachment';
import type { WorkspaceStreamsMode } from '@lody/shared/workspace-streams-content';
import {
  inputBlocksToHistoryItems,
  type MachineId,
  type SessionId,
  type WorkspaceId,
  type SessionInputBlock,
} from '@lody/shared';
import { formatAttachmentWorkspaceAccessError } from './attachment-workspace-access';
import { compressSessionImage } from './session-image-compression';
import { prepareSessionFile } from './session-file-preparation';
import { uploadSessionImage, validateSessionImageFile } from './session-image-upload';
import { throwIfSendAborted, type SessionSendResources } from './session-send-resources';
import { preparedDraftInput } from './session-attachment-draft';
import type { PendingSessionSend } from './session-pending-sends';
import { seedSessionImageCache } from './session-image-cache';
import { isNativeIOSAppShell } from './native-platform';

type DraftAttachmentSend = Pick<
  PendingSessionSend,
  'workspaceId' | 'sessionId' | 'entry' | 'queue' | 'attachments' | 'targetMachineId'
>;
type PreparedSend = Pick<PendingSessionSend, 'entry' | 'queue' | 'attachments'>;

/** Replace draft attachments with their ready references in the turn and queue row. */
export function finalizePreparedSend(record: DraftAttachmentSend): PreparedSend {
  const inputBlocks = preparedDraftInput(record.entry.inputConfig, record.attachments);
  const inputConfig = { ...record.entry.inputConfig, inputBlocks };
  return {
    attachments: record.attachments.map((item) => ({ ...item, source: undefined })),
    entry: { ...record.entry, items: inputBlocksToHistoryItems(inputBlocks), inputConfig },
    ...(record.queue
      ? {
          queue: {
            ...record.queue,
            acpSessionConfig: { ...(record.queue.acpSessionConfig as object), inputBlocks },
          },
        }
      : {}),
  };
}

type ResolvedAttachmentPayload =
  | { kind: 'image'; file: File; localSourcePath?: string }
  | { kind: 'file'; file: File; localSourcePath?: string };

async function resolveAttachmentPayload(
  attachment: DraftAttachmentSend['attachments'][number],
  source: Blob,
  resources: SessionSendResources,
  signal: AbortSignal
): Promise<ResolvedAttachmentPayload> {
  const sourceFile = new File([source], attachment.name, {
    type: attachment.mimeType,
    lastModified: attachment.lastModified,
  });
  if (attachment.kind !== 'image') {
    return { kind: 'file', file: sourceFile, localSourcePath: attachment.localSourcePath };
  }
  const prepared = await resources.run(
    (stepSignal) => compressSessionImage(sourceFile, { signal: stepSignal }),
    signal
  );
  throwIfSendAborted(signal);
  switch (prepared.kind) {
    case 'fallback-file':
      return { kind: 'file', file: sourceFile, localSourcePath: attachment.localSourcePath };
    case 'compressed':
      // Omit localSourcePath so Electron hands off compressed bytes rather than the disk original.
      return { kind: 'image', file: prepared.file };
    case 'kept':
      return { kind: 'image', file: prepared.file, localSourcePath: attachment.localSourcePath };
  }
}

function toElectronLocalDraft(
  resolved: ResolvedAttachmentPayload,
  localImageId: string | undefined
): ElectronLocalAttachmentDraft {
  if (resolved.kind === 'image') {
    if (!localImageId) throw new Error('Local image identifier is unavailable');
    if (resolved.localSourcePath) {
      return {
        kind: 'image',
        localImageId,
        name: resolved.file.name,
        mimeType: resolved.file.type,
        localSourcePath: resolved.localSourcePath,
        source: resolved.file,
      };
    }
    return {
      kind: 'image',
      localImageId,
      name: resolved.file.name,
      mimeType: resolved.file.type,
      source: resolved.file,
    };
  }
  if (resolved.localSourcePath) {
    return {
      kind: 'file',
      name: resolved.file.name,
      mimeType: resolved.file.type,
      localSourcePath: resolved.localSourcePath,
      source: resolved.file,
    };
  }
  return {
    kind: 'file',
    name: resolved.file.name,
    mimeType: resolved.file.type,
    source: resolved.file,
  };
}

/**
 * Prepare every unready attachment, one at a time, publishing each result
 * through `update`. Rejects after trying the rest when any item fails, so a
 * retry only transfers what failed.
 */
export async function prepareDraftAttachments(args: {
  content: WorkspaceStreamsMode;
  record: DraftAttachmentSend;
  resources: SessionSendResources;
  signal: AbortSignal;
  token(): string | null;
  attachmentToken?: () => Promise<string>;
  localMachineId(): MachineId | null;
  update(attachments: DraftAttachmentSend['attachments']): void;
}): Promise<PreparedSend> {
  let attachments = args.record.attachments;
  if (!attachments.some((attachment) => !attachment.ready))
    return finalizePreparedSend(args.record);
  throwIfSendAborted(args.signal);
  const machineId = args.record.targetMachineId ?? null;
  const route = resolveAttachmentRoute({
    content: args.content,
    native: isElectronRenderer(),
    localMachineId: args.localMachineId(),
    targetMachineId: machineId,
  });
  let failure: unknown;
  const report = (id: string, progress: number) => {
    if (args.signal.aborted) return;
    attachments = attachments.map((item) => (item.id === id ? { ...item, progress } : item));
    args.update(attachments);
  };
  // One transfer at a time per message bounds hashing memory and preserves
  // successful results; different conversations retain independent lifetimes.
  for (const attachment of attachments) {
    if (attachment.ready) continue;
    throwIfSendAborted(args.signal);
    try {
      if (!attachment.source) throw new Error('Attachment source is unavailable');
      const resolved = await resolveAttachmentPayload(
        attachment,
        attachment.source,
        args.resources,
        args.signal
      );
      let ready: SessionInputBlock;
      if (route === 'local') {
        if (args.content.mode === 'protected')
          throw new Error('Protected local attachment preparation is unavailable');
        if (resolved.kind === 'image' && !attachment.localImageId) {
          attachment.localImageId = crypto.randomUUID();
          args.update(attachments);
        }
        if (resolved.kind === 'image') {
          const validationError = validateSessionImageFile(resolved.file);
          if (validationError) throw new Error(validationError);
        }
        const localDraft = toElectronLocalDraft(resolved, attachment.localImageId);
        ready = await args.resources
          .run<SessionInputBlock>(
            (signal) =>
              prepareElectronLocalAttachment({
                workspaceId: args.record.workspaceId,
                sessionId: args.record.sessionId,
                machineId: machineId!,
                attachment: localDraft,
                signal,
              }),
            args.signal
          )
          .catch((error: unknown) => {
            throwIfSendAborted(args.signal);
            // The host's reason alone (a timeout, an unknown request) does not
            // say which step failed or what the sender can do about it.
            throw new Error(
              i18next.t('sessions.localAttachmentPrepareFailed', {
                reason: error instanceof Error ? error.message : String(error),
              }),
              { cause: error }
            );
          });
      } else if (resolved.kind === 'image') {
        const image = await args.resources.run(
          (signal) =>
            uploadSessionImage({
              content: args.content,
              accountId: args.record.entry.userId,
              workspaceId: args.record.workspaceId as WorkspaceId,
              sessionId: args.record.sessionId,
              token: args.token(),
              attachmentToken: args.attachmentToken,
              file: resolved.file,
              signal,
              onProgress: (progress) => report(attachment.id, progress),
            }),
          args.signal
        );
        ready = { type: 'image', ...image };
      } else {
        ready = await prepareSessionFile(args.resources, {
          content: args.content,
          accountId: args.record.entry.userId,
          workspaceId: args.record.workspaceId as WorkspaceId,
          sessionId: args.record.sessionId as SessionId,
          token: args.token(),
          attachmentToken: args.attachmentToken,
          file: resolved.file,
          signal: args.signal,
          onProgress: (progress) => report(attachment.id, progress.percent),
        });
      }
      throwIfSendAborted(args.signal);
      if (args.content.mode === 'protected') assertProtectedAttachmentReferences([ready]);
      if (ready.type === 'image') {
        try {
          await seedSessionImageCache(
            {
              workspaceId: args.record.workspaceId as WorkspaceId,
              sessionId: args.record.sessionId,
              imageId: ready.imageId,
              localImageId: ready.localImageId,
              storageSessionId: ready.storageSessionId,
              transport: ready.transport,
              machineId: ready.machineId,
            },
            resolved.file,
            isNativeIOSAppShell(),
            args.signal
          );
        } catch (error) {
          // A preview cache failure cannot turn an accepted upload into a retry.
          console.warn('Uploaded image preview cache unavailable', error);
        }
        throwIfSendAborted(args.signal);
      }
      attachments = attachments.map((item) =>
        item.id === attachment.id ? { ...item, ready, error: undefined, progress: 100 } : item
      );
      args.update(attachments);
    } catch (error) {
      throwIfSendAborted(args.signal);
      failure = error;
      attachments = attachments.map((item) =>
        item.id === attachment.id
          ? {
              ...item,
              error:
                formatAttachmentWorkspaceAccessError(error) ??
                (error instanceof Error ? error.message : 'Attachment preparation failed'),
              progress: 0,
            }
          : item
      );
      args.update(attachments);
    }
  }
  if (failure) throw failure;
  return finalizePreparedSend({ ...args.record, attachments });
}
