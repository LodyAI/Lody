import { describe, expect, it } from 'vitest';
import { Effect, Result } from 'effect';
import * as P from '@lody/e2ee-core/protocol';
import vector from './notification-v1-vector.json';
import { testDevice } from './ledger-devices';

// Protected assumption: a push relay holding only ciphertext cannot read, swap or replay a
// notification; a device holding only the derived notification subkey can open it, and the
// bytes agree with the independent Python reference clients (Swift/Kotlin) check against.
const bytes = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');
const epochKey = Result.getOrThrow(P.Bytes.epochKey(bytes(vector.epochKey)));
const scopeOf = (epoch: number) => ({ genesis: vector.genesis, epoch });

describe('notification frame vector (purpose 11)', () => {
  for (const [name, row] of Object.entries(vector.cases)) {
    it(`${name}: derived subkey matches the reference and opens the reference frame`, () => {
      const key = Result.getOrThrow(P.deriveNotificationKey(scopeOf(row.epoch), epochKey));
      expect(hex(key)).toBe(row.notificationKey);
      const opened = Result.getOrThrow(
        P.openNotificationContentWithKey({
          scope: scopeOf(row.epoch),
          key,
          frame: bytes(row.frame),
          recipientUserId: vector.recipientUserId,
          eventId: vector.eventId,
        })
      );
      expect(hex(Result.getOrThrow(P.encodeNotificationBody(opened)))).toBe(row.plaintext);
    });
    it(`${name}: reference binding bytes equal ours`, () => {
      expect(
        hex(Result.getOrThrow(P.notificationBinding(vector.recipientUserId, vector.eventId)))
      ).toBe(row.binding);
    });
  }

  it('rejects a frame replayed for another recipient, event, or epoch', () => {
    const row = vector.cases.ascii;
    const key = Result.getOrThrow(P.deriveNotificationKey(scopeOf(row.epoch), epochKey));
    const open = (over: Partial<{ recipientUserId: string; eventId: string; epoch: number }>) =>
      P.openNotificationContentWithKey({
        scope: scopeOf(over.epoch ?? row.epoch),
        key,
        frame: bytes(row.frame),
        recipientUserId: over.recipientUserId ?? vector.recipientUserId,
        eventId: over.eventId ?? vector.eventId,
      });
    expect(Result.isFailure(open({ recipientUserId: 'user-other' }))).toBe(true);
    expect(Result.isFailure(open({ eventId: 'turn-event-2' }))).toBe(true);
    expect(Result.isFailure(open({ epoch: row.epoch + 1 }))).toBe(true);
  });

  it('rejects a tampered ciphertext and a key from a different epoch', () => {
    const row = vector.cases.ascii;
    const frame = bytes(row.frame);
    frame[80] ^= 1;
    const key = Result.getOrThrow(P.deriveNotificationKey(scopeOf(row.epoch), epochKey));
    const args = {
      scope: scopeOf(row.epoch),
      recipientUserId: vector.recipientUserId,
      eventId: vector.eventId,
    };
    expect(Result.isFailure(P.openNotificationContentWithKey({ ...args, key, frame }))).toBe(true);
    const other = Result.getOrThrow(P.deriveNotificationKey(scopeOf(row.epoch + 1), epochKey));
    expect(
      Result.isFailure(
        P.openNotificationContentWithKey({ ...args, key: other, frame: bytes(row.frame) })
      )
    ).toBe(true);
  });
});

describe('notification body and signed seal/open', () => {
  it('enforces the byte caps that keep the push payload under 4 KB', () => {
    const ok = { title: 'あ'.repeat(80), body: 'あ'.repeat(200) };
    expect(Result.isSuccess(P.encodeNotificationBody(ok))).toBe(true);
    expect(Result.isFailure(P.encodeNotificationBody({ ...ok, title: 'あ'.repeat(81) }))).toBe(
      true
    );
    expect(Result.isFailure(P.encodeNotificationBody({ ...ok, body: 'あ'.repeat(201) }))).toBe(
      true
    );
    const frameBytes = 175 + P.MAX_NOTIFICATION_TITLE_BYTES + P.MAX_NOTIFICATION_BODY_BYTES + 40;
    expect(Math.ceil((frameBytes * 4) / 3)).toBeLessThan(1500);
  });

  it('a signed sealed frame opens with both the signer path and the subkey path', async () => {
    const signer = testDevice(31);
    const scope = P.notificationScope(scopeOf(5));
    const body = { title: 'Done', body: 'All good' };
    const additionalData = Result.getOrThrow(P.notificationBinding('u1', 'e1'));
    const frame = await Effect.runPromise(
      P.sealNotificationContent({
        scope,
        epochKey,
        signer: signer.ledgerSigner,
        plaintext: Result.getOrThrow(P.encodeNotificationBody(body)),
        additionalData,
      })
    );
    const viaSigner = await Effect.runPromise(
      P.openNotificationContent({
        scope,
        epochKey,
        expectedSigner: {
          deviceId: hex(signer.deviceId.toBytes()),
          signingPublicKey: signer.bundle.signingPublicKey,
        },
        frame,
        additionalData,
      })
    );
    expect(Result.getOrThrow(P.decodeNotificationBody(viaSigner))).toEqual(body);
    const key = Result.getOrThrow(P.deriveNotificationKey(scopeOf(5), epochKey));
    expect(
      Result.getOrThrow(
        P.openNotificationContentWithKey({
          scope: scopeOf(5),
          key,
          frame,
          recipientUserId: 'u1',
          eventId: 'e1',
        })
      )
    ).toEqual(body);
  });
});
