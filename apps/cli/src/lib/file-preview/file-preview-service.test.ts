import {
  FILE_DOWNLOAD_MAX_BYTES,
  FILE_DOWNLOAD_CHUNK_BYTES,
  encodeSessionFilePath,
} from '@lody/shared';
import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { FILE_PREVIEW_V3_LIMITS, type SessionId } from '@lody/shared';
import { FilePreviewService, type FilePreviewWorkspaceResolver } from './file-preview-service';
import type { FilePreviewPathPolicyOptions } from './file-preview-path-policy';

const SESSION_ID = 'session-preview' as SessionId;

const created: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

/**
 * Does this volume treat `writtenName` and `requestedName` as the same file?
 * Probed rather than assumed: it is a property of the mount, not the OS —
 * macOS ships case-insensitive APFS by default but case-sensitive is a
 * supported format, and Linux volumes go both ways too.
 */
async function foldsSpelling(
  directory: string,
  writtenName: string,
  requestedName: string
): Promise<boolean> {
  const probeDirectory = path.join(directory, '.spelling-probe');
  await mkdir(probeDirectory, { recursive: true });
  try {
    await writeFile(path.join(probeDirectory, writtenName), 'probe');
    await readFile(path.join(probeDirectory, requestedName));
    return true;
  } catch {
    return false;
  } finally {
    await rm(probeDirectory, { recursive: true, force: true });
  }
}

function createService(args: {
  readonly workspaceRoot: string;
  readonly pathPolicy?: FilePreviewPathPolicyOptions;
  readonly limits?: Partial<typeof FILE_PREVIEW_V3_LIMITS>;
  readonly canDownloadLargeFiles?: () => Promise<boolean>;
}): FilePreviewService {
  const resolveWorkspace: FilePreviewWorkspaceResolver = async () => ({
    ok: true,
    ownerSessionId: SESSION_ID,
    workspaceRoot: args.workspaceRoot,
  });
  return new FilePreviewService({
    resolveWorkspace,
    canDownloadLargeFiles: args.canDownloadLargeFiles,
    resolveLocalWorkspace: resolveWorkspace,
    ...(args.pathPolicy === undefined ? {} : { pathPolicy: args.pathPolicy }),
    ...(args.limits === undefined ? {} : { limits: args.limits }),
  });
}

