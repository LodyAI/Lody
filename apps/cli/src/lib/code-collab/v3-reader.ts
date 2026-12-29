import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';

import path from 'node:path';
import type { CodeCollabDiffManifestEntry, CodeCollabDiffBlob } from '@lody/shared';
import { collabPathRestricted } from '@lody/shared/node/file-preview-path-policy';
import {
  CodeCollabV3QueryRequestSchema,
  CodeCollabV3ReadRequestSchema,
  CodeCollabV3DiffRequestSchema,
  CodeCollabV3DiffReadRequestSchema,
  CodeCollabV3RelativePathSchema,
  CodeCollabV3ErrorCodeSchema,
  CodeCollabV3CommonRoutingFieldsSchema,
  safeParseCodeCollabV3QueryResponseForRequest,
  safeParseCodeCollabV3ReadResponseForRequest,
  safeParseCodeCollabV3DiffResponseForRequest,
  safeParseCodeCollabV3DiffReadResponseForRequest,
  CODE_COLLAB_V3_MAX_TEXT_BYTES,
  CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES,
  CODE_COLLAB_V3_MAX_FILE_READ_BYTES,
  CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES,
  type CodeCollabV3QueryRequest,
  type CodeCollabV3Block,
  type CodeCollabV3DiffRequest,
  type CodeCollabV3DiffReadRequest,
  type CodeCollabV3ErrorCode,
  type CodeCollabV3RemoteMethod,
  type CodeCollabV3DiffFileDetail,
} from '@lody/shared/code-collab-v3';
import {
  CodeCollabV2Service,
  detectTextFormat,
  type CodeCollabV2WorkspaceResolver,
} from './code-collab-v2-service';
import type { CodeCollabV2DiffStore } from './code-collab-v2-diff-store';

const id = () => randomBytes(16).toString('hex');
const digest = (data: Uint8Array) => 'sha256:' + createHash('sha256').update(data).digest('hex');
const blockBytes = CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES;
const EMPTY_SHA256 = 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const BINARY_SNIFF_PREFIX_BYTES = 8192;
const fail = (code: CodeCollabV3ErrorCode): never => {
  throw Object.assign(new Error(code), { code });
};
const error = (code: CodeCollabV3ErrorCode) => ({ status: 'error' as const, code });
type Target = { ownerSessionId: string; workspaceRoot: string };
type Page = { key: string; revision: string; cursor: string; comparisonId?: string };
type Snapshot = {
  scope: string;
  source: string;
  base?: string;
  limitedReason?: string;
  entries: Map<string, CodeCollabDiffManifestEntry>;
};
type Content = {
  scope: string;
  version: string;
  bytes?: Buffer;
  rawBytes: number;
  comparisonId?: string;
  path: string;
  stamp?: string;
};
type ReadRange = { offset: number; length: number };
type Query = Exclude<CodeCollabV3QueryRequest, { kind: 'file' }>;

function blocks(item: Content & { bytes: Buffer }, range: ReadRange) {
  const totalBytes = item.bytes.length;
  if (range.offset > totalBytes) fail('range_out_of_bounds');
  const end = Math.min(totalBytes, range.offset + range.length);
  const result: CodeCollabV3Block[] = [];
  let offset = range.offset;
  // Two raw blocks plus both layers of Base64 leave room for the authenticated envelope.
  while (offset < end && result.length < 2) {
    const bytes = item.bytes.subarray(offset, Math.min(end, offset + blockBytes));
    result.push({
      version: item.version,
      offset,
      rawLength: bytes.length,
      totalBytes,
      encoding: 'raw',
      encodedLength: bytes.length,
      blockDigest: digest(bytes),
      data: bytes.toString('base64'),
    });
    offset += bytes.length;
  }
  return { blocks: result, nextOffset: offset < end ? offset : null };
}

