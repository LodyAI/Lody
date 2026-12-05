import { Effect } from 'effect';
import { Bytes } from '@lody/e2ee-core';
import { StreamsClient } from '@loro-dev/streams-client';
import { LabContentGatewayError } from './content-gateway';
import { makeLabSdkOwner } from './sdk-owner';

export const makeLabRiverrunSnapshotBoundary = Effect.fnUntraced(function* (input: {
  readonly baseUrl: string;
  readonly genesis: Bytes.GenesisHash;
  readonly model: 'loro' | 'flock';
  readonly fetch?: typeof fetch;
}) {
  const model = input.model,
    transport = input.fetch ?? fetch;
  const genesis = yield* Effect.fromResult(Bytes.genesisHash(input.genesis.toBytes()));
  const origin = yield* Effect.try({
    try: () => new URL(input.baseUrl),
    catch: () => new LabContentGatewayError({ status: 400 }),
  });
  if (
    !['http:', 'https:'].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    origin.pathname !== '/' ||
    !['loro', 'flock'].includes(model)
  )
    return yield* new LabContentGatewayError({ status: 400 });
  const stream = `${Buffer.from(genesis.toBytes()).toString('hex')}/${model}`;
  const client = new StreamsClient({
    url: new URL(`/ds/${stream}`, origin).href,
    fetch: (request, init) => transport(request, { ...init, redirect: 'error' }),
    retry: { maxAttempts: 1 },
  });
  const native = yield* makeLabSdkOwner(({ signal }) => ({ signal, close: async () => undefined }));
  return (offset: string) => {
    if (!/^\d{20}$/u.test(offset)) return Effect.fail(new LabContentGatewayError({ status: 409 }));
    return native
      .invoke(async ({ signal }) => {
        const page = await client.readBackward({ before: offset, limitBytes: 1, signal });
        if (!page.ok) {
          if (page.result.code === 'bad_request' || page.result.code === 'gone') return false;
          throw page.result;
        }
        const last = page.result.frames.at(-1);
        if (last) return !last.continuesAfter;
        if (page.result.atStart) return true;
        // An empty page at the retention floor needs the native snapshot's position.
        const head = await client.head({ signal });
        if (!head.ok) throw head.result;
        return head.result.snapshotOffset === offset;
      })
      .pipe(Effect.mapError(() => new LabContentGatewayError({ status: 502 })));
  };
});