describe('FilePreviewService', () => {
  it('allows remote tmpdir and non-sensitive external reads as readonly while denying sensitive key and credential paths', async () => {
    const homeDir = await makeDir('preview-home-');
    const data = path.join(homeDir, '.lody');
    const workspaceRoot = path.join(data, 'chats', 'this-session');
    const siblingChat = path.join(data, 'chats', 'other-session');
    await mkdir(workspaceRoot, { recursive: true });
    await mkdir(siblingChat, { recursive: true });
    const scratch = await makeDir('preview-temp-');
    vi.stubEnv('LODY_DATA_DIR', data);

    const scratchArtifact = path.join(scratch, 'report.md');
    const siblingArtifact = path.join(siblingChat, 'notes.md');
    const homeArtifact = path.join(homeDir, 'Documents', 'summary.txt');
    await mkdir(path.dirname(homeArtifact), { recursive: true });
    await writeFile(scratchArtifact, '# Scratch report');
    await writeFile(siblingArtifact, '# Sibling chat output');
    await writeFile(homeArtifact, 'Summary text');

    const ownFile = path.join(workspaceRoot, 'own.txt');
    await writeFile(ownFile, 'session output');
    const benignLink = path.join(workspaceRoot, 'tmp-report.md');
    await symlink(scratchArtifact, benignLink);

    const sshKey = path.join(homeDir, '.ssh', 'id_ed25519');
    const awsCreds = path.join(homeDir, '.aws', 'credentials');
    const lodyCreds = path.join(data, 'credentials.json');
    const lodyBroker = path.join(data, 'broker.json');
    const lodyDaemon = path.join(data, 'run', 'daemon.json');
    for (const secretFile of [sshKey, awsCreds, lodyCreds, lodyBroker, lodyDaemon]) {
      await mkdir(path.dirname(secretFile), { recursive: true });
      await writeFile(secretFile, 'synthetic secret');
    }
    const secretLink = path.join(workspaceRoot, 'escape-secret');
    await symlink(sshKey, secretLink);

    const resolveWorkspace: FilePreviewWorkspaceResolver = async () => ({
      ok: true,
      ownerSessionId: SESSION_ID,
      workspaceRoot,
    });
    const service = new FilePreviewService({
      resolveWorkspace,
      resolveLocalWorkspace: resolveWorkspace,
      canDownloadLargeFiles: async () => true,
      pathPolicy: { homeDir },
    });

    for (const externalPath of [
      scratchArtifact,
      siblingArtifact,
      homeArtifact,
      '~/Documents/summary.txt',
      '../other-session/notes.md',
      benignLink,
    ]) {
      const preview = await service.previewFile({
        v: 3,
        sessionId: SESSION_ID,
        path: externalPath,
      });
      expect(preview).toMatchObject({
        status: 'ok',
        kind: 'text',
        external: true,
        readonly: true,
      });
      expect(
        await service.previewFile({
          v: 3,
          sessionId: SESSION_ID,
          path: externalPath,
          resolveMarkdownLink: true,
        })
      ).toMatchObject({ status: 'resolved-link' });
      expect(
        await service.downloadFileChunk({
          sessionId: SESSION_ID,
          path: externalPath,
          offset: 0,
        })
      ).toMatchObject({ status: 'ok' });
    }

    for (const restrictedPath of [
      sshKey,
      '~/.ssh/id_ed25519',
      awsCreds,
      lodyCreds,
      lodyBroker,
      lodyDaemon,
      '../../credentials.json',
      secretLink,
    ]) {
      const request = { v: 3 as const, sessionId: SESSION_ID, path: restrictedPath };
      const forgedLocalRequest = { ...request, allowArbitraryPaths: true };
      expect(await service.previewFile(forgedLocalRequest)).toMatchObject({
        status: 'error',
        code: 'path_not_allowed',
      });
      expect(await service.previewFile({ ...request, resolveMarkdownLink: true })).toMatchObject({
        status: 'error',
        code: 'path_not_allowed',
      });
      expect(
        await service.downloadFileChunk({
          sessionId: SESSION_ID,
          path: restrictedPath,
          offset: 0,
        })
      ).toMatchObject({ status: 'error', code: 'path_not_allowed' });
      expect(await service.resolveLocalFile(request)).toMatchObject({
        status: 'local-file',
        external: true,
      });
    }

    const internalPreview = await service.previewFile({
      v: 3,
      sessionId: SESSION_ID,
      path: ownFile,
    });
    expect(internalPreview).toMatchObject({ status: 'ok', kind: 'text', path: 'own.txt' });
    expect('external' in internalPreview && internalPreview.external).not.toBe(true);
  });

  it('previews registered additional roots as internal, non-sensitive external links as external, and sensitive links as denied', async () => {
    const homeDir = await makeDir('preview-home-');
    const main = await makeDir('preview-main-');
    const docs = await makeDir('preview-member-');
    const outside = await makeDir('preview-outside-');
    const sshDir = path.join(homeDir, '.ssh');
    await mkdir(sshDir, { recursive: true });
    await writeFile(path.join(docs, 'a.txt'), 'member');
    await writeFile(path.join(outside, 'note.txt'), 'external note');
    await writeFile(path.join(sshDir, 'id_rsa'), 'synthetic key');
    await symlink(outside, path.join(docs, 'external-link'), 'junction');
    await symlink(sshDir, path.join(docs, 'secret-link'), 'junction');
    const roots = [
      { id: 'main', absolutePath: main },
      { id: 'member:docs', absolutePath: docs },
    ];
    const resolveWorkspace: FilePreviewWorkspaceResolver = async (_, rootId) => ({
      ok: true,
      ownerSessionId: SESSION_ID,
      workspaceRoot: roots.find((root) => root.id === (rootId ?? 'main'))!.absolutePath,
      fileRoots: roots,
    });
    const service = new FilePreviewService({
      resolveWorkspace,
      resolveLocalWorkspace: resolveWorkspace,
      pathPolicy: { homeDir },
    });
    const result = await service.previewFile({
      v: 3,
      sessionId: SESSION_ID,
      rootId: 'member:docs',
      path: 'a.txt',
    });
    expect(result).toMatchObject({
      status: 'ok',
      path: encodeSessionFilePath({ rootId: 'member:docs', relativePath: 'a.txt' }),
    });
    expect('external' in result && result.external).not.toBe(true);
    expect(
      await service.previewFile({
        v: 3,
        sessionId: SESSION_ID,
        rootId: 'member:docs',
        path: 'external-link/note.txt',
      })
    ).toMatchObject({ status: 'ok', external: true, readonly: true });
    expect(
      await service.previewFile({
        v: 3,
        sessionId: SESSION_ID,
        rootId: 'member:docs',
        path: 'secret-link/id_rsa',
      })
    ).toMatchObject({ status: 'error', code: 'path_not_allowed' });
  });

  it('resolves links without reading oversized content, then previews the selected identity normally', async () => {
    const workspaceRoot = await makeDir('preview-link-');
    await writeFile(path.join(workspaceRoot, 'large.txt'), 'larger than the preview budget');
    const service = createService({ workspaceRoot, limits: { maxTextBytes: 1 } });
    const request = { v: 3 as const, sessionId: SESSION_ID, path: 'large.txt' };
    const resolution = await service.previewFile({ ...request, resolveMarkdownLink: true });
    expect(resolution).toMatchObject({
      status: 'resolved-link',
      candidates: [{ path: 'large.txt' }],
    });
    expect(await service.previewFile(request)).toMatchObject({
      status: 'error',
      code: 'too_large',
    });
  });

  it('applies the free limit to remote binary bytes, including revalidation, but not text or local IPC', async () => {
    const workspaceRoot = await makeDir('preview-budget-');
    const limit = 2 * 1024 * 1024;
    const free = createService({ workspaceRoot, canDownloadLargeFiles: async () => false });
    const paid = createService({ workspaceRoot, canDownloadLargeFiles: async () => true });
    const offline = createService({
      workspaceRoot,
      canDownloadLargeFiles: async () => {
        throw new Error('offline');
      },
    });
    const request = { v: 3 as const, sessionId: SESSION_ID, path: 'photo.png' };
    const file = path.join(workspaceRoot, request.path);
    await writeFile(file, Buffer.alloc(limit, 65));
    expect(await free.previewFile(request)).toMatchObject({
      status: 'ok',
      kind: 'binary',
      sizeBytes: limit,
    });
    await writeFile(file, Buffer.alloc(limit + 1, 65));
    const ok = await paid.previewFile(request);
    if (ok.status !== 'ok') throw new Error(ok.status);
    expect(ok).toMatchObject({ kind: 'binary', sizeBytes: limit + 1 });
    const refused = { status: 'error', code: 'too_large', sizeBytes: limit + 1, limitBytes: limit };
    expect(await free.previewFile({ ...request, knownDigest: ok.digest })).toMatchObject(refused);
    expect(await offline.previewFile(request)).toMatchObject(refused);
    expect(await free.previewFile(request, 'local-ipc')).toMatchObject({
      status: 'ok',
      kind: 'binary',
    });
    expect(await paid.previewFile({ ...request, maxBytes: limit })).toMatchObject(refused);
    const audio = { ...request, path: 'recording.MP3' };
    await writeFile(path.join(workspaceRoot, audio.path), Buffer.alloc(limit + 1, 65));
    expect(await free.previewFile(audio)).toMatchObject(refused);
    expect(await paid.previewFile(audio)).toMatchObject({
      status: 'ok',
      kind: 'binary',
      mimeType: 'audio/mpeg',
    });
    const other = { ...request, path: 'unknown.bin' };
    await writeFile(path.join(workspaceRoot, other.path), Buffer.alloc(limit + 1, 0xff));
    expect(await free.previewFile(other)).toMatchObject(refused);
    await writeFile(path.join(workspaceRoot, other.path), Buffer.alloc(limit + 1));
    expect(await free.previewFile(other)).toMatchObject(refused);
    await writeFile(path.join(workspaceRoot, other.path), 'x'.repeat(limit + 1));
    expect(await free.previewFile(other)).toMatchObject({
      status: 'ok',
      kind: 'text',
      sizeBytes: limit + 1,
    });
  });

  it('returns a PNG as base64 bytes with its image MIME type', async () => {
    const workspaceRoot = await makeDir('preview-ws-');
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00]);
    await writeFile(path.join(workspaceRoot, 'logo.png'), bytes);
    const service = createService({ workspaceRoot });

    const response = await service.previewFile({ v: 3, sessionId: SESSION_ID, path: 'logo.png' });

    expect(response).toMatchObject({
      status: 'ok',
      kind: 'binary',
      mimeType: 'image/png',
      sizeBytes: bytes.byteLength,
      readonly: true,
    });
    if (response.status !== 'ok' || response.content.encoding !== 'base64') {
      throw new Error('expected a base64 binary preview');
    }
    expect(Buffer.from(response.content.data, 'base64')).toEqual(bytes);
  });

  it('keeps SVG on the text path so it retains its source view', async () => {
    const workspaceRoot = await makeDir('preview-ws-');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';
    await writeFile(path.join(workspaceRoot, 'icon.svg'), svg);
    const service = createService({ workspaceRoot });

    const response = await service.previewFile({ v: 3, sessionId: SESSION_ID, path: 'icon.svg' });

    expect(response).toMatchObject({ status: 'ok', kind: 'text' });
    expect(response.status === 'ok' ? response.content : null).toMatchObject({
      encoding: 'utf8-plain',
      text: svg,
    });
  });

  it('reports a missing file as not found when its root is reached through a symlink', async () => {
    const realRoot = await makeDir('preview-real-');
    const linkParent = await makeDir('preview-link-');
    const linkedRoot = path.join(linkParent, 'ws-link');
    await symlink(realRoot, linkedRoot);
    const service = createService({ workspaceRoot: linkedRoot });

    const response = await service.previewFile({ v: 3, sessionId: SESSION_ID, path: 'gone.ts' });

    expect(response).toMatchObject({ status: 'error', code: 'file_not_found' });
  });

  it('still reads an existing file whose workspace root is a symlink', async () => {
    const realRoot = await makeDir('preview-real-');
    const linkParent = await makeDir('preview-link-');
    const linkedRoot = path.join(linkParent, 'ws-link');
    await symlink(realRoot, linkedRoot);
    await writeFile(path.join(realRoot, 'a.ts'), 'const a = 1;\n');
    const service = createService({ workspaceRoot: linkedRoot });

    const response = await service.previewFile({ v: 3, sessionId: SESSION_ID, path: 'a.ts' });

    expect(response).toMatchObject({ status: 'ok', kind: 'text', path: 'a.ts' });
    expect(response.status === 'ok' ? response.external : undefined).toBeUndefined();
  });

  it('returns binary bytes for a NUL-containing file whose name looks like text', async () => {
    const workspaceRoot = await makeDir('preview-ws-');
    const bytes = Buffer.from([0x41, 0x00, 0x42]);
    await writeFile(path.join(workspaceRoot, 'data.bin'), bytes);
    const service = createService({ workspaceRoot });

    const response = await service.previewFile({ v: 3, sessionId: SESSION_ID, path: 'data.bin' });

    expect(response).toMatchObject({
      status: 'ok',
      kind: 'binary',
      mimeType: 'application/octet-stream',
    });
  });

  it('resolves a local file larger than the remote budget without reading its content', async () => {
    const workspaceRoot = await makeDir('preview-ws-');
    await writeFile(
      path.join(workspaceRoot, 'huge.txt'),
      'y'.repeat(FILE_PREVIEW_V3_LIMITS.maxTextBytes + 1024)
    );
    const service = createService({ workspaceRoot });
    expect(
      await service.previewFile({ v: 3, sessionId: SESSION_ID, path: 'huge.txt' })
    ).toMatchObject({ status: 'error', code: 'too_large' });
    expect(
      await service.resolveLocalFile({ v: 3, sessionId: SESSION_ID, path: 'huge.txt' })
    ).toEqual({
      status: 'local-file',
      path: 'huge.txt',
      absolutePath: await realpath(path.join(workspaceRoot, 'huge.txt')),
      external: false,
    });
  });

  it('lets the same-machine Electron preview read an arbitrary external file as readonly', async () => {
    const workspaceRoot = await makeDir('preview-ws-');
    const outside = await makeDir('preview-outside-');
    const filePath = path.join(outside, 'notes.md');
    await writeFile(filePath, '# Local note\n');
    const service = createService({ workspaceRoot });

    const response = await service.resolveLocalFile({
      v: 3,
      sessionId: SESSION_ID,
      path: filePath,
    });

    expect(response).toMatchObject({
      status: 'local-file',
      path: await realpath(filePath),
      external: true,
    });
  });

  it('reads an external binary file in tmpdir and marks it external', async () => {
    const workspaceRoot = await makeDir('preview-ws-');
    const scratch = await makeDir('preview-scratch-');
    const filePath = path.join(scratch, 'plot.png');
    await writeFile(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
    const service = createService({ workspaceRoot });

    const response = await service.previewFile({
      v: 3,
      sessionId: SESSION_ID,
      path: filePath,
    });

    expect(response).toMatchObject({ status: 'ok', kind: 'binary', external: true });
  });

  it('rejects a `..` traversal into a sensitive path while allowing non-sensitive sibling paths', async () => {
    const homeDir = await makeDir('preview-home-');
    const workspaceRoot = path.join(homeDir, 'projects', 'app');
    const siblingDir = path.join(homeDir, 'projects', 'shared');
    const sshDir = path.join(homeDir, '.ssh');
    await mkdir(workspaceRoot, { recursive: true });
    await mkdir(siblingDir, { recursive: true });
    await mkdir(sshDir, { recursive: true });
    await writeFile(path.join(siblingDir, 'doc.md'), '# Shared doc\n');
    await writeFile(path.join(sshDir, 'id_rsa'), 'PRIVATE KEY');
    const service = createService({ workspaceRoot, pathPolicy: { homeDir } });

    expect(
      await service.previewFile({
        v: 3,
        sessionId: SESSION_ID,
        path: '../shared/doc.md',
      })
    ).toMatchObject({ status: 'ok', kind: 'text', external: true, readonly: true });

    expect(
      await service.previewFile({
        v: 3,
        sessionId: SESSION_ID,
        path: '../../.ssh/id_rsa',
      })
    ).toMatchObject({ status: 'error', code: 'path_not_allowed' });
  });

  it('reports the on-disk spelling of a name back, not the requested one', async () => {
    const workspaceRoot = await makeDir('preview-ws-');
    await writeFile(path.join(workspaceRoot, 'README.md'), '# hi\n');
    const service = createService({ workspaceRoot });

    const response = await service.previewFile({ v: 3, sessionId: SESSION_ID, path: 'readme.md' });

    expect(response).toMatchObject({ status: 'ok', path: 'README.md' });
  });

  it('opens a file whose on-disk name differs from the request by Unicode normalization', async (ctx) => {
    const workspaceRoot = await makeDir('preview-ws-');
    const composed = 'café.md'.normalize('NFC');
    const decomposed = 'café.md'.normalize('NFD');
    await mkdir(path.join(workspaceRoot, 'docs'), { recursive: true });
    await writeFile(path.join(workspaceRoot, 'docs', decomposed), 'bonjour\n');
    if (await foldsSpelling(workspaceRoot, decomposed, composed)) {
      ctx.skip();
    }
    const service = createService({ workspaceRoot });

    const response = await service.previewFile({
      v: 3,
      sessionId: SESSION_ID,
      path: `docs/${composed}`,
    });

    expect(response).toMatchObject({ status: 'ok', kind: 'text' });
  });

  it('opens a file whose real name starts with a space instead of trimming it away', async () => {
    const workspaceRoot = await makeDir('preview-ws-');
    await writeFile(path.join(workspaceRoot, ' notes.md'), 'kept\n');
    const service = createService({ workspaceRoot });

    const response = await service.previewFile({ v: 3, sessionId: SESSION_ID, path: ' notes.md' });

    expect(response).toMatchObject({ status: 'ok', path: ' notes.md', kind: 'text' });
  });

  it('does not let a differently-cased request follow a symlink into a sensitive path', async () => {
    const homeDir = await makeDir('preview-home-');
    const workspaceRoot = await makeDir('preview-ws-');
    const sshDir = path.join(homeDir, '.ssh');
    await mkdir(sshDir, { recursive: true });
    await writeFile(path.join(sshDir, 'id_rsa'), 'PRIVATE KEY');
    await symlink(sshDir, path.join(workspaceRoot, 'link'));
    const service = createService({ workspaceRoot, pathPolicy: { homeDir } });

    const response = await service.previewFile({
      v: 3,
      sessionId: SESSION_ID,
      path: 'LINK/id_rsa',
    });

    expect(response).toMatchObject({ status: 'error', code: 'path_not_allowed' });
  });

  it('does not turn not-found vs not-allowed into an existence probe for sensitive paths', async () => {
    const homeDir = await makeDir('preview-home-');
    const workspaceRoot = await makeDir('preview-ws-');
    const sshDir = path.join(homeDir, '.ssh');
    await mkdir(sshDir, { recursive: true });
    await writeFile(path.join(sshDir, 'exists_key'), 'SECRET');
    const service = createService({ workspaceRoot, pathPolicy: { homeDir } });

    const probe = async (name: string) =>
      await service.previewFile({
        v: 3,
        sessionId: SESSION_ID,
        path: ` ${path.join(sshDir, name)}`,
      });

    expect(await probe('exists_key')).toMatchObject({ code: 'path_not_allowed' });
    expect(await probe('never_existed_key')).toMatchObject({ code: 'path_not_allowed' });
  });
});