function utf8PrefixForDetection(prefix: Buffer, hasMore: boolean): Buffer {
  if (!hasMore || prefix.length === 0) return prefix;
  let start = prefix.length - 1;
  const minStart = Math.max(0, prefix.length - 3);
  while (start > minStart && (prefix[start]! & 0xc0) === 0x80) start -= 1;
  const lead = prefix[start]!;
  if ((lead & 0xc0) === 0x80) return prefix;
  const avail = prefix.length - start;
  const expected =
    (lead & 0x80) === 0
      ? 1
      : (lead & 0xe0) === 0xc0
        ? 2
        : (lead & 0xf0) === 0xe0
          ? 3
          : (lead & 0xf8) === 0xf0
            ? 4
            : 0;
  return expected > 0 && avail < expected ? prefix.subarray(0, start) : prefix;
}

type Root = Awaited<ReturnType<typeof prepareRoot>>;
async function prepareRoot(workspaceRoot: string) {
  const root = await realpath(workspaceRoot);
  const restricted = collabPathRestricted(root);
  const allowed = (relative: string) =>
    CodeCollabV3RelativePathSchema.safeParse(relative).success &&
    !relative
      .split('/')
      .some((part) => /^\.(?:git|lody|lody-oss)[. ]*$/iu.test(part) || part.includes(':')) &&
    !restricted(path.resolve(root, relative));
  return { root, allowed };
}

async function fileStat(root: Root, relative: string) {
  if (!root.allowed(relative)) return fail('permission_denied');
  const name = path.join(root.root, relative);
  const resolved = await realpath(name);
  if (resolved !== name) return fail('permission_denied');
  const info = await lstat(name, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n) return fail('permission_denied');
  const stamp = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
  return { name, info, stamp };
}
// Deleted and historical paths may be missing. Ancestors that still exist must
// stay beneath the selected root, including for the manifest and Git base.
async function diffStamp(root: Root, relative: string) {
  if (!root.allowed(relative)) return fail('permission_denied');
  const name = path.join(root.root, relative);
  let cursor = name;
  for (;;) {
    try {
      const info = await lstat(cursor, { bigint: true });
      if (info.isSymbolicLink() || (await realpath(cursor)) !== cursor)
        return fail('permission_denied');
      if (cursor !== name) return 'absent';
      return (await fileStat(root, relative)).stamp;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT' || cursor === root.root) throw cause;
      cursor = path.dirname(cursor);
    }
  }
}

async function readFileSlice(
  root: Root,
  relative: string,
  expectedStamp: string | undefined,
  offset: number,
  length: number
) {
  const { name, info, stamp } = await fileStat(root, relative);
  if (expectedStamp !== undefined && stamp !== expectedStamp) return fail('stale');
  const totalBytes = Number(info.size);
  if (offset > totalBytes) return fail('range_out_of_bounds');
  const toRead = Math.min(length, totalBytes - offset);
  if (toRead === 0) return { bytes: Buffer.alloc(0), stamp, size: info.size };
  const fd = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await fd.stat({ bigint: true });
    if (opened.dev !== info.dev || opened.ino !== info.ino || !opened.isFile())
      return fail('stale');
    const bytes = Buffer.alloc(toRead);
    let read = 0;
    while (read < toRead) {
      const { bytesRead } = await fd.read(bytes, read, toRead - read, offset + read);
      if (!bytesRead) return fail('stale');
      read += bytesRead;
    }
    if ((await fileStat(root, relative)).stamp !== stamp) return fail('stale');
    return { bytes, stamp, size: info.size };
  } finally {
    await fd.close();
  }
}

async function loadFile(root: Root, relative: string) {
  const { name, info, stamp } = await fileStat(root, relative);
  if (info.size > BigInt(CODE_COLLAB_V3_MAX_TEXT_BYTES)) return fail('too_large');
  const fd = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await fd.stat({ bigint: true });
    if (opened.dev !== info.dev || opened.ino !== info.ino || !opened.isFile())
      return fail('stale');
    const bytes = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return fail('stale');
      offset += bytesRead;
    }
    if ((await fileStat(root, relative)).stamp !== stamp) return fail('stale');
    return { bytes, stamp };
  } finally {
    await fd.close();
  }
}

