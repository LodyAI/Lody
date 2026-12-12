import { describe, expect, it } from 'vitest';
import { Result } from 'effect';
import { Bytes } from '@lody/e2ee-core/protocol';
import { clientCustodyAad } from '../src/adapters/browser-custody/custody';
import { installedEpochKeyHeader } from '../src/internal/keys/installed-keys';
import { rotationCandidateBindingPrefix } from '../src/internal/keys/publisher';
import { CLIENT_KEY_PURPOSES } from '@lody/e2ee-core/services';
import vector from './device-local-binding-vector.json';
import pq from './pq-signature-vector.json';

const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'));
const toHex = (value: Uint8Array) => Buffer.from(value).toString('hex');
const ok = <A>(r: Result.Result<A, unknown>) => Result.getOrThrow(r);
const genesis = ok(Bytes.genesisHash(bytes(vector.clientCustodyAad.genesisHex)));
const deviceId = ok(Bytes.deviceId(bytes(vector.keyBundle.deviceIdHex)));

describe('device-local bindings pin deviceId(32), never a public key', () => {
  it('derives the fixed deviceId from the pinned KeyBundle, distinct from its transport key', () => {
    const entry = pq.deviceIds.find((item) => item.name === vector.keyBundle.name)!;
    expect(entry.deviceId).toBe(vector.keyBundle.deviceIdHex);
    expect(entry.transportPublicKey).toBe(vector.keyBundle.transportPublicKeyHex);
    expect(vector.keyBundle.deviceIdHex).not.toBe(vector.keyBundle.transportPublicKeyHex);
  });

  it('builds the client-custody AAD with the deviceId slot for every purpose', () => {
    const binding = {
      accountId: vector.clientCustodyAad.accountId,
      workspaceId: vector.clientCustodyAad.workspaceId,
      genesis,
      device: ok(Bytes.signingPublicKey(bytes(vector.keyBundle.transportPublicKeyHex))),
      deviceId,
      installationId: vector.clientCustodyAad.installationId,
    };
    expect(vector.clientCustodyAad.vectors.map((v) => v.purpose)).toEqual([...CLIENT_KEY_PURPOSES]);
    for (const v of vector.clientCustodyAad.vectors) {
      const aad = clientCustodyAad(binding, v.purpose as (typeof CLIENT_KEY_PURPOSES)[number]);
      expect(toHex(aad)).toBe(v.aadHex);
      const swapped = clientCustodyAad(
        { ...binding, deviceId: ok(Bytes.deviceId(bytes(vector.keyBundle.transportPublicKeyHex))) },
        v.purpose as (typeof CLIENT_KEY_PURPOSES)[number]
      );
      expect(toHex(swapped)).not.toBe(v.aadHex);
    }
  });

  it('builds the 161-byte InstalledEpochKeyBody header with the deviceId slot', () => {
    const v = vector.installedEpochKey;
    const body = installedEpochKeyHeader(
      genesis,
      deviceId,
      v.epoch,
      ok(Bytes.epochCommitment(bytes(v.commitmentHex)))
    );
    body.set(bytes(v.epochKeyHex), body.length - 32);
    expect(body.length).toBe(161);
    expect(toHex(body)).toBe(v.bodyHex);
    const swapped = installedEpochKeyHeader(
      genesis,
      ok(Bytes.deviceId(bytes(vector.keyBundle.transportPublicKeyHex))),
      v.epoch,
      ok(Bytes.epochCommitment(bytes(v.commitmentHex)))
    );
    swapped.set(bytes(v.epochKeyHex), swapped.length - 32);
    expect(toHex(swapped)).not.toBe(v.bodyHex);
  });

  it('builds the RotationCandidateBody binding prefix with the deviceId slot', () => {
    const prefix = rotationCandidateBindingPrefix(genesis, deviceId);
    expect(toHex(prefix)).toBe(vector.rotationCandidate.bindingPrefixHex);
    expect(prefix.length).toBe(99);
  });
});
