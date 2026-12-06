import { Effect, Fiber, Result } from 'effect';
import { describe, expect, it } from 'vitest';
import { snapshotDownloadBudget } from '@lody/e2ee-core/protocol';
import { upgradeHaltOf } from '@lody/e2ee-core';
import {
  readSnapshotChunk,
  readSnapshotManifest,
  type SnapshotRouteAccess,
} from '../src/snapshot-reader';
import vector from '../../e2ee-core/test/ledger-v2-vector.json';

const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));
const snapshot = vector.snapshotV7;
const manifestBytes = fromHex(snapshot.manifestHex);
const snapshotBytes = fromHex(snapshot.snapshotHex);
const digest = fromHex(snapshot.stateDigest);
const budget = Result.getOrThrow(snapshotDownloadBudget(129));

/** One streamed reply: `pieces` are enqueued on demand; `pulled` counts body reads. */
function reply(
  pieces: Uint8Array[],
  headers: Record<string, string>,
  status = 200,
  endless = false
) {
  const state = { pulled: 0, cancelled: false };
  const queue = [...pieces];
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.pulled++;
      const next = queue.shift();
      if (next) controller.enqueue(next);
      else if (endless) controller.enqueue(new Uint8Array(1024).fill(7));
      else controller.close();
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { response: new Response(body, { status, headers }), state };
}

function route(replies: Record<string, () => Response>) {
  const seen: { url: string; headers: Headers }[] = [];
  const fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push({ url: url.pathname, headers: new Headers(init?.headers) });
    const make = replies[url.pathname];
    return make ? make() : new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
  const access: SnapshotRouteAccess = {
    origin: 'https://deployment.example',
    workspaceId: 'ws 1',
    stateDigest: snapshot.stateDigest,
    sessionToken: 'session',
    credential: 'device-credential',
    fetch,
  };
  return { access, seen };
}
const manifestPath = `/e2ee/workspaces/ws%201/snapshots/${snapshot.stateDigest}/manifest`;
const chunkPath = `/e2ee/workspaces/ws%201/snapshots/${snapshot.stateDigest}/chunks/0`;
const code = (result: Result.Result<unknown, { readonly code: string }>) =>
  Result.isFailure(result) ? result.failure.code : 'ok';
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.result(effect));
const length = (bytes: Uint8Array) => ({ 'content-length': String(bytes.length) });

