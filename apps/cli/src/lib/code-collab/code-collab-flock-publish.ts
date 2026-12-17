import { randomUUID } from 'node:crypto';
import {
  CODE_COLLAB_FILE_GENERATION_MAX_BYTES,
  codeCollabFileIndexValuesEqual,
  scanCodeCollabFileIndexFlock,
  type CodeCollabFileGenerations,
} from '@lody/shared';
const diffGenerationEpoch = randomUUID();
let diffGenerationCounter = 0;
import { waitForCodeCollabTask } from './code-collab-task';
import {
  applyCodeCollabFileIndexFlockWriteBatch,
  planCodeCollabFileIndexFlockWrite,
  type CodeCollabFileIndexWritableFlock,
  type CodeCollabV2FileIndexState,
} from '@lody/shared';

// Publication confirmation relies on `syncOnce()` THROWING on failure: the CLI
// repo routes exactly one 'streams' transport, and loro-repo rethrows a
// single-transport failure unchanged. With ZERO transports (offline, nothing
// attached) `syncOnce()` resolves vacuously and publication is treated as
// succeeded — deliberate parity with the pre-multi-transport placeholder.
// Treating that as failure would put every offline publish into the bounded
// repair loop, which would force another reconciliation every
// ~30s for as long as the daemon stays deliberately offline; cloud catch-up
// after re-attach is owned by loro-repo's room rebind/resync instead.
type CodeCollabFlockHandle = {
  readonly flock: CodeCollabFileIndexWritableFlock;
  readonly syncOnce: () => Promise<unknown>;
};

export type CodeCollabFlockRepo = {
  readonly openFlockDoc: (flockDocId: string) => Promise<CodeCollabFlockHandle>;
  readonly flush: () => Promise<void>;
  readonly sync?: (options: {
    readonly scope: 'doc';
    readonly flockDocIds: string[];
    readonly signal: AbortSignal;
  }) => Promise<unknown>;
};

export async function publishCodeCollabFileIndexFlock(args: {
  readonly signal?: AbortSignal;
  readonly repo: CodeCollabFlockRepo;
  readonly flockDocId: string;
  readonly fileIndex: CodeCollabV2FileIndexState;
  readonly updatedAtMs: number;
  readonly reconcileRemote: boolean;
  readonly resetDiffGenerations?: boolean;
  readonly bumpDiffPaths?: readonly string[];
}): Promise<{ readonly changed: boolean; readonly generations: CodeCollabFileGenerations }> {
  args.signal?.throwIfAborted();
  const handle = await waitForCodeCollabTask(args.repo.openFlockDoc(args.flockDocId), args.signal);
  if (args.reconcileRemote) {
    await syncFlock(args.repo, handle, args.flockDocId, args.signal);
  }
  args.signal?.throwIfAborted();
  const scanned = scanCodeCollabFileIndexFlock(handle.flock);
  const previous = scanned.fileIndex;
  const previousGenerations = scanned.generations;
  const generations: Record<string, string> = {};
  const bumped = new Set(args.bumpDiffPaths);
  for (const [path, value] of Object.entries(args.fileIndex)) {
    const changed = value !== true && 'change' in value && value.change !== undefined;
    if (!changed) continue;
    generations[path] =
      !args.resetDiffGenerations &&
      !bumped.has(path) &&
      previousGenerations[path] &&
      Buffer.byteLength(JSON.stringify(previousGenerations[path])) <=
        CODE_COLLAB_FILE_GENERATION_MAX_BYTES + 2 &&
      codeCollabFileIndexValuesEqual(previous[path], value)
        ? previousGenerations[path]
        : `${diffGenerationEpoch}.${++diffGenerationCounter}`;
  }
  // File rows and generation siblings share the same bounded commit plan.
  // Flush + sync keeps legacy cleanup and generation-only updates within the
  // Streams append budget. Repair re-plans from the replica after a failed batch.
  const batches = planCodeCollabFileIndexFlockWrite(handle.flock, args.fileIndex, {
    generations,
    preScanned: scanned,
  });
  if (batches.length === 0) {
    return { changed: false, generations };
  }
  for (const batch of batches) {
    args.signal?.throwIfAborted();
    applyCodeCollabFileIndexFlockWriteBatch(handle.flock, batch, args.updatedAtMs);
    await waitForCodeCollabTask(args.repo.flush(), args.signal);
    args.signal?.throwIfAborted();
    await syncFlock(args.repo, handle, args.flockDocId, args.signal);
  }
  return { changed: true, generations };
}

async function syncFlock(
  repo: CodeCollabFlockRepo,
  handle: CodeCollabFlockHandle,
  flockDocId: string,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  // The shared Repo/Streams owner serializes its raw I/O even after a caller aborts.
  // Never destroy/reopen that owner merely to cancel one optional refresh.
  await waitForCodeCollabTask(
    signal && repo.sync
      ? repo.sync({ scope: 'doc', flockDocIds: [flockDocId], signal })
      : handle.syncOnce(),
    signal
  );
  signal?.throwIfAborted();
}