type Dependencies = {
  now: () => number;
  resolveWorkspace: CodeCollabV2WorkspaceResolver;
  diffStore?: CodeCollabV2DiffStore;
  writer?: CodeCollabV2Service;
  canDownloadLargeFiles?: () => Promise<boolean>;
};
type Reader = CodeCollabV2Service;
type CacheItem<T> = { until: number; value: T };

export class CodeCollabV3Reader {
  private readonly instance = { hostInstance: id(), capabilityGeneration: 1 };
  readonly streams = {
    ...this.instance,
    capabilities: {
      codeCollabV3StreamsBrowse: 1,
      codeCollabV3StreamsFiles: 1,
      codeCollabV3StreamsDiffList: 1,
      codeCollabV3StreamsDiff: 1,
    },
  };
  readonly local = {
    ...this.instance,
    status: 'ok' as const,
    capabilities: {
      codeCollabV3LocalBrowse: 1,
      codeCollabV3LocalFiles: 1,
      codeCollabV3LocalDiffList: 1,
      codeCollabV3LocalDiff: 1,
    },
  };
  private readonly pages = new Map<string, CacheItem<Page>>();
  private readonly comparisons = new Map<string, CacheItem<Snapshot>>();
  private readonly contents = new Map<string, CacheItem<Content>>();
  private readonly readers = new Map<string, CodeCollabV2Service>();
  private closed = false;
  constructor(private readonly deps: Dependencies) {}
  dispose() {
    this.closed = true;
    this.pages.clear();
    this.comparisons.clear();
    this.contents.clear();
    for (const reader of this.readers.values()) reader.dispose();
    this.readers.clear();
  }
  private get<T>(map: Map<string, CacheItem<T>>, key: string) {
    const entry = map.get(key);
    if (!entry || entry.until <= this.deps.now()) return fail('stale');
    return entry.value;
  }
  private put<T>(map: Map<string, CacheItem<T>>, value: T, max: number) {
    if (this.closed) return fail('unavailable');
    const key = id();
    while (map.size >= max) map.delete(map.keys().next().value!);
    map.set(key, { value, until: this.deps.now() + 600000 });
    return key;
  }
  private keep(value: Content) {
    let size = value.bytes?.length ?? 0;
    for (const entry of this.contents.values()) size += entry.value.bytes?.length ?? 0;
    for (const [key, entry] of this.contents) {
      if (size <= 64 * 1024 * 1024) break;
      size -= entry.value.bytes?.length ?? 0;
      this.contents.delete(key);
    }
    return this.put(this.contents, value, 512);
  }