describe('checkpoint snapshot HTTP reader', () => {
  it('streams the independent manifest and chunk with the route contract headers', async () => {
    const { access, seen } = route({
      [manifestPath]: () => reply([manifestBytes], length(manifestBytes)).response,
      [chunkPath]: () =>
        reply(
          [snapshotBytes.subarray(0, 1000), snapshotBytes.subarray(1000)],
          length(snapshotBytes)
        ).response,
    });
    const { download } = Result.getOrThrow(await run(readSnapshotManifest(access, budget, digest)));
    Result.getOrThrow(await run(readSnapshotChunk(access, download)));
    expect(Result.getOrThrow(download.complete())).toEqual(snapshotBytes);
    expect(seen.map((row) => row.url)).toEqual([manifestPath, chunkPath]);
    expect(seen[0]!.headers.get('authorization')).toBe('Bearer session');
    expect(seen[0]!.headers.get('x-lody-e2ee-credential')).toBe('device-credential');
  });

  it('refuses a missing or over-budget Content-Length before reading the body', async () => {
    const missing = reply([manifestBytes], {});
    const tooLong = reply([manifestBytes], { 'content-length': String(64 + 32 + 1) });
    for (const [served, expected] of [
      [missing, 'missing-length'],
      [tooLong, 'oversize'],
    ] as const) {
      const { access } = route({ [manifestPath]: () => served.response });
      expect(code(await run(readSnapshotManifest(access, budget, digest)))).toBe(expected);
      expect(served.state.pulled).toBeLessThanOrEqual(1);
      expect(served.state.cancelled).toBe(true);
    }
  });

  it('aborts a body that runs past its Content-Length and refuses a short one', async () => {
    const overrun = reply([manifestBytes], length(manifestBytes), 200, true);
    const { access } = route({ [manifestPath]: () => overrun.response });
    expect(code(await run(readSnapshotManifest(access, budget, digest)))).toBe('oversize');
    expect(overrun.state.pulled).toBeLessThan(8);
    const short = route({
      [manifestPath]: () => reply([manifestBytes.subarray(1)], length(manifestBytes)).response,
    });
    expect(code(await run(readSnapshotManifest(short.access, budget, digest)))).toBe('truncated');
  });

  it('charges a rejected chunk against the budget and refuses a retry it can no longer cover before requesting it', async () => {
    const tampered = new Uint8Array(snapshotBytes);
    tampered[3]! ^= 1;
    let served = 0;
    const second = { state: { pulled: 0, cancelled: false } };
    const { access } = route({
      [manifestPath]: () => reply([manifestBytes], length(manifestBytes)).response,
      [chunkPath]: () => {
        if (served++ === 0) return reply([tampered], length(tampered)).response;
        const next = reply([], length(snapshotBytes), 200, true);
        second.state = next.state;
        return next.response;
      },
    });
    const tight = snapshot.totalBytes + 4096;
    const { download } = Result.getOrThrow(await run(readSnapshotManifest(access, tight, digest)));
    expect(code(await run(readSnapshotChunk(access, download)))).toBe('invalid');
    expect(download.consumed()).toBe(snapshot.totalBytes);
    expect(download.remaining()).toBe(0);
    expect(code(await run(readSnapshotChunk(access, download)))).toBe('oversize');
    expect(served).toBe(1);
    expect(second.state.pulled).toBe(0);
    expect(download.consumed()).toBe(snapshot.totalBytes);
    expect(download.retained()).toBe(0);
  });

  it('reports a missing snapshot as not-found', async () => {
    const { access } = route({});
    expect(code(await run(readSnapshotManifest(access, budget, digest)))).toBe('not-found');
  });

  it('charges bytes that run past the Content-Length before refusing them', async () => {
    const { access } = route({
      [manifestPath]: () => reply([manifestBytes], length(manifestBytes)).response,
      [chunkPath]: () =>
        reply([snapshotBytes, new Uint8Array(1000)], length(snapshotBytes)).response,
    });
    const { download } = Result.getOrThrow(await run(readSnapshotManifest(access, budget, digest)));
    expect(code(await run(readSnapshotChunk(access, download)))).toBe('oversize');
    expect(download.consumed()).toBeGreaterThan(snapshot.totalBytes);
  });

  it('refuses a compressed response before reading it', async () => {
    const served = reply([manifestBytes], { ...length(manifestBytes), 'content-encoding': 'gzip' });
    const { access } = route({ [manifestPath]: () => served.response });
    expect(code(await run(readSnapshotManifest(access, budget, digest)))).toBe('encoded');
    expect(served.state.pulled).toBeLessThanOrEqual(1);
  });

  it('keeps the upgrade halt of a newer manifest version', async () => {
    const newer = new Uint8Array(manifestBytes);
    newer[1] = 8;
    const { access } = route({ [manifestPath]: () => reply([newer], length(newer)).response });
    const result = await run(readSnapshotManifest(access, budget, digest));
    expect(code(result)).toBe('upgrade-required');
    expect(Result.isFailure(result) && upgradeHaltOf(result.failure)).not.toBe(undefined);
  });

  it('passes the server refusal code through, reading at most a small refusal body', async () => {
    const revoked = new TextEncoder().encode(JSON.stringify({ code: 'e2ee_device_revoked' }));
    const huge = new TextEncoder().encode(
      JSON.stringify({ code: 'e2ee_device_revoked', pad: 'x'.repeat(4096) })
    );
    for (const [body, detail] of [
      [revoked, 'e2ee_device_revoked'],
      [huge, '403'],
    ] as const) {
      const { access } = route({
        [manifestPath]: () => reply([body], { 'content-type': 'application/json' }, 403).response,
      });
      const result = await run(readSnapshotManifest(access, budget, digest));
      expect(Result.isFailure(result) && result.failure.code).toBe('refused');
      expect(Result.isFailure(result) && result.failure.detail).toBe(detail);
    }
  });

  it('aborts the request and charges nothing more once the read is interrupted', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let requestSignal: AbortSignal | undefined;
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        pulls++;
        if (pulls > 1) await gate;
        controller.enqueue(snapshotBytes.subarray(0, 1000));
      },
    });
    const { access } = route({
      [manifestPath]: () => reply([manifestBytes], length(manifestBytes)).response,
    });
    const { download } = Result.getOrThrow(await run(readSnapshotManifest(access, budget, digest)));
    const chunked: SnapshotRouteAccess = {
      ...access,
      fetch: (async (_input: URL | RequestInfo, init?: RequestInit) => {
        requestSignal = init?.signal ?? undefined;
        return new Response(body, { headers: length(snapshotBytes) });
      }) as typeof globalThis.fetch,
    };
    const fiber = Effect.runFork(readSnapshotChunk(chunked, download));
    while (download.consumed() < 1000) await Promise.resolve();
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(requestSignal?.aborted).toBe(true);
    release();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(download.consumed()).toBe(1000);
  });
});
