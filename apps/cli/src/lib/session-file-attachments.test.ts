import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SessionAttachmentTransfer } from './session-attachment-transfer';
import { materializeACPAgentRichContent } from './acp-agent-attachments';
import type { SessionId, WorkspaceId } from '@lody/shared';

describe('SessionAttachmentTransfer.validateSessionFileUploadPath', () => {
  let root: string;
  let outside: string;
  const transfer = new SessionAttachmentTransfer('token');

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-upload-root-'));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-upload-outside-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('accepts readable regular files outside the session workspace and resolves relative paths against baseDir', async () => {
    const external = path.join(outside, 'report.md');
    fs.writeFileSync(external, '# External report\n');
    const local = path.join(root, 'notes.txt');
    fs.writeFileSync(local, 'workspace notes');

    const externalValidated = await transfer.validateSessionFileUploadPath(external, {
      baseDir: root,
    });
    expect(externalValidated).toMatchObject({
      absolutePath: path.resolve(external),
      fileName: 'report.md',
      mimeType: 'text/markdown',
      textPreview: true,
    });

    const relativeValidated = await transfer.validateSessionFileUploadPath('notes.txt', {
      baseDir: root,
    });
    expect(relativeValidated).toMatchObject({
      absolutePath: path.resolve(local),
      fileName: 'notes.txt',
      mimeType: 'text/plain',
    });
  });

  it('rejects symlinks, directories, and empty files', async () => {
    const target = path.join(outside, 'target.txt');
    fs.writeFileSync(target, 'data');
    const link = path.join(root, 'link.txt');
    fs.symlinkSync(target, link);
    const empty = path.join(root, 'empty.txt');
    fs.writeFileSync(empty, '');

    await expect(transfer.validateSessionFileUploadPath(link, { baseDir: root })).rejects.toThrow(
      /must not be a symlink/
    );
    await expect(transfer.validateSessionFileUploadPath(root)).rejects.toThrow(/not a file/);
    await expect(transfer.validateSessionFileUploadPath(empty)).rejects.toThrow(/File is empty/);
  });

  it('materializes ACP resource_link files outside the session roots without publishing host sourcePath', async () => {
    const external = path.join(outside, 'artifact.md');
    fs.writeFileSync(external, 'agent artifact');

    const blocks = await materializeACPAgentRichContent({
      workspaceId: 'ws-1' as WorkspaceId,
      sessionId: 'sess-1' as SessionId,
      notification: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'resource_link',
            uri: `file://${external}`,
            name: 'artifact.md',
          },
        },
      },
      logger: { debug: () => undefined, warn: () => undefined } as never,
      resolveSessionWorkspaceRoot: () => root,
      resolveSessionFileRoots: async () => [{ id: 'main', absolutePath: root }],
      validateSessionImageUploadPath: async (filePath) =>
        await transfer.validateSessionImageUploadPath(filePath),
      uploadSessionImageFile: async () => {
        throw new Error('Unexpected image upload');
      },
      validateSessionFileUploadPath: async (filePath, options) =>
        await transfer.validateSessionFileUploadPath(filePath, options),
      uploadValidatedSessionFile: async ({ file }) => ({
        type: 'file',
        fileId: 'file-1',
        fileName: file.fileName,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        textPreview: file.textPreview,
        transport: 'r2',
        uploadedAt: 1,
        downloadUrl: 'https://relay.invalid/file-1',
      }),
    });

    expect(blocks).toEqual([
      expect.objectContaining({
        type: 'file',
        fileId: 'file-1',
        fileName: 'artifact.md',
      }),
    ]);
    expect((blocks[0] as { sourcePath?: string }).sourcePath).toBeUndefined();
  });

  it('omits workspace sourcePath when a symlinked parent directory inside the workspace points outside', async () => {
    const escapedDir = path.join(root, 'linked-outside');
    fs.symlinkSync(outside, escapedDir, 'dir');
    const escapedFile = path.join(outside, 'escaped.md');
    fs.writeFileSync(escapedFile, 'external via symlinked parent');

    const blocks = await materializeACPAgentRichContent({
      workspaceId: 'ws-1' as WorkspaceId,
      sessionId: 'sess-1' as SessionId,
      notification: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'resource_link',
            uri: `file://${path.join(escapedDir, 'escaped.md')}`,
            name: 'escaped.md',
          },
        },
      },
      logger: { debug: () => undefined, warn: () => undefined } as never,
      resolveSessionWorkspaceRoot: () => root,
      resolveSessionFileRoots: async () => [{ id: 'main', absolutePath: root }],
      validateSessionImageUploadPath: async (filePath) =>
        await transfer.validateSessionImageUploadPath(filePath),
      uploadSessionImageFile: async () => {
        throw new Error('Unexpected image upload');
      },
      validateSessionFileUploadPath: async (filePath, options) =>
        await transfer.validateSessionFileUploadPath(filePath, options),
      uploadValidatedSessionFile: async ({ file }) => ({
        type: 'file',
        fileId: 'file-2',
        fileName: file.fileName,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        textPreview: file.textPreview,
        transport: 'r2',
        uploadedAt: 1,
        downloadUrl: 'https://relay.invalid/file-2',
      }),
    });

    expect(blocks).toEqual([
      expect.objectContaining({
        type: 'file',
        fileId: 'file-2',
        fileName: 'escaped.md',
      }),
    ]);
    expect((blocks[0] as { sourcePath?: string }).sourcePath).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a named pipe (FIFO) immediately without blocking',
    async () => {
      const fifoPath = path.join(outside, 'named.pipe');
      execFileSync('mkfifo', [fifoPath]);
      await expect(transfer.validateSessionFileUploadPath(fifoPath)).rejects.toThrow(/not a file/);
    }
  );
});
