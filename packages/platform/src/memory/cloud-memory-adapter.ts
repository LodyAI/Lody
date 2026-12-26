import {
  CloudFsHistoryHeadDocSchema,
  CloudFsSnapshotCommitDocSchema,
  CloudFsStatusResponseSchema,
  CloudFsTokenGrantSchema,
  CloudMemoryHttpError,
  buildCloudMemoryContentPrefix,
  buildCloudMemoryHistoryPrefix,
  cloudFsPaths,
  type CloudFsHistoryCommitSummary,
  type CloudFsHistoryHeadDoc,
  type CloudFsSnapshotCommitDoc,
  type MemoryStorageBatchWriteItem,
  type MemoryStorageCommit,
  type MemoryStorageEntry,
  type MemoryStorageReadResult,
  type MemoryStorageRepoRef,
  type MemoryStorageSearchHit,
  type MemoryStorageWriteResult,
} from '@lody/cloud-api';
import {
  MEMORY_FILE_MAX_BYTES,
  MEMORY_HISTORY_DIR,
  MEMORY_INDEX_FILE,
  MEMORY_REPO_COMMIT_ID_PATTERN,
  resolveMemoryWriteCondition,
  validateMemoryPrefix,
  validateMemoryRelativePath,
} from '@lody/shared';
import type { CloudMemoryStoragePort } from '../cloud-port';
import {
  assertSecureOrigin,
  casRetryDelayMs,
  createDrive9ProxyClient,
  normalizeMtimeMs,
  parseJsonWithSchema,
  runBoundedPool,
  type Drive9ProxyClientOptions,
} from './drive9-proxy-client';

export type CloudFsMemoryStoragePortOptions = Drive9ProxyClientOptions;

const MAX_HISTORY_CAS_ATTEMPTS = 6;
const MAX_HISTORY_CHAIN_SCAN = 200;
const MAX_INLINE_HISTORY_COMMITS = 30;
const DEFAULT_HISTORY_LIMIT = 20;
const MAX_HISTORY_LIMIT = 50;
const MAX_WALK_DEPTH = 32;
const BATCH_CONCURRENCY = 4;
const HISTORY_AUTHOR_NAME = 'Lody Memory';
const HISTORY_AUTHOR_EMAIL = 'memory@lody.local';
const UTF8_ENCODER = new TextEncoder();

async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', UTF8_ENCODER.encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

let snapshotSequence = 0;

