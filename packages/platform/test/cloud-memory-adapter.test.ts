import { describe, expect, it } from 'vitest';
import { CloudMemoryHttpError } from '@lody/cloud-api';
import { MEMORY_FILE_MAX_BYTES, type WorkspaceId } from '@lody/shared';
import { createCloudFsMemoryStoragePort } from '../src/memory/cloud-memory-adapter';

const WORKSPACE_ID = 'ws-cloudfs-unit' as WorkspaceId;
const OWNER_USER_ID = 'user-owner';

interface MockUpload {
  path: string;
  totalSize: number;
  expectedRevision?: number;
  partSize: number;
  parts: Map<number, { data: Uint8Array; etag: string }>;
}

/**
 * Pure in-memory `fetch` harness simulating the Lody CloudFS control plane and
 * proxy boundary (`/v1/fs/*` + `/v2/uploads/*` including server-relayed part PUTs)
 * with zero network sockets or wall-clock sleeps.
 */
function createInMemoryCloudFsHarness() {
  const files = new Map<string, { content: string; revision: number; mtime: number }>();
  const uploads = new Map<string, MockUpload>();
  const abortedUploads: string[] = [];
  const tokenRequests: Array<Record<string, unknown>> = [];
  const proxyRequests: Array<{ readonly method: string; readonly suffix: string }> = [];
  const externalOrigins: string[] = [];
  let uploadSeq = 0;

  const knobs = {
    endpointOverride: 'https://aws-us-east-1.drive9.ai',
    provisioned: false,
    includeGetRevision: false,
    omitHeadRevision: false,
    omitPutRevisionOnce: false,
    failPartStatus: 0,
    failCompleteStatus: 0,
    failHistoryRename: false,
    failRollbackRename: false,
    failNextHeadPut: false,
    mutateOnceDuringGet: null as {
      path: string;
      nextContent: string;
      skipFirst?: number;
    } | null,
    onBeforePut: null as ((absPath: string, body: string) => Promise<void>) | null,
  };

  const jsonResp = (status: number, body: unknown, headers?: Record<string, string>) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
    });

  const runFetch: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    const method = (init?.method ?? 'GET').toUpperCase();
    const reqHeaders = new Headers(init?.headers);

    if (url.origin !== 'http://[::1]:8787') {
      externalOrigins.push(url.origin);
      return jsonResp(403, { error: 'unexpected external origin fetch' });
    }
    if (reqHeaders.get('authorization') !== 'Bearer lody-tok') {
      return jsonResp(401, { error: 'unauthorized' });
    }

    // 1. Control plane `/status` and `/token`.
    if (url.pathname.endsWith('/cloudfs/status')) {
      return jsonResp(200, {
        available: true,
        provisioned: knobs.provisioned,
        region: 'aws-us-east-1',
        ...(knobs.provisioned ? { endpoint: knobs.endpointOverride } : {}),
      });
    }
    if (url.pathname.endsWith('/cloudfs/token')) {
      const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      tokenRequests.push(payload);
      if (payload.provision === true) {
        knobs.provisioned = true;
      }
      return jsonResp(200, {
        region: 'aws-us-east-1',
        endpoint: knobs.endpointOverride,
        token: 'd9_scoped_tok',
        expiresAtMs: Date.now() + 300_000,
      });
    }

    // 2. Proxy `/cloudfs/proxy/*`.
    const proxyIdx = url.pathname.indexOf('/cloudfs/proxy');
    if (proxyIdx === -1) return jsonResp(404, { error: 'not found' });
    const suffix = url.pathname.slice(proxyIdx + '/cloudfs/proxy'.length);
    proxyRequests.push({ method, suffix });

    if (method === 'POST' && suffix === '/v2/uploads/initiate') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        path: string;
        total_size: number;
        expected_revision?: number;
      };
      const existing = files.get(body.path);
      if (
        body.expected_revision !== undefined &&
        body.expected_revision !== (existing?.revision ?? 0)
      ) {
        return jsonResp(409, {
          error: 'revision conflict',
          server_revision: existing?.revision ?? 0,
        });
      }
      uploadSeq += 1;
      const uploadId = `up_${uploadSeq}`;
      const partSize = 32_768;
      uploads.set(uploadId, {
        path: body.path,
        totalSize: body.total_size,
        expectedRevision: body.expected_revision,
        partSize,
        parts: new Map(),
      });
      // Real managed TiDB Cloud Filesystem / Drive9 returns 202 Accepted for `/v2/uploads/initiate`.
      return jsonResp(202, {
        upload_id: uploadId,
        part_size: partSize,
        total_parts: Math.max(1, Math.ceil(body.total_size / partSize)),
      });
    }

    const v2PartMatch = /^\/v2\/uploads\/([^/]+)\/parts\/([1-9][0-9]*)$/.exec(suffix);
    if (method === 'PUT' && v2PartMatch) {
      const uploadId = decodeURIComponent(v2PartMatch[1]!);
      const partNumber = Number(v2PartMatch[2]!);
      if (knobs.failPartStatus > 0) {
        return jsonResp(knobs.failPartStatus, { error: 'relayed part upload failed' });
      }
      const upload = uploads.get(uploadId);
      if (!upload) return jsonResp(404, { error: 'upload not found' });
      const data =
        init?.body instanceof Uint8Array
          ? init.body
          : new TextEncoder().encode(String(init?.body ?? ''));
      const etag = `"etag-${uploadId}-${partNumber}"`;
      upload.parts.set(partNumber, { data: new Uint8Array(data), etag });
      return jsonResp(200, { number: partNumber, etag });
    }

    const v2Match = /^\/v2\/uploads\/([^/]+)\/(complete|abort)$/.exec(suffix);
    if (method === 'POST' && v2Match) {
      const uploadId = decodeURIComponent(v2Match[1]!);
      const action = v2Match[2]!;
      if (action === 'abort') {
        uploads.delete(uploadId);
        abortedUploads.push(uploadId);
        return jsonResp(200, { ok: true });
      }
      const upload = uploads.get(uploadId);
      if (!upload) return jsonResp(404, { error: 'upload not found' });
      if (knobs.failCompleteStatus > 0) {
        return jsonResp(knobs.failCompleteStatus, { error: 'complete failed' });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        parts: Array<{ number: number; etag: string }>;
        tags?: unknown;
      };
      // Guard: Memory tags must never be forwarded to Drive9 v2 complete as string[].
      if (Array.isArray(body.tags)) {
        return jsonResp(400, { error: 'Drive9 expects tags map, not array' });
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (const p of body.parts) {
        const stored = upload.parts.get(p.number);
        if (!stored || stored.etag !== p.etag) return jsonResp(400, { error: 'etag mismatch' });
        chunks.push(stored.data);
        total += stored.data.byteLength;
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      const existing = files.get(upload.path);
      const nextRev = (existing?.revision ?? 0) + 1;
      files.set(upload.path, {
        content: new TextDecoder().decode(merged),
        revision: nextRev,
        mtime: 1_700_000_000,
      });
      uploads.delete(uploadId);
      return jsonResp(200, { revision: nextRev }, { 'X-Dat9-Revision': String(nextRev) });
    }

    if (!suffix.startsWith('/v1/fs')) return jsonResp(404, { error: 'unknown route' });
    const rawPath = suffix.slice('/v1/fs'.length) || '/';
    const absPath =
      '/' +
      rawPath
        .split('/')
        .filter(Boolean)
        .map((seg) => decodeURIComponent(seg))
        .join('/');

    if (method === 'HEAD') {
      const file = files.get(absPath);
      if (!file) return new Response(null, { status: 404 });
      const headers: Record<string, string> = {
        'Content-Length': String(new TextEncoder().encode(file.content).byteLength),
        'X-Dat9-IsDir': 'false',
        'X-Dat9-Mtime': String(file.mtime),
      };
      if (!knobs.omitHeadRevision) headers['X-Dat9-Revision'] = String(file.revision);
      return new Response(null, { status: 200, headers });
    }

    if (method === 'GET' && url.searchParams.has('list')) {
      const prefix = absPath === '/' ? '/' : `${absPath}/`;
      const seenDirs = new Set<string>();
      const entries: Array<Record<string, unknown>> = [];
      for (const [k, v] of files.entries()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        const slash = rest.indexOf('/');
        if (slash === -1) {
          entries.push({
            name: rest,
            size: new TextEncoder().encode(v.content).byteLength,
            isDir: false,
            mtime: v.mtime,
            revision: v.revision,
          });
        } else {
          const dir = rest.slice(0, slash);
          if (!seenDirs.has(dir)) {
            seenDirs.add(dir);
            entries.push({ name: dir, size: 0, isDir: true, mtime: v.mtime });
          }
        }
      }
      return jsonResp(200, { entries, next: '' });
    }

    if (method === 'GET') {
      const file = files.get(absPath);
      if (!file) return jsonResp(404, { error: 'not found' });
      const body = file.content;
      const responseRev = file.revision;
      if (knobs.mutateOnceDuringGet && knobs.mutateOnceDuringGet.path === absPath) {
        if ((knobs.mutateOnceDuringGet.skipFirst ?? 0) > 0) {
          knobs.mutateOnceDuringGet.skipFirst = (knobs.mutateOnceDuringGet.skipFirst ?? 1) - 1;
        } else {
          files.set(absPath, {
            content: knobs.mutateOnceDuringGet.nextContent,
            revision: file.revision + 1,
            mtime: file.mtime + 1,
          });
          knobs.mutateOnceDuringGet = null;
        }
      }
      const headers: Record<string, string> = { 'Content-Type': 'text/plain' };
      if (knobs.includeGetRevision) {
        headers['X-Dat9-Revision'] = String(responseRev);
        headers['X-Dat9-Mtime'] = String(file.mtime);
      }
      return new Response(body, { status: 200, headers });
    }

    if (method === 'PUT') {
      // Guard: Memory tags/description must never be sent via Drive9 inline headers.
      if (reqHeaders.has('x-dat9-tag') || reqHeaders.has('x-dat9-description')) {
        return jsonResp(400, { error: 'unexpected Drive9 tag/description header' });
      }
      const body = String(init?.body ?? '');
      if (knobs.onBeforePut) {
        await knobs.onBeforePut(absPath, body);
      }
      if (knobs.failNextHeadPut && absPath.endsWith('/HEAD.json')) {
        knobs.failNextHeadPut = false;
        return jsonResp(500, { error: 'simulated HEAD write failure' });
      }
      if (new TextEncoder().encode(body).byteLength >= 50_000) {
        return jsonResp(400, { error: 'requires v2 upload' });
      }
      const existing = files.get(absPath);
      const expectedHeader = reqHeaders.get('x-dat9-expected-revision');
      if (expectedHeader !== null) {
        const actual = existing?.revision ?? 0;
        if (Number(expectedHeader) !== actual) {
          return jsonResp(409, { error: 'revision conflict', server_revision: actual });
        }
      }
      const nextRev = (existing?.revision ?? 0) + 1;
      files.set(absPath, { content: body, revision: nextRev, mtime: 1_700_000_000 });
      if (knobs.omitPutRevisionOnce) {
        knobs.omitPutRevisionOnce = false;
        return jsonResp(200, {});
      }
      return jsonResp(200, { revision: nextRev }, { 'X-Dat9-Revision': String(nextRev) });
    }

    if (method === 'POST' && url.searchParams.has('rename')) {
      const src = reqHeaders.get('x-dat9-rename-source') ?? '';
      if (knobs.failHistoryRename && src.startsWith('/_history/')) {
        return jsonResp(500, { error: 'history move unavailable' });
      }
      if (knobs.failRollbackRename && absPath.startsWith('/memories/private/')) {
        return jsonResp(500, { error: 'rollback failed' });
      }
      const srcPrefix = `${src}/`;
      const keys = [...files.keys()].filter((k) => k === src || k.startsWith(srcPrefix));
      if (keys.length === 0) return jsonResp(404, { error: 'missing source' });
      for (const k of keys) {
        const val = files.get(k)!;
        files.delete(k);
        files.set(`${absPath}${k.slice(src.length)}`, val);
      }
      return jsonResp(200, { ok: true });
    }

    if (method === 'DELETE') {
      const prefix = `${absPath}/`;
      if (url.searchParams.has('recursive')) {
        for (const k of [...files.keys()]) {
          if (k === absPath || k.startsWith(prefix)) files.delete(k);
        }
        return new Response(null, { status: 204 });
      }
      if (!files.has(absPath)) return jsonResp(404, { error: 'not found' });
      files.delete(absPath);
      return new Response(null, { status: 204 });
    }

    return jsonResp(404, { error: 'unhandled' });
  };

  let clock = 1_700_000_000_000;
  const port = createCloudFsMemoryStoragePort({
    apiBaseUrl: 'http://[::1]:8787',
    getBearerToken: () => 'lody-tok',
    fetch: runFetch,
    now: () => (clock += 1000),
    sleep: async () => {},
  });

  return { port, files, knobs, abortedUploads, tokenRequests, proxyRequests, externalOrigins };
}

