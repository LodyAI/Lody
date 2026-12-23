import type { Flock } from '@loro-dev/flock-wasm';
import type { LoroRepo } from 'loro-repo';

type Receipt = { peer: string; digest: string };

/** Consume in one committed operation. Never replay or restore a receipt. */
export interface MetaPeerPool {
  take(): Receipt | undefined;
  put(receipt: Receipt): void;
}

// Each JS realm owns independent peers. A cloned browser profile must not
// obtain a second copy of an available ID.
const idle = new Map<string, Receipt>();
export function rendererMetaPeers(replica: string): MetaPeerPool {
  return {
    take() {
      const receipt = idle.get(replica);
      idle.delete(replica);
      return receipt;
    },
    put(receipt) {
      if (idle.size >= 64) idle.delete(idle.keys().next().value!);
      idle.set(replica, receipt);
    },
  };
}

const maxKeys = 1024;
const grants = new WeakMap<LoroRepo, () => Promise<void>>();

// HLC maxima alone cannot detect e.g. a lost tombstone on another key.
// Check every still-owned key, including deletes. Only the fingerprint of
// (key, clock) pairs goes in the CLI pool. Never export the whole catalogue.
async function witness(flock: Flock, peer: string) {
  const end = flock.inclusiveVersion()[peer];
  if (!end || !Number.isSafeInteger(end.physicalTime) || !Number.isSafeInteger(end.logicalCounter))
    return;
  const { entries } = await flock.exportJson({ peerId: peer });
  const keys = Object.keys(entries).sort();
  if (keys.length === 0 || keys.length > maxKeys) return;
  const last = [end.physicalTime, end.logicalCounter, peer].join(',');
  if (!keys.some((key) => entries[key]!.c === last)) return;
  const bytes = new TextEncoder().encode(JSON.stringify(keys.map((key) => [key, entries[key]!.c])));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const digest = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
  return { digest, keys };
}

/** After hydration, before exposing the repo or attaching any transport. */
export async function leaseMetaPeer(repo: LoroRepo, pool: MetaPeerPool): Promise<void> {
  // Compatibility with loro-repo 0.29.2. Once the SDK accepts metaPeerPool,
  // it owns both checkout and release, including direct calls to destroy().
  if ('managesMetaPeer' in repo && repo.managesMetaPeer === true) return;
  if (repo.metadataMode !== 'legacy' || repo.destroyed || grants.has(repo)) return;
  const flock = repo.getMeta();
  const keys = new Set<string>();
  try {
    const receipt = pool.take();
    if (receipt && /^[0-9a-f]{64}$/.test(receipt.peer)) {
      const restored = await witness(flock, receipt.peer);
      if (repo.destroyed || grants.has(repo)) return;
      if (restored && restored.digest === receipt.digest) {
        flock.setPeerId(receipt.peer);
        for (const key of restored.keys) keys.add(key);
      }
    }
  } catch {
    // A locked pool or unreadable witness costs one ID, never workspace access.
  }
  const peer = flock.peerId();
  const stop = flock.subscribe(({ source, events }) => {
    if (source !== 'local') return;
    for (const { key } of events) {
      if (keys.size > maxKeys) break;
      keys.add(JSON.stringify(key));
    }
  });
  grants.set(repo, async () => {
    stop();
    if (flock.peerId() !== peer || flock.isInTxn() || !keys.size || keys.size > maxKeys) return;
    // Even a caller retaining getMeta() can no longer emit under the old ID.
    flock.setPeerId(crypto.randomUUID());
    const saved = await witness(flock, peer);
    // A remote overwrite or incomplete export may have removed an earlier
    // register. Retire conservatively rather than forget its coverage.
    if (!saved || saved.keys.length !== keys.size || !saved.keys.every((key) => keys.has(key)))
      return;
    pool.put({ peer, digest: saved.digest });
  });
}

/** Only the first destroy may publish. A second SDK destroy can resolve
 * immediately while the first is still flushing or has already failed. */
export async function destroyWorkspaceRepo(repo: LoroRepo): Promise<void> {
  const give = grants.get(repo);
  grants.delete(repo);
  if (!give || repo.destroyed) return repo.destroy();
  await repo.destroy();
  try {
    await give();
  } catch {
    // Optional cache. In particular never retry an ambiguous put.
  }
}
