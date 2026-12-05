import { Data, Effect, Result } from 'effect';
import { Bytes } from '@lody/e2ee-core';
import type { LedgerView } from '@lody/e2ee-core';
import {
  decodeRecord,
  deviceByTransportKey,
  hashRecordBytes,
  hasVerifiedTip,
  historicalContentIdentity,
} from '@lody/e2ee-core/protocol';
import type { LabCredential } from './credentials';
import { authorizeLabStream } from './gateway';
import { makeLabOperations } from './operation-scope';
import { readBoundedBody } from './bounded-body';

export class LabStreamReadError extends Data.TaggedError('LabStreamReadError')<{
  readonly status: 400 | 403 | 404 | 413 | 502 | 503;
}> {}
const refuse = (status: LabStreamReadError['status']) => new LabStreamReadError({ status });
const hasControlCharacter = (value: string) =>
  Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
/** Owned buffered transport reply, not ledger/content/snapshot authority. The
 * released SDK and public client verifier still own payload admission/cursors. */
export class LabStreamReply extends Data.TaggedClass('LabStreamReply')<{
  readonly status: number;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly body: Uint8Array;
}> {}
const replyHeaders = [
  'content-type',
  'stream-next-offset',
  'stream-snapshot-offset',
  'stream-up-to-date',
  'stream-closed',
  'stream-cursor',
  'stream-extensions',
];
/** Finite read-only local transport. Host supplies actual stored-bearer identity
 * and an independently selected genuine current view. Request headers/URLs never
 * select upstream origin, identity, current authority or snapshot endorsement.
 * Buffer the bounded full body in the same raw lease; abort AND await it before
 * closing the earlier native transport owner. No legacy global keys stream. */
