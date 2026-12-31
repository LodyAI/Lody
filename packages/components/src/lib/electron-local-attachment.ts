import type { AllowedSessionImageMimeType, SessionInputBlock } from '@lody/shared';
import { getIpcServices } from './electron-ipc-client';
import { throwIfSendAborted } from './session-send-resources';

/**
 * Discriminated local-attachment handoff payload: compressed/generated image
 * bytes forbid `localSourcePath` at the type level so Electron can never bypass
 * compression by reading the original uncompressed file from disk.
 */
export type ElectronLocalAttachmentDraft =
  | {
      kind: 'image';
      localImageId: string;
      name: string;
      mimeType: AllowedSessionImageMimeType;
      source: Blob;
      localSourcePath?: undefined;
    }
  | {
      kind: 'image';
      localImageId: string;
      name: string;
      mimeType: AllowedSessionImageMimeType;
      localSourcePath: string;
      source?: Blob;
    }
  | {
      kind: 'file';
      name: string;
      mimeType: string;
      source: Blob;
      localSourcePath?: undefined;
    }
  | {
      kind: 'file';
      name: string;
      mimeType: string;
      localSourcePath: string;
      source: Blob;
    };

type PrepareLocalAttachmentArgs = {
  workspaceId: string;
  sessionId: string;
  machineId: string;
  attachment: ElectronLocalAttachmentDraft;
  signal: AbortSignal;
};

/** Native images and files share source ownership and cancellation; the host prepares durable paths. */
export async function prepareElectronLocalAttachment(
  args: PrepareLocalAttachmentArgs
): Promise<SessionInputBlock> {
  throwIfSendAborted(args.signal);
  const { attachment } = args;
  if (attachment.kind === 'file' && attachment.localSourcePath) {
    return {
      type: 'local_attachment',
      machineId: args.machineId,
      path: attachment.localSourcePath,
      kind: 'file',
      fileName: attachment.name,
      mimeType: attachment.mimeType || 'application/octet-stream',
      sizeBytes: attachment.source.size,
    };
  }
  const ipc = getIpcServices();
  if (!ipc) throw new Error('Local attachment capability is unavailable');
  const payload = {
    workspaceId: args.workspaceId,
    sessionId: args.sessionId,
    machineId: args.machineId,
    fileName: attachment.name,
    mimeType: attachment.mimeType || 'application/octet-stream',
  };
  if (attachment.kind === 'image') {
    const source =
      attachment.localSourcePath !== undefined
        ? { path: attachment.localSourcePath }
        : { bytes: await attachment.source.arrayBuffer() };
    throwIfSendAborted(args.signal);
    const result = await ipc.localProjects.prepareLocalImage({
      ...payload,
      source,
      imageId: attachment.localImageId,
    });
    throwIfSendAborted(args.signal);
    if (!result.ok) throw new Error(result.error);
    return { type: 'image', ...result.image };
  }
  const bytes = await attachment.source.arrayBuffer();
  throwIfSendAborted(args.signal);
  const result = await ipc.localProjects.prepareLocalAttachment({
    ...payload,
    source: { bytes },
    kind: attachment.kind,
  });
  throwIfSendAborted(args.signal);
  if (!result.ok) throw new Error(result.error);
  return result.attachment;
}
