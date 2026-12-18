import {
  buildReplayPromptFromHistory,
  type SessionHistoryInput,
  type SessionId,
} from '@lody/shared';
import { RoostNativeClient } from '@loro-dev/roost-node';
import { createRequire } from 'node:module';
import { expect, vi } from 'vitest';
import { toSessionTranscriptEntries } from '../src/commands/session';
import { nativeFixture } from './roost-session-backend-test-helpers';

function installRendererCache() {
  // The renderer package owns its browser test dependency.
  const require = createRequire(
    new URL('../../../packages/components/package.json', import.meta.url)
  );
  const idb = require('fake-indexeddb') as {
    IDBFactory: new () => IDBFactory;
    IDBKeyRange: typeof IDBKeyRange;
  };
  vi.stubGlobal('indexedDB', new idb.IDBFactory());
  vi.stubGlobal('IDBKeyRange', idb.IDBKeyRange);
}

function pauseFirstReceiptPage(sessionId: SessionId) {
  const delivered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const open = RoostNativeClient.prototype.stream;
  vi.spyOn(RoostNativeClient.prototype, 'stream').mockImplementation(function (id) {
    const stream = open.call(this, id);
    if (id === `lody-session:${sessionId}`) {
      const readPage = stream.commitMetadataAfter.bind(stream);
      vi.spyOn(stream, 'commitMetadataAfter').mockImplementationOnce(async (...args) => {
        const page = await readPage(...args);
        delivered.resolve();
        await release.promise;
        return page;
      });
    }
    return stream;
  });
  return { delivered: delivered.promise, release: release.resolve };
}

async function assertOwnerInspection(fixture: Awaited<ReturnType<typeof nativeFixture>>) {
  const full = await fixture.backend.readHistory();
  for (const reverse of [false, true]) {
    const response = await fixture.backend.readHistoryInspection!({
      kind: 'readTranscript',
      limit: 3,
      reverse,
    });
    expect(response.success).toBe(true);
    const result = response.result as {
      total: number;
      positions: number[];
      entries: SessionHistoryInput[];
    };
    const visible = full.flatMap((entry, position) =>
      toSessionTranscriptEntries([entry]).length ? [position] : []
    );
    const selected = visible.slice(-3);
    if (reverse) selected.reverse();
    expect(result.total).toBe(visible.length);
    expect(result.positions).toEqual(selected);
    expect(result.entries).toEqual(selected.map((position) => full[position]));
  }
  const first = await fixture.backend.readHistoryInspection!({
    kind: 'readQuerySnapshot',
    transcriptVisibility: true,
  });
  const second = await fixture.backend.readHistoryInspection!({
    kind: 'readQuerySnapshot',
    transcriptVisibility: true,
  });
  expect(second.result).toEqual(first.result);
  expect(second.historyRevision).toBe(first.historyRevision);
  const replay = await fixture.backend.readHistoryInspection!({ kind: 'readReplayPrompt' });
  expect(replay.result).toEqual(buildReplayPromptFromHistory({ history: full }));
}
export { assertOwnerInspection, installRendererCache, pauseFirstReceiptPage };
