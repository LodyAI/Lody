import { LoroRepo } from 'loro-repo';
import { describe, expect, it, vi } from 'vitest';
import { listDocMetaEntries } from '../src/lib/doc-meta-batch';

async function createRepoWithManyRooms() {
  const repo = await LoroRepo.create({});
  const flock = repo.getMeta();
  for (let i = 0; i < 260; i++) {
    const roomId = 'session-' + String(i).padStart(3, '0');
    flock.put(['e', roomId], i !== 129);
    flock.put(['m', roomId, 'title'], roomId);
  }
  return repo;
}

describe('Flock metadata bootstrap', () => {
  it('preserves sorted live rooms and merges legacy and field rows across range boundaries', async () => {
    const repo = await createRepoWithManyRooms();
    try {
      const flock = repo.getMeta();
      flock.put(['m', 'session-128'], { title: 'Legacy', removed: true, kept: true });
      flock.put(['m', 'session-128', 'removed'], true);
      flock.delete(['m', 'session-128', 'removed']);
      flock.put(['m', 'session-without-existence', 'title'], 'Orphan');
      vi.spyOn(repo, 'listDoc').mockRejectedValue(new Error('Unexpected listDoc fallback'));

      const entries = await listDocMetaEntries(repo);
      const expectedIds = Array.from({ length: 260 }, (_, i) => i)
        .filter((i) => i !== 129)
        .map((i) => 'session-' + String(i).padStart(3, '0'));
      expect(entries.map(({ docId }) => docId)).toEqual(expectedIds);
      expect(entries[128]?.meta).toEqual({ title: 'session-128', removed: null, kept: true });
    } finally {
      await repo.destroy();
    }
  });

  it('can cancel a large bootstrap before it finishes without falling back to a full read', async () => {
    const repo = await createRepoWithManyRooms();
    const listDoc = vi.spyOn(repo, 'listDoc');
    try {
      const controller = new AbortController();
      const reading = listDocMetaEntries(repo, controller.signal);
      controller.abort();

      await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
      expect(listDoc).not.toHaveBeenCalled();
    } finally {
      await repo.destroy();
    }
  });

  it('defers reading SESSION_DOC_PREFIX until runtime so circular chunk evaluation never hits TDZ', async () => {
    let initialized = false;
    vi.resetModules();
    vi.doMock('@lody/shared', () => ({
      isLoroRepoDocDeleted: () => false,
      isMachineDocRoomId: (id: string) => id.startsWith('machine-'),
      isSessionDocRoomId: (id: string) => id.startsWith('session-'),
      get SESSION_DOC_PREFIX() {
        if (!initialized) {
          throw new ReferenceError("Cannot access 'SESSION_DOC_PREFIX' before initialization");
        }
        return 'session-';
      },
    }));
    try {
      const mod = await import('../src/lib/doc-meta-batch');
      initialized = true;
      const scannedRanges: Array<{ start?: string; end?: string }> = [];
      const fakeRepo = {
        metadataMode: 'flock',
        getMeta: () => ({
          scan: () => [],
          scanValues: (opts: {
            prefix: string[];
            start?: { key: string[] };
            end?: { key: string[] };
          }) => {
            if (opts.prefix[0] === 'e') {
              scannedRanges.push({ start: opts.start?.key[1], end: opts.end?.key[1] });
            }
            return [];
          },
        }),
        listDoc: async () => [],
      } as unknown as LoroRepo;

      const entries = await mod.listDocMetaEntries(fakeRepo);
      expect(entries).toEqual([]);
      expect(scannedRanges[0]).toEqual({ start: undefined, end: 'session-0' });
      expect(scannedRanges[1]).toEqual({ start: 'session-0', end: 'session-08' });
      expect(scannedRanges.at(-1)).toEqual({ start: 'session-f8', end: undefined });
      expect(scannedRanges).toHaveLength(33);
    } finally {
      vi.doUnmock('@lody/shared');
      vi.resetModules();
    }
  });
});
