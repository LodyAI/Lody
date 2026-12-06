import { READ_ONLY_ABANDON_POLICY, startProcessLegacy } from '@lody/shared/node/process';

export type BatchedGitTreeEntry =
  | { readonly status: 'missing' }
  | { readonly status: 'binary' }
  | { readonly status: 'too_large' }
  | {
      readonly status: 'blob';
      readonly oid: string;
      readonly size: number;
      readonly bytes?: Buffer;
    };

const MAX_BATCH_CAT_FILE_RAW_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BATCH_RAW_BYTES = 48 * 1024 * 1024;
const MAX_LS_TREE_PATHS_PER_CHUNK = 200;
const MAX_LS_TREE_ARGV_BYTES_PER_CHUNK = 16 * 1024;
const GIT_STDOUT_CAP_BYTES = 64 * 1024 * 1024;
const VALID_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

function chunkPathsForArgv(paths: readonly string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const filePath of paths) {
    const pathBytes = Buffer.byteLength(filePath, 'utf8') + 1;
    if (
      current.length > 0 &&
      (current.length >= MAX_LS_TREE_PATHS_PER_CHUNK ||
        currentBytes + pathBytes > MAX_LS_TREE_ARGV_BYTES_PER_CHUNK)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(filePath);
    currentBytes += pathBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function spawnGitBuffer(
  cwd: string,
  args: readonly string[],
  options: { readonly input?: string; readonly maxBytes: number; readonly signal?: AbortSignal }
): Promise<{ readonly ok: true; readonly stdout: Buffer } | { readonly ok: false }> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ ok: false });
      return;
    }
    let handle: ReturnType<typeof startProcessLegacy>;
    try {
      handle = startProcessLegacy(
        {
          command: 'git',
          args: ['-C', cwd, ...args],
          processGroup: true,
          options: {
            stdio: ['pipe', 'pipe', 'ignore'],
            windowsHide: true,
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
          },
        },
        { signal: options.signal }
      );
    } catch {
      resolve({ ok: false });
      return;
    }
    const child = handle.child;
    if (!child.stdout || !child.stdin) {
      void handle.terminate(READ_ONLY_ABANDON_POLICY).catch(() => undefined);
      resolve({ ok: false });
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (
      result: { readonly ok: true; readonly stdout: Buffer } | { readonly ok: false }
    ) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.stdout.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > options.maxBytes) {
        void handle.terminate(READ_ONLY_ABANDON_POLICY).catch(() => undefined);
        finish({ ok: false });
        return;
      }
      chunks.push(chunk);
    });
    child.on('error', () => finish({ ok: false }));
    void handle.exited.then(
      (exit) => {
        if (exit.code === 0 && !exit.signal) {
          finish({ ok: true, stdout: Buffer.concat(chunks, total) });
        } else {
          finish({ ok: false });
        }
      },
      () => finish({ ok: false })
    );
    if (options.input !== undefined) {
      child.stdin.end(options.input, 'utf8');
    } else {
      child.stdin.end();
    }
  });
}

/**
 * Resolves metadata and (for blobs within `maxRawBytes` not already cached) raw bytes for
 * a batch of repository-relative paths at `base` using at most 1 `git ls-tree -r -l -z`
 * plus 1+ bounded `git cat-file --batch` calls instead of 3-4 serial git spawns per file.
 *
 * Returns `null` when the batch git invocation fails so callers can handle errors per-file.
 */
