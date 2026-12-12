import { Effect, Result } from 'effect';
import { decodeRecord, hashRecordBytes } from '@lody/e2ee-core/protocol';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyEpochKeyBytes, disposeEpochKey } from '../../src/internal/foundation/epoch-key';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FIXTURE_CANDIDATE,
  FIXTURE_DISTRIBUTION,
  FIXTURE_FILES,
  FIXTURE_RECEIVE,
  FIXTURE_REPAIR,
  openStores,
} from './state';

const fixture = fileURLToPath(new URL('./state', import.meta.url));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('device-local E2EE state written by the previous format version still opens', () => {
  it('opens every Node store committed by the previous release and decrypts its installed key', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'e2ee-previous-'));
    dirs.push(directory);
    cpSync(fixture, directory, { recursive: true });
    expect(FIXTURE_FILES.length).toBe(7);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* openStores(directory, 'open');
          const key = yield* s.keys.read(0);
          expect(copyEpochKeyBytes(key)).toEqual(copyEpochKeyBytes(s.f.secret));
          disposeEpochKey(key);
          expect(yield* s.receive.load(FIXTURE_RECEIVE.id)).toMatchObject({
            id: FIXTURE_RECEIVE.id,
            phase: 'Install',
          });
          expect(yield* s.repair.load(FIXTURE_REPAIR.id)).toMatchObject({
            id: FIXTURE_REPAIR.id,
            phase: 'Pending',
          });
          expect(yield* s.distribution.load(FIXTURE_DISTRIBUTION.id)).toMatchObject({
            id: FIXTURE_DISTRIBUTION.id,
            phase: 'Pending',
          });
          expect(yield* s.candidates.active()).toMatchObject({
            id: FIXTURE_CANDIDATE.id,
            binding: 'current',
          });
          const feed = yield* s.feed.load(16);
          expect(feed?.originCount).toBe(1);
          const origin = Result.getOrThrow(decodeRecord(feed!.origin));
          expect(origin).toBeDefined();
          expect(hashRecordBytes(feed!.origin).toBytes()).toEqual(s.f.context.genesis.toBytes());
          expect((yield* s.pin.read())?.length).toBe(s.f.records().length);
        })
      )
    );
  });
});
