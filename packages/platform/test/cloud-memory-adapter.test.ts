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
 * Pure in-memory `fetch` harness simulating the Lody CloudFS control plane,
 * proxy boundary, Drive9 `/v1/fs/*` + `/v2/uploads/*`, and presigned S3 PUTs
 * with zero network sockets or wall-clock sleeps.
 */
function createInMemoryCloudFsHarness() {
  const files = new Map<string, { content: string; revision: number; mtime: number }>();
  const uploads = new Map<string, MockUpload>();
  const abortedUploads: string[] = [];
  const tokenRequests: Array<Record<string, unknown>> = [];
  const presignedAuthHeaders: Array<string | null> = [];
  const proxyRequests: Array<{ readonly method: string; readonly suffix: string }> = [];
  let uploadSeq = 0;

  const knobs = {
    endpointOverride: 'https://aws-us-east-1.drive9.ai',
    provisioned: false,
    includeGetRevision: false,
    omitHeadRevision: false,
    return202OnInlinePut: false,
    failPresignedPutStatus: 0,
    expirePresignedPutOnce: false,
    failCompleteStatus: 0,
    failHistoryRename: false,
    failRollbackRename: false,
    mutateOnceDuringGet: null as {
      path: string;
      nextContent: string;
      skipFirst?: number;
    } | null,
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

    // 1. Simulated S3 presigned part PUT (external origin, must NEVER receive Lody auth).
    if (url.origin === 'https://s3.example.test') {
      presignedAuthHeaders.push(reqHeaders.get('authorization'));
      if (knobs.expirePresignedPutOnce && url.searchParams.get('fresh') !== '1') {
        knobs.expirePresignedPutOnce = false;
        return new Response('expired presigned url', { status: 403 });
      }
      if (knobs.failPresignedPutStatus > 0) {
        return new Response('s3 failure', { status: knobs.failPresignedPutStatus });
      }
      const [, , uploadId, partRaw] = url.pathname.split('/');
      const upload = uploads.get(uploadId ?? '');
      const partNum = Number(partRaw);
      if (!upload || !Number.isInteger(partNum)) return new Response(null, { status: 404 });
      const data =
        init?.body instanceof Uint8Array
          ? init.body
          : new TextEncoder().encode(String(init?.body ?? ''));
      const etag = `"etag-${uploadId}-${partNum}"`;
      upload.parts.set(partNum, { data: new Uint8Array(data), etag });
      return new Response(null, { status: 200, headers: { ETag: etag } });
    }

    if (reqHeaders.get('authorization') !== 'Bearer lody-tok') {
      return jsonResp(401, { error: 'unauthorized' });
    }

    // 2. Control plane `/status` and `/token`.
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

    // 3. Proxy `/cloudfs/proxy/*`.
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

    const v2Match = /^\/v2\/uploads\/([^/]+)\/(presign-batch|presign|complete|abort)$/.exec(suffix);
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
      if (action === 'presign-batch') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          parts: Array<{ part_number: number }>;
        };
        return jsonResp(200, {
          parts: body.parts.map(({ part_number }) => {
            const start = (part_number - 1) * upload.partSize;
            return {
              number: part_number,
              url: `https://s3.example.test/parts/${uploadId}/${part_number}?X-Amz-Signature=SECRET_SIG`,
              size: Math.max(0, Math.min(upload.partSize, upload.totalSize - start)),
            };
          }),
        });
      }
      if (action === 'presign') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { part_number: number };
        const start = (body.part_number - 1) * upload.partSize;
        return jsonResp(200, {
          number: body.part_number,
          url: `https://s3.example.test/parts/${uploadId}/${body.part_number}?fresh=1&X-Amz-Signature=SECRET_SIG_2`,
          size: Math.max(0, Math.min(upload.partSize, upload.totalSize - start)),
        });
      }
      if (action === 'complete') {
        if (knobs.failCompleteStatus > 0) {
          return jsonResp(knobs.failCompleteStatus, { error: 'complete failed' });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          parts: Array<{ number: number; etag: string }>;
        };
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
      const body = String(init?.body ?? '');
      if (knobs.return202OnInlinePut) {
        return jsonResp(202, { status: 'use_v2_upload' });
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

  return { port, files, knobs, abortedUploads, tokenRequests, presignedAuthHeaders, proxyRequests };
}

describe('createCloudFsMemoryStoragePort', () => {
  it('enforces origin security: rejects remote HTTP and api.drive9.ai, accepts IPv6 loopback [::1]', async () => {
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
    // Subsequent ensureProvisioned short-circuits via GET /status without minting another token.
    const tokenCountAfterProvision = h.tokenRequests.length;
    await expect(h.port.ensureProvisioned(WORKSPACE_ID)).resolves.toEqual(status);
    expect(h.tokenRequests.length).toBe(tokenCountAfterProvision);
  });

  it('guards HEAD -> GET -> HEAD read consistency, concurrent HEAD.json snapshots, delete(expectedRevision: 0), and single-file revert size ceiling', async () => {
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

    // Missing revision metadata fails closed instead of fabricating revision 0.
    h.knobs.omitHeadRevision = true;
    await expect(backend.read('SOUL.md')).rejects.toMatchObject({ code: 'unavailable' });
    h.knobs.omitHeadRevision = false;

    // Concurrent writes preserve BOTH files in HEAD.json tree and full-repo restore keeps both.
    await Promise.all([backend.write('a.md', 'alpha\n'), backend.write('b.md', 'beta\n')]);
    const history = await backend.listHistory();
    await backend.revertCommit(history[0]!.sha);
    expect((await backend.read('a.md')).content).toBe('alpha\n');
    expect((await backend.read('b.md')).content).toBe('beta\n');

    // Regression: delete with expectedRevision: 0 fails closed with conflict.
    await expect(backend.delete('a.md', { expectedRevision: 0 })).rejects.toMatchObject({
      code: 'conflict',
    });

    // Regression: single-file revertCommit enforces MEMORY_FILE_MAX_BYTES on snapshot blobs.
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

  it('routes >= 50KB and 202 inline PUT through /v2/uploads/*, re-presigns 403, redacts URLs, and only aborts before uncertain 5xx complete', async () => {
    const h = createInMemoryCloudFsHarness();
    const backend = h.port.openRepo({
      workspaceId: WORKSPACE_ID,
      memoryId: 'large-mem',
      ownerUserId: OWNER_USER_ID,
      scope: 'private',
    });

    // Large write (>= 50KB) with one expired 403 presigned part -> re-presigns once and succeeds.
    h.knobs.expirePresignedPutOnce = true;
    const big = `# Big\n${'L'.repeat(64_000)}\n`;
    await backend.write('big.md', big);
    expect((await backend.read('big.md')).content).toBe(big);
    expect(h.presignedAuthHeaders.length).toBeGreaterThan(0);
    expect(h.presignedAuthHeaders.every((auth) => auth === null)).toBe(true);

    // 202 Accepted on small inline PUT transparently falls back to /v2/uploads/*.
    h.knobs.return202OnInlinePut = true;
    await backend.write('small.md', 'tiny');
    h.knobs.return202OnInlinePut = false;
    expect((await backend.read('small.md')).content).toBe('tiny');

    // Failed presigned part PUT aborts server upload and redacts presigned query signature.
    h.knobs.failPresignedPutStatus = 500;
    const abortsBefore = h.abortedUploads.length;
    await expect(backend.write('fail-part.md', 'X'.repeat(60_000))).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof CloudMemoryHttpError &&
        err.code === 'unavailable' &&
        !err.message.includes('SECRET_SIG')
    );
    expect(h.abortedUploads.length).toBe(abortsBefore + 1);
    h.knobs.failPresignedPutStatus = 0;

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

  it('uses 1-RTT GET-first reads, 1-RTT inline HEAD.json history (with fallback beyond 30), single-snapshot writeBatch, and blob-reusing move', async () => {
    const h = createInMemoryCloudFsHarness();
    h.knobs.includeGetRevision = true;
    const backend = h.port.openRepo({
      workspaceId: WORKSPACE_ID,
      memoryId: 'fast-mem',
      ownerUserId: OWNER_USER_ID,
      scope: 'private',
    });

    // 1. writeBatch writes 3 files (2 with identical content -> 1 deduplicated blob) in a single snapshot.
    const batchResults = await backend.writeBatch!(
      [
        { path: 'MEMORY.md', content: '# Index\n' },
        { path: 'a.md', content: 'shared-body\n' },
        { path: 'b.md', content: 'shared-body\n' },
      ],
      { snapshotMessage: 'Initialize fast repo' }
    );
    expect(batchResults).toHaveLength(3);
    const blobKeys = [...h.files.keys()].filter((k) => k.includes('/blobs/'));
    expect(blobKeys).toHaveLength(2);

    // 2. GET-first read takes exactly 1 GET and 0 HEAD requests when GET carries X-Dat9-Revision.
    h.proxyRequests.length = 0;
    const fastRead = await backend.read('a.md');
    expect(fastRead.content).toBe('shared-body\n');
    expect(fastRead.revision).toBe(1);
    expect(h.proxyRequests).toEqual([
      { method: 'GET', suffix: `/v1/fs/memories/private/${OWNER_USER_ID}/fast-mem/a.md` },
    ]);

    // 3. listHistory serves from HEAD.json inline recentCommits in 1 RTT (0 commit-file GETs).
    h.proxyRequests.length = 0;
    const history = await backend.listHistory({ limit: 10 });
    expect(history).toHaveLength(1);
    expect(history[0]!.message).toBe('Initialize fast repo');
    expect(h.proxyRequests).toEqual([
      { method: 'GET', suffix: `/v1/fs/_history/memories/private/${OWNER_USER_ID}/fast-mem/HEAD.json` },
    ]);

    // 4. move() reuses existing blob hash from HEAD.json without re-downloading or re-uploading content.
    h.proxyRequests.length = 0;
    await backend.move('b.md', 'b-moved.md');
    expect(
      h.proxyRequests.some((req) => req.method === 'GET' && req.suffix.endsWith('/b-moved.md'))
    ).toBe(false);
    expect(
      h.proxyRequests.some((req) => req.method === 'PUT' && req.suffix.includes('/blobs/'))
    ).toBe(false);

    // 5. History depth > 30 still resolves seamlessly by walking commit files past the inline window.
    for (let i = 0; i < 31; i += 1) {
      await backend.write('counter.md', `v${i}\n`);
    }
    const deepHistory = await backend.listHistory({ limit: 35 });
    expect(deepHistory).toHaveLength(33);
    expect(deepHistory.at(-1)!.message).toBe('Initialize fast repo');

    // 6. O(1) direct revertCommit restores the oldest commit directly without walking the chain.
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