  private forRoot(root: Root, sessionId: string, rootId: string, target: Target) {
    const key = JSON.stringify([root.root, sessionId, rootId, target.ownerSessionId]);
    const cached = this.readers.get(key);
    if (cached) return cached;
    const reader = new CodeCollabV2Service({
      readOnly: true,
      rootId,
      allowManifestPath: root.allowed,
      diffStore: this.deps.diffStore,
      searchCache: this.deps.writer?.getSharedSearchCache(),
      getPublishedDiffGeneration: (owner, file) =>
        this.deps.writer?.getPublishedDiffGeneration(owner, file),
      resolveWorkspace: async (requested) => {
        if (requested !== sessionId) return fail('permission_denied');
        const actual = await this.deps.resolveWorkspace(requested, { rootId });
        if (
          !actual.ok ||
          actual.ownerSessionId !== target.ownerSessionId ||
          actual.workspaceRoot !== target.workspaceRoot
        )
          return fail('permission_denied');
        return actual;
      },
    });
    if (this.readers.size >= 8) {
      const first = this.readers.keys().next().value!;
      this.readers.get(first)?.dispose();
      this.readers.delete(first);
    }
    this.readers.set(key, reader);
    return reader;
  }
  async run(
    method: CodeCollabV3RemoteMethod,
    params: unknown,
    principal: string,
    target: Target,
    options?: { readonly remote?: boolean }
  ) {
    try {
      if (this.closed || method === 'code-collab/v3-save') return error('permission_denied');
      const route = CodeCollabV3CommonRoutingFieldsSchema.parse(params);
      if (route.hostInstance !== this.instance.hostInstance || route.capabilityGeneration !== 1)
        return error('context_mismatch');
      const root = await prepareRoot(target.workspaceRoot);
      const remote = options?.remote ?? principal !== 'local';
      const scope = JSON.stringify([
        principal,
        route.sessionId,
        route.rootId,
        target.ownerSessionId,
        root.root,
      ]);
      if (this.closed) return error('unavailable');
      const reader = this.forRoot(root, route.sessionId, route.rootId, target);
      const checked = await (async () => {
        switch (method) {
          case 'code-collab/v3-query': {
            const q = CodeCollabV3QueryRequestSchema.parse(params);
            const result =
              q.kind === 'file'
                ? await this.file(q, scope, root, remote)
                : await this.list(q, scope, root, reader);
            return safeParseCodeCollabV3QueryResponseForRequest(q, result);
          }
          case 'code-collab/v3-read': {
            const r = CodeCollabV3ReadRequestSchema.parse(params);
            const item = this.get(this.contents, r.handle);
            if (item.scope !== scope || item.comparisonId) return fail('permission_denied');
            if (item.bytes) {
              if ((await fileStat(root, item.path)).stamp !== item.stamp) return fail('stale');
              return safeParseCodeCollabV3ReadResponseForRequest(r, {
                status: 'ok',
                ...blocks({ ...item, bytes: item.bytes }, r),
              });
            }
            const totalBytes = item.rawBytes;
            if (r.offset > totalBytes) return fail('range_out_of_bounds');
            const end = Math.min(totalBytes, r.offset + r.length);
            const serveLength = Math.min(end - r.offset, 2 * blockBytes);
            const { bytes: slice } = await readFileSlice(
              root,
              item.path,
              item.stamp,
              r.offset,
              serveLength
            );
            const out: CodeCollabV3Block[] = [];
            let cursor = 0;
            while (cursor < slice.length) {
              const chunk = slice.subarray(cursor, Math.min(slice.length, cursor + blockBytes));
              out.push({
                version: item.version,
                offset: r.offset + cursor,
                rawLength: chunk.length,
                totalBytes,
                encoding: 'raw',
                encodedLength: chunk.length,
                blockDigest: digest(chunk),
                data: chunk.toString('base64'),
              });
              cursor += chunk.length;
            }
            return safeParseCodeCollabV3ReadResponseForRequest(r, {
              status: 'ok',
              blocks: out,
              nextOffset: r.offset + slice.length < end ? r.offset + slice.length : null,
            });
          }
          case 'code-collab/v3-diff': {
            const q = CodeCollabV3DiffRequestSchema.parse(params);
            return safeParseCodeCollabV3DiffResponseForRequest(
              q,
              await this.diff(q, scope, root, reader)
            );
          }
          case 'code-collab/v3-diff-read': {
            const q = CodeCollabV3DiffReadRequestSchema.parse(params);
            return safeParseCodeCollabV3DiffReadResponseForRequest(
              q,
              this.diffRead(q, scope, root)
            );
          }
        }
      })();
      return !this.closed && checked.success ? checked.data : error('unavailable');
    } catch (cause) {
      const code = cause instanceof Error && 'code' in cause ? cause.code : undefined;
      if (code === 'ENOENT' || code === 'file_not_found') return error('file_not_found');
      if (code === 'invalid_path' || code === 'EACCES' || code === 'ELOOP')
        return error('permission_denied');
      const known = CodeCollabV3ErrorCodeSchema.safeParse(code);
      return error(known.success ? known.data : 'unavailable');
    }
  }
  private async assertLargeFileAllowed(chunkedReadRequested: boolean, remote: boolean) {
    if (!chunkedReadRequested) return fail('too_large');
    if (!remote) return;
    if (!this.deps.canDownloadLargeFiles) return fail('too_large');
    let allowed = false;
    try {
      allowed = await this.deps.canDownloadLargeFiles();
    } catch {
      return fail('unavailable');
    }
    if (!allowed) return fail('too_large');
  }

