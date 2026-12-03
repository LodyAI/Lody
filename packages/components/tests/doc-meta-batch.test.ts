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
});