describe('paid file downloads', () => {
  it('reads exact binary ranges without widening preview limits', async () => {
    const workspaceRoot = await makeDir('download-');
    const bytes = Buffer.alloc(FILE_PREVIEW_V3_LIMITS.maxBinaryBytes + 1, 0xff);
    await writeFile(path.join(workspaceRoot, 'asset.bin'), bytes);
    const service = createService({ workspaceRoot, canDownloadLargeFiles: async () => true });
    expect(
      await service.previewFile({ v: 3, sessionId: SESSION_ID, path: 'asset.bin' })
    ).toMatchObject({ status: 'error', code: 'too_large' });
    const chunks: Buffer[] = [];
    let revision: string | undefined;
    for (let offset = 0; offset < bytes.length; offset += FILE_DOWNLOAD_CHUNK_BYTES) {
      const result = await service.downloadFileChunk({
        sessionId: SESSION_ID,
        path: 'asset.bin',
        offset,
        revision,
      });
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') throw new Error(result.code);
      revision = result.revision;
      chunks.push(Buffer.from(result.data, 'base64'));
    }
    expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
  });

  it('accepts exactly 100 MiB and refuses one byte more', async () => {
    const workspaceRoot = await makeDir('download-boundary-');
    const file = await open(path.join(workspaceRoot, 'large.bin'), 'w');
    const service = createService({ workspaceRoot, canDownloadLargeFiles: async () => true });
    try {
      await file.truncate(FILE_DOWNLOAD_MAX_BYTES);
      const first = await service.downloadFileChunk({
        sessionId: SESSION_ID,
        path: 'large.bin',
        offset: 0,
      });
      expect(first).toMatchObject({ status: 'ok', sizeBytes: FILE_DOWNLOAD_MAX_BYTES });
      if (first.status !== 'ok') throw new Error(first.code);
      expect(
        await service.downloadFileChunk({
          sessionId: SESSION_ID,
          path: 'large.bin',
          offset: FILE_DOWNLOAD_MAX_BYTES - FILE_DOWNLOAD_CHUNK_BYTES,
          revision: first.revision,
        })
      ).toMatchObject({ status: 'ok' });
      await file.truncate(FILE_DOWNLOAD_MAX_BYTES + 1);
      expect(
        await service.downloadFileChunk({ sessionId: SESSION_ID, path: 'large.bin', offset: 0 })
      ).toEqual({ status: 'error', code: 'too_large' });
    } finally {
      await file.close();
    }
  });

  it('refuses unpaid, unavailable billing and a changed file between chunks', async () => {
    const workspaceRoot = await makeDir('download-policy-');
    const filename = path.join(workspaceRoot, 'a.bin');
    await writeFile(filename, Buffer.alloc(FILE_DOWNLOAD_CHUNK_BYTES + 4));
    const request = { sessionId: SESSION_ID, path: 'a.bin', offset: 0 };
    expect(await createService({ workspaceRoot }).downloadFileChunk(request)).toEqual({
      status: 'error',
      code: 'paid_plan_required',
    });
    expect(
      await createService({
        workspaceRoot,
        canDownloadLargeFiles: async () => false,
      }).downloadFileChunk(request)
    ).toEqual({ status: 'error', code: 'paid_plan_required' });
    expect(
      await createService({
        workspaceRoot,
        canDownloadLargeFiles: async () => {
          throw new Error('offline');
        },
      }).downloadFileChunk(request)
    ).toEqual({ status: 'error', code: 'transient_io' });
    const service = createService({ workspaceRoot, canDownloadLargeFiles: async () => true });
    const first = await service.downloadFileChunk(request);
    if (first.status !== 'ok') throw new Error(first.code);
    await writeFile(filename, 'changed');
    expect(
      await service.downloadFileChunk({
        ...request,
        offset: FILE_DOWNLOAD_CHUNK_BYTES,
        revision: first.revision,
      })
    ).toEqual({ status: 'error', code: 'file_changed' });
  });

  it('blocks sensitive-path symlink escapes and requires a revision for subsequent ranges', async () => {
    const homeDir = await makeDir('download-home-');
    const workspaceRoot = await makeDir('download-inside-');
    const sshDir = path.join(homeDir, '.ssh');
    await mkdir(sshDir, { recursive: true });
    await writeFile(path.join(sshDir, 'id_rsa'), 'secret');
    await symlink(sshDir, path.join(workspaceRoot, 'escape'), 'junction');
    const service = createService({
      workspaceRoot,
      pathPolicy: { homeDir },
      canDownloadLargeFiles: async () => true,
    });
    expect(
      await service.downloadFileChunk({
        sessionId: SESSION_ID,
        path: 'escape/id_rsa',
        offset: 0,
      })
    ).toEqual({ status: 'error', code: 'path_not_allowed' });
    expect(
      await service.downloadFileChunk({ sessionId: SESSION_ID, path: 'a.bin', offset: 1 })
    ).toEqual({ status: 'error', code: 'invalid_path' });
  });
});