describe('createCloudFsMemoryStoragePort', () => {
  it('enforces origin security: rejects remote HTTP and api.drive9.ai, accepts IPv6 loopback [::1], and short-circuits ensureProvisioned', async () => {
    expect(() =>
      createCloudFsMemoryStoragePort({
        apiBaseUrl: 'http://remote.example.com',
        getBearerToken: () => 'tok',
      })
    ).toThrow(CloudMemoryHttpError);

    const h = createInMemoryCloudFsHarness();
    h.knobs.endpointOverride = 'https://api.drive9.ai';
    await expect(h.port.ensureProvisioned(WORKSPACE_ID)).rejects.toMatchObject({
      code: 'unavailable',
    });

    h.knobs.provisioned = false;
    h.knobs.endpointOverride = 'https://aws-us-east-1.drive9.ai';
    const status = await h.port.ensureProvisioned(WORKSPACE_ID);
    expect(status).toEqual({
      available: true,
      provisioned: true,
      region: 'aws-us-east-1',
      endpoint: 'https://aws-us-east-1.drive9.ai',
    });
    expect(h.tokenRequests.at(-1)).toEqual({
      provision: true,
      prefix: '/memories/shared',
      access: 'read',
    });
    const tokenCountAfterProvision = h.tokenRequests.length;
    await expect(h.port.ensureProvisioned(WORKSPACE_ID)).resolves.toEqual(status);
    expect(h.tokenRequests.length).toBe(tokenCountAfterProvision);
  });

  it('guards HEAD -> GET -> HEAD read consistency, same-file monotonic snapshot ordering, move after failed HEAD, delete(expectedRevision: 0), and strict write revisions', async () => {
    const h = createInMemoryCloudFsHarness();
    const backend = h.port.openRepo({
      workspaceId: WORKSPACE_ID,
      memoryId: 'bot-mem',
      ownerUserId: OWNER_USER_ID,
      scope: 'private',
    });

    await backend.write('MEMORY.md', '# Index\n');
    await backend.write('SOUL.md', '# v1\n');

    // Concurrent write inside the fallback HEAD -> GET -> HEAD bracket triggers retry and returns matching (content, rev).
    h.knobs.mutateOnceDuringGet = {
      path: `/memories/private/${OWNER_USER_ID}/bot-mem/SOUL.md`,
      nextContent: '# v2-raced\n',
      skipFirst: 1,
    };
    const read = await backend.read('SOUL.md');
    expect(read.content).toBe('# v2-raced\n');
    expect(read.revision).toBe(2);

    // Missing revision metadata on read OR write fails closed instead of fabricating a revision.
    h.knobs.omitHeadRevision = true;
    await expect(backend.read('SOUL.md')).rejects.toMatchObject({ code: 'unavailable' });
    h.knobs.omitHeadRevision = false;

    h.knobs.omitPutRevisionOnce = true;
    await expect(backend.write('rev-check.md', 'body')).rejects.toMatchObject({
      code: 'unavailable',
    });

    // Regression P1-1a: out-of-order same-file writes (rev 2 commits HEAD after rev 3) never regress HEAD.
    await backend.write('ordered.md', 'v1');
    let releaseRev2Head!: () => void;
    let rev2HeadReached!: () => void;
    const rev2Paused = new Promise<void>((resolve) => {
      rev2HeadReached = resolve;
    });
    const rev2Gate = new Promise<void>((resolve) => {
      releaseRev2Head = resolve;
    });
    let interceptedOnce = false;
    h.knobs.onBeforePut = async (absPath, body) => {
      if (!interceptedOnce && absPath.endsWith('/HEAD.json') && body.includes('Update ordered.md')) {
        interceptedOnce = true;
        rev2HeadReached();
        await rev2Gate;
      }
    };
    const writeA = backend.write('ordered.md', 'A-rev2', { expectedRevision: 1 });
    await rev2Paused;
    h.knobs.onBeforePut = null;
    await backend.write('ordered.md', 'B-rev3', { expectedRevision: 2 });
    releaseRev2Head();
    await writeA;

    const latestAfterRace = (await backend.listHistory({ limit: 1 }))[0]!;
    await backend.revertCommit(latestAfterRace.sha);
    expect((await backend.read('ordered.md')).content).toBe('B-rev3');

    // Regression P1-1b: move after a failed HEAD write hashes live moved content (V2), not stale HEAD blob (V1).
    await backend.write('moved.md', 'V1');
    h.knobs.failNextHeadPut = true;
    await expect(backend.write('moved.md', 'V2')).rejects.toMatchObject({ code: 'unavailable' });
    await backend.move('moved.md', 'moved-new.md');
    const latestAfterMove = (await backend.listHistory({ limit: 1 }))[0]!;
    await backend.revertCommit(latestAfterMove.sha);
    expect((await backend.read('moved-new.md')).content).toBe('V2');

    // Concurrent distinct-file writes preserve BOTH files in HEAD.json tree and full-repo restore keeps both.
    await Promise.all([backend.write('a.md', 'alpha\n'), backend.write('b.md', 'beta\n')]);
    const history = await backend.listHistory();
    await backend.revertCommit(history[0]!.sha);
    expect((await backend.read('a.md')).content).toBe('alpha\n');
    expect((await backend.read('b.md')).content).toBe('beta\n');

    // Delete with expectedRevision: 0 fails closed with conflict.
    await expect(backend.delete('a.md', { expectedRevision: 0 })).rejects.toMatchObject({
      code: 'conflict',
    });

    // Single-file revertCommit enforces MEMORY_FILE_MAX_BYTES on snapshot blobs.
    const headRaw = JSON.parse(
      h.files.get(`/_history/memories/private/${OWNER_USER_ID}/bot-mem/HEAD.json`)!.content
    ) as { headSha: string; tree: Record<string, string> };
    const blobHash = headRaw.tree['a.md']!;
    h.files.set(`/_history/memories/private/${OWNER_USER_ID}/bot-mem/blobs/${blobHash}`, {
      content: 'Z'.repeat(MEMORY_FILE_MAX_BYTES + 1),
      revision: 1,
      mtime: 1_700_000_000,
    });
    await expect(backend.revertCommit(headRaw.headSha, { path: 'a.md' })).rejects.toMatchObject({
      code: 'payload_too_large',
    });
  });

  it('relays >= 50KB multipart uploads strictly through the workspace proxy (CSP/CORS safe), stores UTF-8 tags/description in HEAD.json, and aborts cleanly', async () => {
    const h = createInMemoryCloudFsHarness();
    h.knobs.includeGetRevision = true;
    const backend = h.port.openRepo({
      workspaceId: WORKSPACE_ID,
      memoryId: 'large-mem',
      ownerUserId: OWNER_USER_ID,
      scope: 'private',
    });

    // Small file with UTF-8 Chinese description & string[] tags succeeds and round-trips through read + move.
    await backend.write('note.md', '小文件\n', {
      tags: ['project', 'decision'],
      description: '项目决策记录',
    });
    const smallRead = await backend.read('note.md');
    expect(smallRead.tags).toEqual(['project', 'decision']);
    expect(smallRead.description).toBe('项目决策记录');

    await backend.move('note.md', 'note-moved.md');
    const movedRead = await backend.read('note-moved.md');
    expect(movedRead.tags).toEqual(['project', 'decision']);
    expect(movedRead.description).toBe('项目决策记录');

    // Large write (>= 50KB) with tags & Chinese description relays via `/v2/uploads/:id/parts/:n` (0 external origins).
    const big = `# Big\n${'L'.repeat(64_000)}\n`;
    await backend.write('big.md', big, {
      tags: ['arch', 'spec'],
      description: '大文件设计说明',
    });
    const bigRead = await backend.read('big.md');
    expect(bigRead.content).toBe(big);
    expect(bigRead.tags).toEqual(['arch', 'spec']);
    expect(bigRead.description).toBe('大文件设计说明');
    expect(h.externalOrigins).toEqual([]);
    expect(
      h.proxyRequests.some((req) => req.method === 'PUT' && req.suffix.includes('/parts/1'))
    ).toBe(true);

    // Failed relayed part PUT aborts server upload.
    h.knobs.failPartStatus = 502;
    const abortsBefore = h.abortedUploads.length;
    await expect(backend.write('fail-part.md', 'X'.repeat(60_000))).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(h.abortedUploads.length).toBe(abortsBefore + 1);
    h.knobs.failPartStatus = 0;

    // 5xx on `/complete` must NOT abort an upload that may already have finalized server-side.
    h.knobs.failCompleteStatus = 503;
    const abortsBeforeComplete = h.abortedUploads.length;
    await expect(backend.write('ambiguous-complete.md', 'Y'.repeat(60_000))).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(h.abortedUploads.length).toBe(abortsBeforeComplete);
  });

  it('surfaces both primary and rollback failures when moveRepoScope cannot compensate history failure', async () => {
    const h = createInMemoryCloudFsHarness();
    const backend = h.port.openRepo({
      workspaceId: WORKSPACE_ID,
      memoryId: 'scope-mem',
      ownerUserId: OWNER_USER_ID,
      scope: 'private',
    });
    await backend.write('MEMORY.md', '# Index\n');

    h.knobs.failHistoryRename = true;
    h.knobs.failRollbackRename = true;
    await expect(
      h.port.moveRepoScope({
        workspaceId: WORKSPACE_ID,
        memoryId: 'scope-mem',
        ownerUserId: OWNER_USER_ID,
        fromScope: 'private',
        toScope: 'shared',
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof CloudMemoryHttpError &&
        err.code === 'unavailable' &&
        err.message.includes('history move unavailable') &&
        err.message.includes('rollback failed')
    );
  });

  it('uses 1-RTT GET-first reads, 1-RTT inline HEAD.json history (with fallback beyond 30), single-snapshot writeBatch, and O(1) revert', async () => {
    const h = createInMemoryCloudFsHarness();
    h.knobs.includeGetRevision = true;
    const backend = h.port.openRepo({
      workspaceId: WORKSPACE_ID,
      memoryId: 'fast-mem',
      ownerUserId: OWNER_USER_ID,
      scope: 'private',
    });

    const batchResults = await backend.writeBatch!(
      [
        { path: 'MEMORY.md', content: '# Index\n' },
        { path: 'a.md', content: 'shared-body\n', tags: ['t1'], description: '中文描述' },
        { path: 'b.md', content: 'shared-body\n' },
      ],
      { snapshotMessage: 'Initialize fast repo' }
    );
    expect(batchResults).toHaveLength(3);
    const blobKeys = [...h.files.keys()].filter((k) => k.includes('/blobs/'));
    expect(blobKeys).toHaveLength(2);

    // GET-first read issues 0 HEAD requests (concurrently fetches file + HEAD.json for metadata).
    h.proxyRequests.length = 0;
    const fastRead = await backend.read('a.md');
    expect(fastRead.content).toBe('shared-body\n');
    expect(fastRead.revision).toBe(1);
    expect(fastRead.tags).toEqual(['t1']);
    expect(fastRead.description).toBe('中文描述');
    expect(h.proxyRequests.some((req) => req.method === 'HEAD')).toBe(false);

    // listHistory serves from HEAD.json inline recentCommits in 1 RTT (0 commit-file GETs).
    h.proxyRequests.length = 0;
    const history = await backend.listHistory({ limit: 10 });
    expect(history).toHaveLength(1);
    expect(history[0]!.message).toBe('Initialize fast repo');
    expect(h.proxyRequests).toEqual([
      {
        method: 'GET',
        suffix: `/v1/fs/_history/memories/private/${OWNER_USER_ID}/fast-mem/HEAD.json`,
      },
    ]);

    // History depth > 30 resolves seamlessly by walking commit files past the inline window.
    for (let i = 0; i < 31; i += 1) {
      await backend.write('counter.md', `v${i}\n`);
    }
    const deepHistory = await backend.listHistory({ limit: 35 });
    expect(deepHistory).toHaveLength(32);
    expect(deepHistory.at(-1)!.message).toBe('Initialize fast repo');

    // O(1) direct revertCommit restores the oldest commit directly without walking the chain.
    const oldestSha = deepHistory.at(-1)!.sha;
    h.proxyRequests.length = 0;
    await backend.revertCommit(oldestSha);
    const commitGets = h.proxyRequests.filter(
      (req) => req.method === 'GET' && req.suffix.includes('/commits/')
    );
    expect(commitGets).toHaveLength(1);
    expect((await backend.read('b.md')).content).toBe('shared-body\n');
  });
});