function generateSnapshotId(nowMs: number): string {
  const iso = new Date(nowMs).toISOString();
  const compact = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  const millis = String(Math.max(0, Math.floor(nowMs) % 1000)).padStart(3, '0');
  snapshotSequence = (snapshotSequence + 1) & 0xffff;
  const seq = snapshotSequence.toString(16).padStart(4, '0');
  const bytes = new Uint8Array(3);
  globalThis.crypto.getRandomValues(bytes);
  const rand = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${compact}-${millis}${seq}${rand}`;
}

function isConflictError(error: unknown): boolean {
  return (
    error instanceof CloudMemoryHttpError &&
    (error.code === 'conflict' || error.code === 'already_exists' || error.status === 409)
  );
}

function isHiddenMemorySegment(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === '.git' || lower === MEMORY_HISTORY_DIR || name.startsWith('.lody-tmp-');
}

function rebaseFromRepoPrefix(remotePath: string, repoPrefix: string): string | null {
  const clean = remotePath.trim().replace(/^\/+|\/+$/g, '');
  const prefix = repoPrefix.replace(/^\/+|\/+$/g, '');
  if (!clean.startsWith(`${prefix}/`)) return null;
  const validated = validateMemoryRelativePath(clean.slice(prefix.length + 1));
  return validated.ok ? validated.path : null;
}

function buildRepoPrefixes(ref: Pick<MemoryStorageRepoRef, 'scope' | 'ownerUserId' | 'memoryId'>) {
  return {
    content: buildCloudMemoryContentPrefix(ref),
    history: buildCloudMemoryHistoryPrefix(ref),
  };
}

function assertValidMemoryPath(rawPath: string): string {
  const validated = validateMemoryRelativePath(rawPath);
  if (!validated.ok) throw new CloudMemoryHttpError('invalid_path', validated.error);
  return validated.path;
}

function assertValidMemoryPrefix(rawPrefix?: string): string {
  const validated = validateMemoryPrefix(rawPrefix);
  if (!validated.ok) throw new CloudMemoryHttpError('invalid_path', validated.error);
  return validated.prefix;
}

function assertWithinMaxBytes(content: string, pathLabel: string): number {
  const sizeBytes = UTF8_ENCODER.encode(content).byteLength;
  if (sizeBytes > MEMORY_FILE_MAX_BYTES) {
    throw new CloudMemoryHttpError(
      'payload_too_large',
      `Memory file ${pathLabel} exceeds ${MEMORY_FILE_MAX_BYTES} bytes`
    );
  }
  return sizeBytes;
}

function toPublicCommit(summary: CloudFsHistoryCommitSummary): MemoryStorageCommit {
  return {
    sha: summary.sha,
    shortSha: summary.shortSha,
    message: summary.message,
    authorName: summary.authorName,
    authorEmail: summary.authorEmail,
    timestamp: summary.timestamp,
  };
}

type HistoryHeadState = {
  readonly head: CloudFsHistoryHeadDoc;
  readonly revision: number;
};

/**
 * Open-source Lody Memory CloudFS storage adapter built on `createDrive9ProxyClient`.
 *
 * Enforces `MEMORY.md` protection, `GET`-first consistent CAS reads, tiered `/v2/uploads/*`
 * uploads, ordered CAS `/_history/memories/<scope>/<owner>/<id>/HEAD.json` snapshots with
 * inlined recent commit summaries (1-RTT `listHistory`), O(1) direct commit lookup for
 * forward-commit restore, batched multi-file writes (`writeBatch`), and `.git`/`.history`
 * filtering without requiring business tables in Convex.
 */
export function createCloudFsMemoryStoragePort(
  options: CloudFsMemoryStoragePortOptions
): CloudMemoryStoragePort {
  const client = createDrive9ProxyClient(options);

  return {
    async getStatus(workspaceId, signal) {
      return await client.callControl(
        'GET',
        cloudFsPaths.status(workspaceId),
        CloudFsStatusResponseSchema,
        undefined,
        signal
      );
    },

    async ensureProvisioned(workspaceId, signal) {
      const status = await client.callControl(
        'GET',
        cloudFsPaths.status(workspaceId),
        CloudFsStatusResponseSchema,
        undefined,
        signal
      );
      if (!status.available) return status;
      if (status.provisioned) {
        return status.endpoint
          ? {
              ...status,
              endpoint: assertSecureOrigin(status.endpoint, 'CloudFS regional endpoint', true),
            }
          : status;
      }

      const grant = await client.callControl(
        'POST',
        cloudFsPaths.token(workspaceId),
        CloudFsTokenGrantSchema,
        { provision: true, prefix: '/memories/shared', access: 'read' },
        signal
      );
      return {
        available: true,
        provisioned: true,
        region: grant.region,
        endpoint: assertSecureOrigin(grant.endpoint, 'CloudFS regional endpoint', true),
      };
    },

    async deleteRepo(ref, signal) {
      const prefixes = buildRepoPrefixes(ref);
      await Promise.all([
        client.remove(ref.workspaceId, prefixes.content, {
          recursive: true,
          ignoreNotFound: true,
          signal,
        }),
        client.remove(ref.workspaceId, prefixes.history, {
          recursive: true,
          ignoreNotFound: true,
          signal,
        }),
      ]);
    },

    async moveRepoScope(input, signal) {
      if (input.fromScope === input.toScope) return;
      const from = buildRepoPrefixes({
        scope: input.fromScope,
        ownerUserId: input.ownerUserId,
        memoryId: input.memoryId,
      });
      const to = buildRepoPrefixes({
        scope: input.toScope,
        ownerUserId: input.ownerUserId,
        memoryId: input.memoryId,
      });

      await client.rename(input.workspaceId, from.content, to.content, { signal });
      try {
        await client.rename(input.workspaceId, from.history, to.history, {
          ignoreNotFound: true,
          signal,
        });
      } catch (primaryError) {
        try {
          await client.rename(input.workspaceId, to.content, from.content);
        } catch (rollbackError) {
          const primaryMsg =
            primaryError instanceof Error ? primaryError.message : String(primaryError);
          const rollbackMsg =
            rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
          throw new CloudMemoryHttpError(
            'unavailable',
            `Failed to move cloud memory history (${primaryMsg}); rollback of content move also failed (${rollbackMsg})`
          );
        }
        throw primaryError;
      }
    },

    openRepo(ref) {
      const workspaceId = ref.workspaceId;
      const { content: repoPrefix, history: historyPrefix } = buildRepoPrefixes(ref);
      const headFile = `${historyPrefix}/HEAD.json`;
      const blobsDir = `${historyPrefix}/blobs`;
      const commitsDir = `${historyPrefix}/commits`;
      const remoteFile = (relPath: string) => `${repoPrefix}/${relPath}`;

      async function readHistoryHeadDoc(signal?: AbortSignal): Promise<HistoryHeadState | null> {
        const raw = await client.readConsistent(workspaceId, headFile, 'HEAD.json', signal);
        if (!raw) return null;
        return {
          head: parseJsonWithSchema(
            raw.content,
            CloudFsHistoryHeadDocSchema,
            'cloud memory history HEAD'
          ),
          revision: raw.revision,
        };
      }

      async function* walkHistoryCommits(
        startSha: string,
        visited: Set<string>,
        signal?: AbortSignal
      ): AsyncGenerator<CloudFsSnapshotCommitDoc> {
        let cursorSha: string | undefined = startSha;
        let scanned = 0;
        while (cursorSha && scanned < MAX_HISTORY_CHAIN_SCAN) {
          if (visited.has(cursorSha)) break;
          visited.add(cursorSha);
          scanned += 1;
          const text = await client.readText(workspaceId, `${commitsDir}/${cursorSha}.json`, signal);
          if (!text) break;
          let doc: CloudFsSnapshotCommitDoc;
          try {
            doc = parseJsonWithSchema(text, CloudFsSnapshotCommitDocSchema, 'history commit');
          } catch {
            break;
          }
          yield doc;
          cursorSha = doc.parentSha;
        }
      }

      async function writeBlobImmutable(
        blobHash: string,
        content: string,
        signal?: AbortSignal
      ): Promise<void> {
        try {
          await client.putText(
            workspaceId,
            `${blobsDir}/${blobHash}`,
            content,
            { expectedRevision: 0 },
            signal
          );
        } catch (error) {
          if (isConflictError(error)) return;
          throw error;
        }
      }

      async function appendSnapshot(
        input: {
          readonly message: string;
          readonly touchedPaths: readonly string[];
          readonly applyTree: (tree: Record<string, string>) => void;
          /** Optional prefetched HEAD used on attempt 0 to save a round-trip. */
          readonly prefetchedHead?: HistoryHeadState | null;
        },
        signal?: AbortSignal
      ): Promise<void> {
        for (let attempt = 0; attempt < MAX_HISTORY_CAS_ATTEMPTS; attempt += 1) {
          const current =
            attempt === 0 && input.prefetchedHead !== undefined
              ? input.prefetchedHead
              : await readHistoryHeadDoc(signal);
          const expectedHeadRevision = current?.revision ?? 0;
          const nextTree: Record<string, string> = { ...(current?.head.tree ?? {}) };
          input.applyTree(nextTree);
          const ts = client.now();
          const sha = generateSnapshotId(ts);
          const summary: CloudFsHistoryCommitSummary = {
            sha,
            ...(current?.head.headSha ? { parentSha: current.head.headSha } : {}),
            shortSha: sha.slice(0, 16),
            message: input.message,
            authorName: HISTORY_AUTHOR_NAME,
            authorEmail: HISTORY_AUTHOR_EMAIL,
            timestamp: new Date(ts).toISOString(),
            touchedPaths: [...input.touchedPaths],
          };
          const commitDoc: CloudFsSnapshotCommitDoc = {
            v: 1,
            ...summary,
            tree: nextTree,
          };
          await client.putText(
            workspaceId,
            `${commitsDir}/${sha}.json`,
            JSON.stringify(commitDoc),
            { expectedRevision: 0 },
            signal
          );
          const recentCommits = [summary, ...(current?.head.recentCommits ?? [])].slice(
            0,
            MAX_INLINE_HISTORY_COMMITS
          );
          const nextHead: CloudFsHistoryHeadDoc = {
            v: 1,
            headSha: sha,
            tree: nextTree,
            recentCommits,
          };
          try {
            await client.putText(
              workspaceId,
              headFile,
              JSON.stringify(nextHead),
              { expectedRevision: expectedHeadRevision },
              signal
            );
            return;
          } catch (error) {
            if (isConflictError(error)) {
              if (attempt + 1 < MAX_HISTORY_CAS_ATTEMPTS) {
                await client.sleep(casRetryDelayMs(attempt), signal);
              }
              continue;
            }
            throw error;
          }
        }
        throw new CloudMemoryHttpError(
          'conflict',
          'Concurrent cloud memory history updates conflicted; please retry'
        );
      }

      async function listFilesInternal(
        prefix: string | undefined,
        signal?: AbortSignal
      ): Promise<MemoryStorageEntry[]> {
        const startRel = assertValidMemoryPrefix(prefix);
        const startRemote = startRel ? `${repoPrefix}/${startRel}` : repoPrefix;
        const results: MemoryStorageEntry[] = [];
        const stack: Array<{
          readonly rel: string;
          readonly remote: string;
          readonly depth: number;
        }> = [{ rel: startRel, remote: startRemote, depth: 0 }];

        while (stack.length > 0) {
          const current = stack.pop()!;
          if (current.depth > MAX_WALK_DEPTH) {
            throw new CloudMemoryHttpError(
              'invalid_path',
              'Memory directory nesting exceeds limit'
            );
          }
          const entries = await client.listDir(workspaceId, current.remote, signal);
          for (const entry of entries) {
            const cleanName = entry.name.replace(/^\/+|\/+$/g, '');
            if (!cleanName || isHiddenMemorySegment(cleanName)) continue;
            const childRel = current.rel ? `${current.rel}/${cleanName}` : cleanName;
            const validated = validateMemoryRelativePath(childRel);
            if (!validated.ok) continue;
            if (entry.isDir) {
              stack.push({
                rel: validated.path,
                remote: `${current.remote}/${cleanName}`,
                depth: current.depth + 1,
              });
            } else {
              results.push({
                path: validated.path,
                kind: 'file',
                sizeBytes: entry.size,
                ...(entry.revision !== undefined ? { revision: entry.revision } : {}),
                ...(entry.mtime !== undefined ? { updatedAt: normalizeMtimeMs(entry.mtime) } : {}),
              });
            }
          }
        }
        results.sort((left, right) =>
          left.path < right.path ? -1 : left.path > right.path ? 1 : 0
        );
        return results;
      }

      async function readFileInternal(
        filePath: string,
        signal?: AbortSignal
      ): Promise<MemoryStorageReadResult> {
        const relPath = assertValidMemoryPath(filePath);
        const result = await client.readConsistent(workspaceId, remoteFile(relPath), relPath, signal);
        if (!result) {
          throw new CloudMemoryHttpError('not_found', `Memory file not found: ${relPath}`);
        }
        return {
          path: relPath,
          content: result.content,
          sizeBytes: UTF8_ENCODER.encode(result.content).byteLength,
          revision: result.revision,
          updatedAt: result.updatedAt,
          sha256: await sha256Hex(result.content),
        };
      }

      return {
        async stat(filePath, signal) {
          const relPath = assertValidMemoryPath(filePath);
          const meta = await client.head(workspaceId, remoteFile(relPath), signal);
          if (!meta) return null;
          return {
            path: relPath,
            kind: meta.isDir ? 'directory' : 'file',
            sizeBytes: meta.isDir ? 0 : meta.sizeBytes,
            revision: meta.revision ?? 0,
            updatedAt: meta.updatedAt,
          };
        },

        async list(prefix, signal) {
          return await listFilesInternal(prefix, signal);
        },

        async read(filePath, signal) {
          return await readFileInternal(filePath, signal);
        },

        async write(filePath, content, writeOptions, signal) {
          const relPath = assertValidMemoryPath(filePath);
          const mode = writeOptions?.mode ?? 'replace';
          const condition = resolveMemoryWriteCondition(writeOptions?.expectedRevision, mode);
          let finalContent = content;
          let expectedRevision: number | undefined =
            condition.kind === 'create_only'
              ? 0
              : condition.kind === 'if_revision'
                ? condition.revision
                : undefined;

          if (mode === 'append') {
            try {
              const existing = await readFileInternal(relPath, signal);
              if (
                condition.kind === 'create_only' ||
                (condition.kind === 'if_revision' && existing.revision !== condition.revision)
              ) {
                throw new CloudMemoryHttpError('conflict', 'Revision mismatch', {
                  currentRevision: existing.revision,
                });
              }
              finalContent = `${existing.content}${content}`;
              expectedRevision = existing.revision;
            } catch (error) {
              if (error instanceof CloudMemoryHttpError && error.code === 'not_found') {
                if (condition.kind === 'if_revision') {
                  throw new CloudMemoryHttpError('conflict', 'Target file does not exist', {
                    currentRevision: 0,
                  });
                }
                expectedRevision = 0;
              } else {
                throw error;
              }
            }
          }

          const sizeBytes = assertWithinMaxBytes(finalContent, relPath);
          const [putResult, blobHash] = await Promise.all([
            client.putText(
              workspaceId,
              remoteFile(relPath),
              finalContent,
              {
                ...(expectedRevision !== undefined ? { expectedRevision } : {}),
                ...(writeOptions?.tags ? { tags: writeOptions.tags } : {}),
                ...(writeOptions?.description !== undefined
                  ? { description: writeOptions.description }
                  : {}),
              },
              signal
            ),
            sha256Hex(finalContent),
          ]);

          const [, prefetchedHead] = await Promise.all([
            writeBlobImmutable(blobHash, finalContent, signal),
            readHistoryHeadDoc(signal),
          ]);
          await appendSnapshot(
            {
              message: `Update ${relPath}`,
              touchedPaths: [relPath],
              prefetchedHead,
              applyTree: (tree) => {
                tree[relPath] = blobHash;
              },
            },
            signal
          );

          return {
            path: relPath,
            sizeBytes,
            revision: putResult.revision,
            updatedAt: client.now(),
            changed: true,
          };
        },

        async writeBatch(
          files: readonly MemoryStorageBatchWriteItem[],
          batchOptions,
          signal
        ): Promise<readonly MemoryStorageWriteResult[]> {
          if (files.length === 0) return [];
          const prepared = await Promise.all(
            files.map(async (item) => {
              const relPath = assertValidMemoryPath(item.path);
              const sizeBytes = assertWithinMaxBytes(item.content, relPath);
              const blobHash = await sha256Hex(item.content);
              return { ...item, relPath, sizeBytes, blobHash };
            })
          );

          const uniqueBlobs = new Map<string, string>();
          for (const item of prepared) {
            if (!uniqueBlobs.has(item.blobHash)) {
              uniqueBlobs.set(item.blobHash, item.content);
            }
          }

          // Upload file contents, deduplicated immutable blobs, and initial HEAD concurrently.
          const [writeResults, , prefetchedHead] = await Promise.all([
            runBoundedPool(
              prepared,
              BATCH_CONCURRENCY,
              async (item): Promise<MemoryStorageWriteResult> => {
                const { revision } = await client.putText(
                  workspaceId,
                  remoteFile(item.relPath),
                  item.content,
                  {
                    ...(item.tags ? { tags: item.tags } : {}),
                    ...(item.description !== undefined ? { description: item.description } : {}),
                  },
                  signal
                );
                return {
                  path: item.relPath,
                  sizeBytes: item.sizeBytes,
                  revision,
                  updatedAt: client.now(),
                  changed: true,
                };
              },
              signal
            ),
            runBoundedPool(
              [...uniqueBlobs.entries()],
              BATCH_CONCURRENCY,
              ([blobHash, content]) => writeBlobImmutable(blobHash, content, signal),
              signal
            ),
            readHistoryHeadDoc(signal),
          ]);

          await appendSnapshot(
            {
              message: batchOptions?.snapshotMessage ?? `Update ${prepared.length} files`,
              touchedPaths: prepared.map((item) => item.relPath),
              prefetchedHead,
              applyTree: (tree) => {
                for (const item of prepared) {
                  tree[item.relPath] = item.blobHash;
                }
              },
            },
            signal
          );

          return writeResults;
        },

        async move(fromPath, toPath, moveOptions, signal) {
          const fromRel = assertValidMemoryPath(fromPath);
          const toRel = assertValidMemoryPath(toPath);
          if (fromRel === MEMORY_INDEX_FILE) {
            throw new CloudMemoryHttpError('invalid_path', 'MEMORY.md cannot be moved');
          }
          if (fromRel === toRel) {
            throw new CloudMemoryHttpError(
              'invalid_path',
              'Source and destination paths must differ'
            );
          }

          const [srcMeta, existingDstMeta] = await Promise.all([
            client.head(workspaceId, remoteFile(fromRel), signal),
            moveOptions?.overwrite
              ? Promise.resolve(null)
              : client.head(workspaceId, remoteFile(toRel), signal),
          ]);
          if (!srcMeta || srcMeta.isDir) {
            throw new CloudMemoryHttpError('not_found', `Memory file not found: ${fromRel}`);
          }
          if (
            moveOptions?.expectedRevision !== undefined &&
            moveOptions.expectedRevision >= 0 &&
            srcMeta.revision !== moveOptions.expectedRevision
          ) {
            throw new CloudMemoryHttpError('conflict', 'Revision mismatch', {
              ...(srcMeta.revision !== undefined ? { currentRevision: srcMeta.revision } : {}),
            });
          }
          if (!moveOptions?.overwrite && existingDstMeta) {
            throw new CloudMemoryHttpError(
              'already_exists',
              `Destination file already exists: ${toRel}`
            );
          }

          await client.rename(workspaceId, remoteFile(fromRel), remoteFile(toRel), { signal });

          const [prefetchedHead, dstMeta] = await Promise.all([
            readHistoryHeadDoc(signal),
            client.head(workspaceId, remoteFile(toRel), signal),
          ]);

          let blobHash: string | null = prefetchedHead?.head.tree[fromRel] ?? null;
          if (!blobHash) {
            const movedContent = await client.readText(workspaceId, remoteFile(toRel), signal);
            if (movedContent !== null) {
              blobHash = await sha256Hex(movedContent);
              await writeBlobImmutable(blobHash, movedContent, signal);
            }
          }

          await appendSnapshot(
            {
              message: `Move ${fromRel} -> ${toRel}`,
              touchedPaths: [fromRel, toRel],
              prefetchedHead,
              applyTree: (tree) => {
                const existingHash = blobHash ?? tree[fromRel];
                delete tree[fromRel];
                if (existingHash) tree[toRel] = existingHash;
              },
            },
            signal
          );

          return {
            path: toRel,
            sizeBytes: dstMeta?.sizeBytes ?? srcMeta.sizeBytes,
            revision: Math.max(1, dstMeta?.revision ?? (srcMeta.revision ?? 0) + 1),
            updatedAt: client.now(),
            changed: true,
          };
        },

        async delete(filePath, deleteOptions, signal) {
          const relPath = assertValidMemoryPath(filePath);
          if (relPath === MEMORY_INDEX_FILE) {
            throw new CloudMemoryHttpError('invalid_path', 'MEMORY.md cannot be deleted');
          }
          const expectedRevision = deleteOptions?.expectedRevision;
          if (
            expectedRevision !== undefined &&
            expectedRevision !== -1 &&
            (!Number.isInteger(expectedRevision) || expectedRevision < 1)
          ) {
            throw new CloudMemoryHttpError(
              'conflict',
              `Delete expectedRevision must be a positive integer (got ${expectedRevision})`
            );
          }
          const hasPositiveCas = expectedRevision !== undefined && expectedRevision > 0;
          const deleted = await client.remove(workspaceId, remoteFile(relPath), {
            ...(hasPositiveCas ? { expectedRevision } : { ignoreNotFound: true }),
            signal,
          });
          if (!deleted) return { deleted: false };

          await appendSnapshot(
            {
              message: `Delete ${relPath}`,
              touchedPaths: [relPath],
              applyTree: (tree) => {
                delete tree[relPath];
              },
            },
            signal
          );
          return { deleted: true };
        },

        async search(searchOptions, signal) {
          const normalizedPrefix = assertValidMemoryPrefix(searchOptions.prefix);
          const remotePrefix = normalizedPrefix ? `${repoPrefix}/${normalizedPrefix}` : repoPrefix;
          const items = await client.grep(
            workspaceId,
            remotePrefix,
            searchOptions.query,
            searchOptions.limit,
            signal
          );
          const hits: MemoryStorageSearchHit[] = [];
          for (const item of items) {
            const rel = rebaseFromRepoPrefix(item.path, repoPrefix);
            if (!rel) continue;
            hits.push({
              path: rel,
              snippet: item.snippet ?? '',
              ...(item.line !== undefined ? { line: item.line } : {}),
              ...(item.score !== undefined ? { score: item.score } : {}),
            });
          }
          return hits;
        },

        async listHistory(historyOptions, signal) {
          const filterPath =
            historyOptions?.path !== undefined
              ? assertValidMemoryPath(historyOptions.path)
              : undefined;
          const limit = Math.min(
            MAX_HISTORY_LIMIT,
            Math.max(1, Math.floor(historyOptions?.limit ?? DEFAULT_HISTORY_LIMIT))
          );
          const headState = await readHistoryHeadDoc(signal);
          if (!headState) return [];

          const commits: MemoryStorageCommit[] = [];
          const visited = new Set<string>();
          let nextWalkSha: string | undefined = headState.head.headSha;

          // Fast path: serve from HEAD.json inline recentCommits in 1 RTT.
          for (const summary of headState.head.recentCommits) {
            visited.add(summary.sha);
            nextWalkSha = summary.parentSha;
            if (!filterPath || summary.touchedPaths.includes(filterPath)) {
              commits.push(toPublicCommit(summary));
              if (commits.length >= limit) return commits;
            }
          }

          if (nextWalkSha && !visited.has(nextWalkSha)) {
            for await (const doc of walkHistoryCommits(nextWalkSha, visited, signal)) {
              if (!filterPath || doc.touchedPaths.includes(filterPath)) {
                commits.push(toPublicCommit(doc));
                if (commits.length >= limit) break;
              }
            }
          }
          return commits;
        },

        async revertCommit(sha, revertOptions, signal) {
          if (!MEMORY_REPO_COMMIT_ID_PATTERN.test(sha)) {
            throw new CloudMemoryHttpError('invalid_path', `Invalid snapshot identifier: ${sha}`);
          }
          const targetPath =
            revertOptions?.path !== undefined
              ? assertValidMemoryPath(revertOptions.path)
              : undefined;

          // O(1) direct commit fetch alongside HEAD prefetch.
          const [commitText, prefetchedHead] = await Promise.all([
            client.readText(workspaceId, `${commitsDir}/${sha}.json`, signal),
            readHistoryHeadDoc(signal),
          ]);
          if (!commitText || !prefetchedHead) {
            throw new CloudMemoryHttpError('not_found', `Snapshot not found: ${sha}`);
          }
          const snapshot = parseJsonWithSchema(
            commitText,
            CloudFsSnapshotCommitDocSchema,
            'history commit'
          );

          const restoreTargets: Array<readonly [string, string]> = [];
          const deleteTargets: string[] = [];

          if (targetPath !== undefined) {
            const blobHash = snapshot.tree[targetPath];
            if (blobHash) {
              restoreTargets.push([targetPath, blobHash]);
            } else if (targetPath !== MEMORY_INDEX_FILE) {
              deleteTargets.push(targetPath);
            }
          } else {
            const currentFiles = await listFilesInternal(undefined, signal);
            const targetKeys = new Set(Object.keys(snapshot.tree));
            for (const [rel, blobHash] of Object.entries(snapshot.tree)) {
              const validated = validateMemoryRelativePath(rel);
              if (validated.ok) restoreTargets.push([validated.path, blobHash]);
            }
            for (const existing of currentFiles) {
              if (!targetKeys.has(existing.path) && existing.path !== MEMORY_INDEX_FILE) {
                deleteTargets.push(existing.path);
              }
            }
          }

          const touched: string[] = [];
          const nextTreePatch: Record<string, string | null> = {};

          await runBoundedPool(
            restoreTargets,
            BATCH_CONCURRENCY,
            async ([rel, blobHash]) => {
              const content = await client.readText(workspaceId, `${blobsDir}/${blobHash}`, signal);
              if (content === null) {
                throw new CloudMemoryHttpError('not_found', `Snapshot blob missing for ${rel}`);
              }
              assertWithinMaxBytes(content, rel);
              await client.putText(workspaceId, remoteFile(rel), content, undefined, signal);
              nextTreePatch[rel] = blobHash;
              touched.push(rel);
            },
            signal
          );

          await runBoundedPool(
            deleteTargets,
            BATCH_CONCURRENCY,
            async (rel) => {
              const deleted = await client.remove(workspaceId, remoteFile(rel), {
                ignoreNotFound: true,
                signal,
              });
              if (deleted) {
                nextTreePatch[rel] = null;
                touched.push(rel);
              }
            },
            signal
          );

          if (touched.length > 0) {
            await appendSnapshot(
              {
                message: targetPath
                  ? `Restore ${targetPath} from ${snapshot.shortSha}`
                  : `Restore snapshot ${snapshot.shortSha}`,
                touchedPaths: touched,
                prefetchedHead,
                applyTree: (tree) => {
                  for (const [rel, hash] of Object.entries(nextTreePatch)) {
                    if (hash === null) delete tree[rel];
                    else tree[rel] = hash;
                  }
                },
              },
              signal
            );
          }

          return { restoredFiles: touched.length };
        },
      };
    },
  };
}