export async function batchReadGitBaseBlobs(options: {
  readonly repository: string;
  readonly base: string;
  readonly paths: readonly string[];
  readonly maxRawBytes: number;
  readonly getCachedBlob?: (oid: string) => Buffer | undefined;
  readonly signal?: AbortSignal;
}): Promise<Map<string, BatchedGitTreeEntry> | null> {
  if (options.paths.length === 0) return new Map();
  const uniquePaths = [...new Set(options.paths)];
  const byPath = new Map<string, BatchedGitTreeEntry>();
  for (const filePath of uniquePaths) {
    byPath.set(filePath, { status: 'missing' });
  }

  const oidsToFetch = new Map<string, number>();
  let totalPlannedFetchBytes = 0;
  for (const pathChunk of chunkPathsForArgv(uniquePaths)) {
    const lsTree = await spawnGitBuffer(
      options.repository,
      ['--literal-pathspecs', 'ls-tree', '-r', '-l', '-z', options.base, '--', ...pathChunk],
      { maxBytes: GIT_STDOUT_CAP_BYTES, signal: options.signal }
    );
    if (!lsTree.ok) return null;

    const rawOutput = lsTree.stdout.toString('utf8');
    for (const record of rawOutput.split('\0')) {
      if (!record) continue;
      const tabIndex = record.indexOf('\t');
      if (tabIndex < 0) continue;
      const header = record.slice(0, tabIndex).trim();
      const filePath = record.slice(tabIndex + 1);
      if (!byPath.has(filePath)) continue;
      const parts = header.split(/\s+/u);
      const mode = parts[0];
      const type = parts[1];
      const oid = parts[2];
      const sizeRaw = parts[3];
      if (type !== 'blob' || mode === '120000') {
        byPath.set(filePath, { status: 'binary' });
        continue;
      }
      if (!oid || !VALID_OID_RE.test(oid)) continue;
      const size = Number(sizeRaw);
      if (!Number.isFinite(size) || size < 0) continue;
      if (size > options.maxRawBytes) {
        byPath.set(filePath, { status: 'too_large' });
        continue;
      }
      const cached = options.getCachedBlob?.(oid);
      if (cached !== undefined) {
        byPath.set(filePath, { status: 'blob', oid, size, bytes: cached });
        continue;
      }
      byPath.set(filePath, { status: 'blob', oid, size });
      if (!oidsToFetch.has(oid) && totalPlannedFetchBytes + size <= MAX_TOTAL_BATCH_RAW_BYTES) {
        oidsToFetch.set(oid, size);
        totalPlannedFetchBytes += size;
      }
    }
  }

  if (oidsToFetch.size === 0) return byPath;

  const fetchedByOid = new Map<string, Buffer>();
  const batches: Array<{ oids: string[]; expectedBytes: number }> = [];
  let current: { oids: string[]; expectedBytes: number } = { oids: [], expectedBytes: 0 };
  for (const [oid, size] of oidsToFetch) {
    if (current.oids.length > 0 && current.expectedBytes + size > MAX_BATCH_CAT_FILE_RAW_BYTES) {
      batches.push(current);
      current = { oids: [], expectedBytes: 0 };
    }
    current.oids.push(oid);
    current.expectedBytes += size;
  }
  if (current.oids.length > 0) batches.push(current);

  for (const batch of batches) {
    const input = `${batch.oids.join('\n')}\n`;
    const maxBytes = Math.min(
      GIT_STDOUT_CAP_BYTES,
      batch.expectedBytes + batch.oids.length * 128 + 65_536
    );
    const result = await spawnGitBuffer(options.repository, ['cat-file', '--batch'], {
      input,
      maxBytes,
      signal: options.signal,
    });
    if (!result.ok) continue;
    const parsed = parseGitCatFileBatchOutput(result.stdout, batch.oids);
    if (!parsed) continue;
    for (const [oid, bytes] of parsed) {
      fetchedByOid.set(oid, bytes);
    }
  }

  for (const [filePath, entry] of byPath) {
    if (entry.status === 'blob' && entry.bytes === undefined) {
      const bytes = fetchedByOid.get(entry.oid);
      if (bytes !== undefined) {
        byPath.set(filePath, { ...entry, bytes });
      }
    }
  }

  return byPath;
}

function parseGitCatFileBatchOutput(
  stdout: Buffer,
  expectedOids: readonly string[]
): Map<string, Buffer> | null {
  const result = new Map<string, Buffer>();
  let offset = 0;
  for (const expectedOid of expectedOids) {
    const newline = stdout.indexOf(10, offset);
    if (newline < 0) return null;
    const header = stdout.subarray(offset, newline).toString('utf8').trim();
    offset = newline + 1;
    if (header.endsWith(' missing')) continue;
    const parts = header.split(' ');
    if (parts.length !== 3 || parts[1] !== 'blob') return null;
    const size = Number(parts[2]);
    if (!Number.isInteger(size) || size < 0 || offset + size > stdout.byteLength) return null;
    // Copy out of the shared batch buffer so caching one small blob never pins a 32 MiB slab.
    const bytes = Buffer.from(stdout.subarray(offset, offset + size));
    result.set(parts[0] || expectedOid, bytes);
    offset += size;
    if (offset < stdout.byteLength && stdout[offset] === 10) {
      offset += 1;
    }
  }
  return result;
}