  private async file(
    q: Extract<CodeCollabV3QueryRequest, { kind: 'file' }>,
    scope: string,
    root: Root,
    remote: boolean
  ) {
    if (q.seekCursor) return fail('stale');
    const needDigest =
      q.requireDigest === true ||
      q.knownDigest !== undefined ||
      (q.knownKeys?.length ?? 0) > 0 ||
      q.locateLine !== undefined;
    const chunkedReadRequested = q.requireDigest === false && !needDigest;

    if (!needDigest) {
      const { info, stamp } = await fileStat(root, q.path);
      const size = info.size;
      if (size > BigInt(CODE_COLLAB_V3_MAX_FILE_READ_BYTES)) return fail('too_large');
      const rawBytes = Number(size);
      const version = createHash('sha256')
        .update(JSON.stringify([scope, q.path, stamp]))
        .digest('hex');
      if (size === 0n) {
        const handle = this.keep({ scope, rawBytes: 0, stamp, version, path: q.path });
        return {
          status: 'ok',
          file: {
            handle,
            version,
            rawBytes: 0,
            kind: 'text',
            format: { encoding: 'utf8', bom: false, eol: 'unknown' },
            digest: EMPTY_SHA256,
            blockBytes,
          },
        };
      }
      if (size > BigInt(CODE_COLLAB_V3_MAX_TEXT_BYTES)) {
        await this.assertLargeFileAllowed(chunkedReadRequested, remote);
        const handle = this.keep({ scope, rawBytes, stamp, version, path: q.path });
        return {
          status: 'ok',
          file: {
            handle,
            version,
            rawBytes,
            kind: 'binary',
            blockBytes,
          },
        };
      }
      const { bytes: prefix } = await readFileSlice(
        root,
        q.path,
        stamp,
        0,
        Math.min(rawBytes, BINARY_SNIFF_PREFIX_BYTES)
      );
      const hasMore = prefix.length < rawBytes;
      let format;
      if (!prefix.includes(0)) {
        try {
          format = detectTextFormat(utf8PrefixForDetection(prefix, hasMore));
        } catch {
          /* Invalid UTF-8 is a binary preview. */
        }
      }
      if (!format && size > BigInt(CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES)) {
        await this.assertLargeFileAllowed(chunkedReadRequested, remote);
      }
      const hash = format && !hasMore ? digest(prefix) : undefined;
      const handle = this.keep({ scope, rawBytes, stamp, version, path: q.path });
      return {
        status: 'ok',
        file: {
          handle,
          version,
          rawBytes,
          kind: format ? 'text' : 'binary',
          ...(format ? { format } : {}),
          ...(hash ? { digest: hash } : {}),
          blockBytes,
        },
      };
    }

    const { bytes, stamp } = await loadFile(root, q.path);
    let format;
    if (!bytes.includes(0)) {
      try {
        format = detectTextFormat(bytes);
      } catch {
        /* Invalid UTF-8 is a binary preview. */
      }
    }
    if (!format && bytes.length > CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES) return fail('too_large');
    const hash = digest(bytes);
    const version = createHash('sha256')
      .update(JSON.stringify([scope, q.path, stamp]))
      .digest('hex');
    if (q.locateLine !== undefined) {
      if (!format) return fail('binary_file');
      let offset = 0;
      for (let line = 1; line < q.locateLine; line++) {
        const next = bytes.indexOf(10, offset);
        if (next === -1) return { status: 'ok', version, outOfBounds: true };
        offset = next + 1;
      }
      return { status: 'ok', version, offset, line: q.locateLine };
    }
    if (q.knownDigest === hash) return { status: 'unchanged', version };
    const handle = this.keep({ scope, rawBytes: bytes.length, stamp, version, path: q.path });
    return {
      status: 'ok',
      file: {
        handle,
        version,
        rawBytes: bytes.length,
        kind: format ? 'text' : 'binary',
        format,
        digest: hash,
        blockBytes,
      },
    };
  }