export function makeLabStreamReader(input: {
  readonly genesis: Bytes.GenesisHash;
  readonly baseUrl: string;
  readonly ledger: (signal: AbortSignal) => Effect.Effect<LedgerView, unknown>;
  readonly maxBytes: number;
  readonly fetch?: typeof fetch;
}) {
  return Effect.gen(function* () {
    const anchor = yield* Effect.fromResult(Bytes.genesisHash(input.genesis.toBytes()));
    const org = Buffer.from(anchor.toBytes()).toString('hex');
    const source = yield* Effect.try({
      try: () => {
        const url = new URL(input.baseUrl);
        if (
          url.protocol !== 'http:' ||
          !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
          url.username ||
          url.password ||
          url.pathname !== '/' ||
          url.search ||
          url.hash
        )
          throw refuse(400);
        return url.origin;
      },
      catch: () => refuse(400),
    });
    const maxBytes = input.maxBytes,
      ledger = input.ledger,
      transport = input.fetch ?? fetch;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16 * 1024 * 1024)
      return yield* refuse(400);
    const operations = yield* makeLabOperations();
    const guard = () => {
      if (operations.signal.aborted) throw refuse(503);
    };
    return Object.freeze({
      read: (request: {
        readonly credential: LabCredential;
        readonly method: string;
        readonly stream: string;
        readonly sub?: string;
        readonly snapshotOffset?: string;
        readonly query: string;
      }) =>
        operations.run(
          Effect.gen(function* () {
            const captured = yield* Effect.try({
              try: () => {
                guard();
                if (
                  !['GET', 'HEAD'].includes(request.method) ||
                  !['control', 'loro', 'flock'].includes(request.stream) ||
                  ![undefined, 'bootstrap', 'snapshot'].includes(request.sub)
                )
                  throw refuse(404);
                const snapshotOffset = request.snapshotOffset;
                if (
                  snapshotOffset !== undefined &&
                  (request.sub !== 'snapshot' ||
                    !snapshotOffset.length ||
                    snapshotOffset.length > 256 ||
                    hasControlCharacter(snapshotOffset) ||
                    snapshotOffset === '.' ||
                    snapshotOffset === '..')
                )
                  throw refuse(400);
                const parameters = new URLSearchParams(request.query);
                for (const [key, value] of parameters) {
                  if (
                    !['offset', 'cursor'].includes(key) ||
                    parameters.getAll(key).length !== 1 ||
                    !value.length ||
                    value.length > 256 ||
                    hasControlCharacter(value)
                  )
                    throw refuse(400);
                }
                if ((request.method === 'HEAD' || request.sub !== undefined) && parameters.size)
                  throw refuse(400);
                const device = Result.getOrThrow(
                  Bytes.signingPublicKey(request.credential.device.toBytes())
                );
                const bound =
                  request.credential.genesis === null
                    ? null
                    : Result.getOrThrow(Bytes.genesisHash(request.credential.genesis.toBytes()));
                return {
                  device,
                  bound,
                  method: request.method,
                  stream: request.stream,
                  sub: request.sub,
                  snapshotOffset,
                  query: parameters.toString(),
                };
              },
              catch: (error) => (error instanceof LabStreamReadError ? error : refuse(400)),
            });
            const authorize = () =>
              Effect.gen(function* () {
                yield* Effect.try({ try: guard, catch: () => refuse(503) });
                const view = yield* Effect.uninterruptible(ledger(operations.signal));
                yield* Effect.fromResult(
                  authorizeLabStream({
                    view,
                    authenticatedCredential: { device: captured.device, genesis: captured.bound },
                    requestGenesis: anchor,
                    method: captured.method,
                    stream: captured.stream,
                    sub: captured.sub,
                  })
                );
                yield* Effect.try({ try: guard, catch: () => refuse(503) });
                return view;
              });
            const historicalControlOf = (view: LedgerView) => {
              if (captured.stream !== 'control' || captured.sub !== undefined) return null;
              const state = view.inspectState();
              const active = deviceByTransportKey(state, captured.device);
              if (
                active &&
                state.members.has(Buffer.from(active.membershipId.toBytes()).toString('hex'))
              )
                return null;
              const identity = historicalContentIdentity(view, captured.device);
              return Result.isSuccess(identity) ? identity.success : null;
            };
            const invalidatesIdentity = (
              recordBytes: Uint8Array,
              identity: ReturnType<typeof historicalControlOf> & object
            ) => {
              const decoded = decodeRecord(recordBytes);
              if (Result.isFailure(decoded)) throw refuse(502);
              const body = decoded.success.body;
              if (body.type !== 'ordinary') return false;
              const op = body.operation;
              return (
                ((op.type === 'revokeDevice' || op.type === 'revokeDeviceAndPublishEpoch') &&
                  op.target.equals(identity.deviceId)) ||
                (op.type === 'admitDevice' && op.replaces?.equals(identity.deviceId) === true) ||
                ((op.type === 'removeMember' || op.type === 'removeMemberAndPublishEpoch') &&
                  op.membershipId.equals(identity.memberInstance))
              );
            };
            const verifyRecordAt = (view: LedgerView, index: number, recordBytes: Uint8Array) => {
              const checked = hasVerifiedTip(view, {
                length: index + 1,
                head: hashRecordBytes(recordBytes),
              });
              if (Result.isFailure(checked) || !checked.success) throw refuse(502);
            };
            const readTruncatedControl = (
              view: LedgerView,
              identity: ReturnType<typeof historicalControlOf> & object,
              prior?: LabStreamReply
            ) =>
              Effect.gen(function* () {
                const offsetParam = new URLSearchParams(captured.query).get('offset');
                let startByte = 0;
                if (offsetParam !== null && offsetParam !== '-1') {
                  if (!/^[0-9]{20}$/.test(offsetParam)) return yield* refuse(400);
                  startByte = Number(offsetParam);
                }
                const truncated = yield* Effect.uninterruptible(
                  Effect.tryPromise({
                    try: async () => {
                      guard();
                      const verifyPriorFromZero =
                        prior &&
                        prior.status === 200 &&
                        captured.method === 'GET' &&
                        startByte === 0;
                      if (verifyPriorFromZero) {
                        let pos = 0;
                        let idx = 0;
                        let hitCutoff = false;
                        while (pos < prior.body.length) {
                          if (pos + 4 > prior.body.length) throw refuse(502);
                          const len =
                            ((prior.body[pos]! << 24) |
                              (prior.body[pos + 1]! << 16) |
                              (prior.body[pos + 2]! << 8) |
                              prior.body[pos + 3]!) >>>
                            0;
                          if (len < 1 || len > 8192) throw refuse(502);
                          const end = pos + 4 + len;
                          if (end > prior.body.length) throw refuse(502);
                          const recordBytes = prior.body.subarray(pos + 4, end);
                          verifyRecordAt(view, idx, recordBytes);
                          const invalidated = invalidatesIdentity(recordBytes, identity);
                          pos = end;
                          idx++;
                          if (invalidated) {
                            hitCutoff = true;
                            break;
                          }
                        }
                        const priorUpToDate =
                          prior.headers.find(([name]) => name === 'stream-up-to-date')?.[1] ??
                          'false';
                        return new LabStreamReply({
                          status: 200,
                          headers: [
                            ['content-type', 'application/octet-stream'],
                            ['stream-next-offset', String(pos).padStart(20, '0')],
                            ['stream-up-to-date', hitCutoff ? 'true' : priorUpToDate],
                          ],
                          body: new Uint8Array(prior.body.subarray(0, pos)),
                        });
                      }
                      const offsetToIndex = new Map<number, number>([[0, 0]]);
                      const retained: Uint8Array[] = [];
                      let retainedBytes = 0;
                      let absoluteOffset = 0;
                      let recordIndex = 0;
                      let pending: Uint8Array = new Uint8Array(0);
                      let cutoffIndex: number | null = null;
                      let cutoffOffset: number | null = null;
                      let pageEndOffset: number | null = null;
                      let nextOffset = '-1';
                      const collectBody =
                        captured.method !== 'HEAD' && !(prior && prior.status === 200);
                      for (
                        let page = 0;
                        page < 4096 && cutoffOffset === null && pageEndOffset === null;
                        page++
                      ) {
                        const response = await transport(
                          `${source}/ds/${org}/control?offset=${encodeURIComponent(nextOffset)}`,
                          {
                            method: 'GET',
                            redirect: 'manual',
                            signal: operations.signal,
                            headers: { accept: '*/*' },
                          }
                        );
                        if (response.status !== 200) {
                          await response.body?.cancel();
                          throw refuse(502);
                        }
                        const headerOffset = response.headers.get('stream-next-offset');
                        const upToDate = response.headers.get('stream-up-to-date') === 'true';
                        const streamReader = response.body?.getReader();
                        try {
                          while (streamReader && cutoffOffset === null && pageEndOffset === null) {
                            const chunk = await streamReader.read();
                            if (chunk.done) break;
                            if (!chunk.value.length) continue;
                            pending =
                              pending.length === 0
                                ? chunk.value
                                : Buffer.concat([pending, chunk.value]);
                            let pos = 0;
                            while (pos + 4 <= pending.length) {
                              const len =
                                ((pending[pos]! << 24) |
                                  (pending[pos + 1]! << 16) |
                                  (pending[pos + 2]! << 8) |
                                  pending[pos + 3]!) >>>
                                0;
                              if (len < 1 || len > 8192) throw refuse(502);
                              const end = pos + 4 + len;
                              if (end > pending.length) break;
                              const frame = pending.subarray(pos, end);
                              const recordBytes = frame.subarray(4);
                              verifyRecordAt(view, recordIndex, recordBytes);
                              const invalidated = invalidatesIdentity(recordBytes, identity);
                              const recordStart = absoluteOffset;
                              const recordEnd = absoluteOffset + frame.length;
                              if (collectBody && recordStart >= startByte) {
                                if (retainedBytes + frame.length > maxBytes) {
                                  if (retained.length === 0) throw refuse(413);
                                  pageEndOffset = recordStart;
                                  break;
                                }
                                retainedBytes += frame.length;
                                retained.push(new Uint8Array(frame));
                              }
                              absoluteOffset = recordEnd;
                              recordIndex++;
                              offsetToIndex.set(absoluteOffset, recordIndex);
                              pos = end;
                              if (invalidated) {
                                cutoffIndex = recordIndex - 1;
                                cutoffOffset = absoluteOffset;
                                break;
                              }
                            }
                            pending =
                              pos === pending.length ? new Uint8Array(0) : pending.subarray(pos);
                          }
                        } finally {
                          if (cutoffOffset !== null || pageEndOffset !== null) {
                            await streamReader?.cancel().catch(() => undefined);
                          }
                          streamReader?.releaseLock();
                        }
                        if (cutoffOffset !== null || pageEndOffset !== null) break;
                        if (upToDate) break;
                        if (!headerOffset || headerOffset === nextOffset) throw refuse(502);
                        nextOffset = headerOffset;
                      }
                      if (pageEndOffset !== null) {
                        const pageToken = String(pageEndOffset).padStart(20, '0');
                        return new LabStreamReply({
                          status: 200,
                          headers: [
                            ['content-type', 'application/octet-stream'],
                            ['stream-next-offset', pageToken],
                            ['stream-up-to-date', 'false'],
                          ],
                          body: new Uint8Array(Buffer.concat(retained)),
                        });
                      }
                      if (cutoffIndex === null || cutoffOffset === null) throw refuse(403);
                      const cutoffToken = String(cutoffOffset).padStart(20, '0');
                      const headers: Array<readonly [string, string]> = [
                        ['content-type', 'application/octet-stream'],
                        ['stream-next-offset', cutoffToken],
                        ['stream-up-to-date', 'true'],
                      ];
                      if (captured.method === 'HEAD' || startByte >= cutoffOffset) {
                        return new LabStreamReply({ status: 200, headers, body: new Uint8Array() });
                      }
                      const startIndex = offsetToIndex.get(startByte);
                      if (startIndex === undefined) throw refuse(400);
                      if (prior && prior.status === 200) {
                        let pos = 0;
                        let idx = startIndex;
                        while (pos < prior.body.length && idx <= cutoffIndex) {
                          if (pos + 4 > prior.body.length) throw refuse(502);
                          const len =
                            ((prior.body[pos]! << 24) |
                              (prior.body[pos + 1]! << 16) |
                              (prior.body[pos + 2]! << 8) |
                              prior.body[pos + 3]!) >>>
                            0;
                          if (len < 1 || len > 8192) throw refuse(502);
                          const end = pos + 4 + len;
                          if (end > prior.body.length) throw refuse(502);
                          verifyRecordAt(view, idx, prior.body.subarray(pos + 4, end));
                          pos = end;
                          idx++;
                        }
                        const priorUpToDate =
                          prior.headers.find(([name]) => name === 'stream-up-to-date')?.[1] ??
                          'false';
                        const priorEnd = startByte + pos;
                        return new LabStreamReply({
                          status: 200,
                          headers: [
                            ['content-type', 'application/octet-stream'],
                            ['stream-next-offset', String(priorEnd).padStart(20, '0')],
                            ['stream-up-to-date', idx > cutoffIndex ? 'true' : priorUpToDate],
                          ],
                          body: new Uint8Array(prior.body.subarray(0, pos)),
                        });
                      }
                      const readable = Buffer.concat(retained);
                      return new LabStreamReply({
                        status: 200,
                        headers,
                        body: new Uint8Array(readable),
                      });
                    },
                    catch: (error) => (error instanceof LabStreamReadError ? error : refuse(502)),
                  })
                );
                yield* authorize();
                return truncated;
              });
            const authorizedView = yield* authorize();
            const isHistoricalControlRead = historicalControlOf(authorizedView);
            if (isHistoricalControlRead !== null)
              return yield* readTruncatedControl(authorizedView, isHistoricalControlRead);
            const url = `${source}/ds/${org}/${captured.stream}${captured.sub ? '/' + captured.sub : ''}${captured.snapshotOffset !== undefined ? '/' + encodeURIComponent(captured.snapshotOffset) : ''}${captured.query ? '?' + captured.query : ''}`;
            const result = yield* Effect.uninterruptible(
              Effect.tryPromise({
                try: async () => {
                  guard();
                  let response = await transport(url, {
                    method: captured.method,
                    redirect: 'manual',
                    signal: operations.signal,
                    headers: { accept: '*/*' },
                  });
                  if (response.status === 307) {
                    let target: URL | undefined;
                    try {
                      if (
                        captured.method !== 'GET' ||
                        captured.sub !== 'snapshot' ||
                        captured.snapshotOffset !== undefined
                      )
                        throw refuse(502);
                      const location = response.headers.get('location');
                      if (!location) throw refuse(502);
                      target = new URL(location, url);
                      const prefix = `/ds/${org}/${captured.stream}/snapshot/`,
                        encoded = target.pathname.slice(prefix.length);
                      const offset = decodeURIComponent(encoded);
                      if (
                        target.origin !== source ||
                        target.username ||
                        target.password ||
                        target.search ||
                        target.hash ||
                        !target.pathname.startsWith(prefix) ||
                        !offset.length ||
                        offset.length > 256 ||
                        hasControlCharacter(offset) ||
                        target.pathname !== prefix + encodeURIComponent(offset)
                      )
                        throw refuse(502);
                    } finally {
                      await response.body?.cancel();
                    }
                    response = await transport(target.href, {
                      method: 'GET',
                      redirect: 'manual',
                      signal: operations.signal,
                      headers: { accept: '*/*' },
                    });
                  }
                  if (
                    response.status < 200 ||
                    response.status > 599 ||
                    (response.status >= 300 && response.status < 400)
                  ) {
                    await response.body?.cancel();
                    throw refuse(502);
                  }
                  const bytes = response.body
                    ? await readBoundedBody(response.body, maxBytes)
                    : new Uint8Array();
                  if (bytes === undefined) throw refuse(413);
                  const headers: Array<readonly [string, string]> = [];
                  for (const name of replyHeaders) {
                    const value = response.headers.get(name);
                    if (value !== null) {
                      if (value.length > 1024) throw refuse(502);
                      headers.push([name, value]);
                    }
                  }
                  return new LabStreamReply({
                    status: response.status,
                    headers,
                    body: bytes,
                  });
                },
                catch: (error) => (error instanceof LabStreamReadError ? error : refuse(502)),
              })
            );
            // A role/kind change while transport settles cannot deliver a late authorized
            // payload. These checks do not turn remote headers into a trusted endpoint.
            const afterView = yield* authorize();
            const afterHistorical = historicalControlOf(afterView);
            if (afterHistorical !== null)
              return yield* readTruncatedControl(afterView, afterHistorical, result);
            return result;
          })
        ),
    });
  });
}