  private async list(q: Query, scope: string, root: Root, reader: Reader) {
    const { cursor, limit = 64, ifRevision: _revision, ...shape } = q;
    const key = JSON.stringify([scope, shape]);
    const page = cursor ? this.get(this.pages, cursor) : undefined;
    if (page && page.key !== key) return fail('stale');
    const revision = page?.revision ?? id();
    const result = (entries: unknown[], next?: string, limited = false) => ({
      status: 'ok',
      revision,
      entries,
      consistency: 'live',
      coverage: next ? 'partial' : limited ? 'limited' : 'complete',
      ...(!next && limited ? { limitedReason: 'search_limit' } : {}),
      nextCursor: next ? this.put(this.pages, { key, cursor: next, revision }, 1024) : null,
    });
    const sessionId = q.sessionId;
    if (q.kind === 'dir') {
      if (
        q.path &&
        (!root.allowed(q.path) ||
          (await realpath(path.join(root.root, q.path))) !== path.join(root.root, q.path))
      )
        return fail('permission_denied');
      const rows = await reader.listDir({
        sessionId,
        path: q.path,
        cursor: page?.cursor,
        limit: Math.min(limit, 20),
      });
      return result(
        rows.entries.filter((row) => root.allowed(q.path ? q.path + '/' + row.name : row.name)),
        rows.nextCursor
      );
    }
    const start = Number(page?.cursor ?? 0);
    if (q.kind === 'search') {
      const rows = await reader.searchFiles({ sessionId, query: q.q, limit: 200 });
      const paths = rows.paths.filter(root.allowed);
      const end = start + Math.min(limit, 20);
      return {
        ...result(
          paths.slice(start, end).map((p, i) => ({ path: p, score: 200 - start - i })),
          end < paths.length ? String(end) : undefined,
          rows.truncated
        ),
        order: 'ranked',
        rankProfile: 'workspace',
      };
    }
    const paths = q.paths.slice(start, start + limit);
    const candidates = paths.filter(root.allowed);
    const rows = candidates.length
      ? await reader.checkPaths({ sessionId, paths: candidates })
      : { directories: [] as string[], existing: [] as string[] };
    const entries = paths.map((p, i) => ({
      index: i + start,
      kind: !root.allowed(p)
        ? 'unavailable'
        : rows.directories?.includes(p)
          ? 'dir'
          : rows.existing.includes(p)
            ? 'file'
            : 'missing',
    }));
    const end = start + paths.length;
    return result(entries, end < q.paths.length ? String(end) : undefined);
  }
  private async diff(q: CodeCollabV3DiffRequest, scope: string, root: Root, reader: Reader) {
    const source = JSON.stringify(q.source);
    const listKey = JSON.stringify([scope, source, q.focusPath]);
    const page = q.cursor ? this.get(this.pages, q.cursor) : undefined;
    if (
      page &&
      (page.key !== listKey ||
        q.path ||
        q.paths ||
        (q.comparisonId && q.comparisonId !== page.comparisonId))
    )
      return fail('stale');
    const previous = q.comparisonId ?? page?.comparisonId;
    const snapshot: Snapshot = previous
      ? this.get(this.comparisons, previous)
      : { scope, source, entries: new Map() };
    if (snapshot.scope !== scope || snapshot.source !== source) return fail('stale');
    const comparisonId = previous ?? this.put(this.comparisons, snapshot, 16);
    const sessionId = q.sessionId;
    const common = {
      sessionId,
      ...(q.source.kind === 'turn' ? { turnId: q.source.turnId } : { scope: q.source.scope }),
    };
    const manifest = async (request: {
      path?: string;
      focusPath?: string;
      limit?: number;
      cursor?: string;
    }) => {
      const rows = await reader.openDiffManifest({ ...common, ...request });
      if (rows.status !== 'ok')
        return fail(rows.reason === 'turn_unavailable' ? 'turn_unavailable' : 'unavailable');
      if (previous && rows.base !== snapshot.base) return fail('stale');
      snapshot.base = rows.base;
      return rows;
    };
    const detail = async (relative: string): Promise<CodeCollabV3DiffFileDetail> => {
      if (!root.allowed(relative)) return fail('permission_denied');
      const stamp = await diffStamp(root, relative);
      const listed = snapshot.entries.get(relative);
      if (previous && !listed) return fail('stale');
      const rows = await manifest({ path: relative });
      const entry = rows.entries[0];
      if (!entry || entry.path !== relative) return fail('stale');
      if (
        listed &&
        (listed.base?.key !== entry.base?.key ||
          listed.head?.key !== entry.head?.key ||
          listed.status !== entry.status)
      )
        return fail('stale');
      const side = async (blob: CodeCollabDiffBlob | null) => {
        if (!blob) return null;
        const bytes = await reader.readManifestSide(sessionId, blob.key);
        const hash = digest(bytes);
        if (bytes.length !== blob.rawBytes || (blob.key.startsWith('sha256:') && hash !== blob.key))
          return fail('stale');
        const version = id();
        const handle = this.keep({
          scope,
          version,
          bytes,
          rawBytes: bytes.length,
          comparisonId,
          path: relative,
        });
        return {
          handle,
          version,
          rawBytes: bytes.length,
          digest: hash,
          blockBytes,
          format: blob.format,
        };
      };
      const result = {
        path: relative,
        status: entry.status,
        base: await side(entry.base),
        head: await side(entry.head),
      };
      if (stamp !== (await diffStamp(root, relative))) return fail('stale');
      return result;
    };
    if (q.path || q.paths) {
      const paths = q.paths ?? [q.path!];
      const details: CodeCollabV3DiffFileDetail[] = [];
      let retained = 0;
      for (const relative of paths) {
        if (retained > 40 * 1024 * 1024) return fail('too_large');
        const file = await detail(relative);
        retained += (file.head?.rawBytes ?? 0) + (file.base?.rawBytes ?? 0);
        details.push(file);
      }
      return { status: 'ok', comparisonId, base: snapshot.base, details, nextCursor: null };
    }
    const rows = await manifest({
      focusPath: q.focusPath,
      cursor: page?.cursor,
      limit: Math.min(q.limit ?? 64, 20),
    });
    const entries = [];
    for (const entry of rows.entries) {
      if (entry.status === 'not_changed' || !root.allowed(entry.path)) continue;
      try {
        await diffStamp(root, entry.path);
      } catch {
        snapshot.limitedReason ??= 'entry_read_failed';
        continue;
      }
      if (snapshot.entries.size >= 4096) return fail('too_large');
      snapshot.entries.set(entry.path, entry);
      entries.push({
        path: entry.path,
        status: entry.status,
        add: entry.add,
        del: entry.del,
        version: entry.version,
      });
    }
    const nextCursor = rows.nextCursor
      ? this.put(
          this.pages,
          { key: listKey, revision: comparisonId, cursor: rows.nextCursor, comparisonId },
          1024
        )
      : null;
    const coverage = snapshot.limitedReason
      ? ('limited' as const)
      : nextCursor
        ? ('partial' as const)
        : ('complete' as const);
    return {
      status: 'ok',
      revision: comparisonId,
      comparisonId,
      base: rows.base,
      entries,
      consistency: 'snapshot',
      coverage,
      ...(snapshot.limitedReason ? { limitedReason: snapshot.limitedReason } : {}),
      nextCursor,
    };
  }

  private diffRead(q: CodeCollabV3DiffReadRequest, scope: string, root: Root) {
    const comparison = this.get(this.comparisons, q.comparisonId);
    if (comparison.scope !== scope) return fail('permission_denied');
    const results = [];
    let count = 0;
    for (const [index, request] of q.reads.entries()) {
      const item = this.get(this.contents, request.handle);
      if (
        item.scope !== scope ||
        item.comparisonId !== q.comparisonId ||
        !item.bytes ||
        !root.allowed(item.path)
      )
        return fail('permission_denied');
      const read = blocks({ ...item, bytes: item.bytes }, request);
      if (count + read.blocks.length > 2) break;
      results.push({ index, ...read });
      count += read.blocks.length;
      if (read.nextOffset !== null) return { status: 'ok', results, nextIndex: index };
    }
    return {
      status: 'ok',
      results,
      nextIndex: results.length === q.reads.length ? null : results.length,
    };
  }
}
