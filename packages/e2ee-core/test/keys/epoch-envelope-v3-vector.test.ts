import { describe, expect, it } from 'vitest';
import { Effect, Result } from 'effect';
import * as Bytes from '../../src/internal/foundation/bytes';
import { createEncryptionHandle } from '../../src/internal/foundation/encryption-handle';
import { copyEpochKeyBytes } from '../../src/internal/foundation/epoch-key';
import { epochHpkeAad, openEpochKeyHpke } from '../../src/internal/crypto/hpke';
import { verifyDeviceSignature, verifyP384Sync } from '../../src/internal/crypto/p384';
import {
  authenticateEpochEnvelopeSignature,
  claimedEnvelopeSender,
} from '../../src/internal/keys/envelope';
import { commitEpochKey } from '../../src/internal/keys/history';
import * as Reports from '../../src/internal/keys/reports';
import { epochStagingRequestSigningBytes, type EpochStagingRequest } from '../../src/host/staging';
import vector from '../epoch-envelope-v3-vector.json';

/**
 * Independent Python reference (formats-v1 §13, §15): the TypeScript encoders and
 * verifiers must reproduce and accept exactly these bytes, and reject every tampered,
 * retired-domain, high-S and out-of-bounds case.
 */
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'));
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');
const ok = <A, E>(result: Result.Result<A, E>) => Result.getOrThrow(result);
const genesis = ok(Bytes.genesisHash(bytes(vector.actors.genesis)));
const sender = ok(Bytes.deviceId(bytes(vector.actors.senderDeviceId)));
const senderKey = bytes(vector.actors.senderSigningPublicKey);
const env = vector.epochEnvelopes;
const contextFor = (recipient: string) => ({
  genesis,
  epoch: ok(Bytes.epochNumber(env.epoch)),
  sender,
  recipient: ok(Bytes.deviceId(bytes(recipient))),
});

describe('epoch-env/v3 vector', () => {
  it('reproduces the AAD and opens every valid envelope to the committed key', async () => {
    expect(env.domain).toBe('lody-e2ee/epoch-env/v3\0');
    for (const row of env.validCases) {
      const context = contextFor(row.recipientDeviceId);
      const frame = bytes(row.frame);
      expect(hex(ok(epochHpkeAad(context)))).toBe(row.aad);
      expect(hex(frame)).toBe(row.aad + row.enc + row.ct + row.signature);
      expect(Reports.mailboxDigest(frame)).toBe(row.frameDigest);
      expect(hex(claimedEnvelopeSender(frame)!.toBytes())).toBe(vector.actors.senderDeviceId);
      expect(ok(Reports.envelopeRouting(frame))).toEqual({
        genesis: vector.actors.genesis,
        epoch: env.epoch,
        sender: vector.actors.senderDeviceId,
        recipient: row.recipientDeviceId,
      });
      const payload = ok(authenticateEpochEnvelopeSignature(context, senderKey, frame));
      expect(hex(payload.enc)).toBe(row.enc);
      expect(hex(payload.ct)).toBe(row.ct);
      const handle = ok(createEncryptionHandle(bytes(row.recipientEncryptionSeed)));
      const key = await Effect.runPromise(
        openEpochKeyHpke(
          handle.encryption,
          ok(Bytes.encryptionPublicKey(bytes(row.recipientEncryptionPublicKey))),
          context,
          payload
        )
      );
      expect(hex(copyEpochKeyBytes(key))).toBe(env.epochKey);
      expect(hex(ok(commitEpochKey(genesis, env.epoch, key)).toBytes())).toBe(env.commitment);
      // The same frame is bound to its recipient: another recipient's context rejects it.
      const other = env.validCases.find((item) => item !== row)!;
      expect(
        Result.isFailure(
          authenticateEpochEnvelopeSignature(contextFor(other.recipientDeviceId), senderKey, frame)
        )
      ).toBe(true);
    }
  });
  it('rejects tampered, retired-domain, high-S and oversize frames', () => {
    const context = contextFor(env.validCases[0]!.recipientDeviceId);
    expect(env.invalidCases.map((row) => row.name)).toEqual([
      'tampered-ct',
      'wrong-domain-v2',
      'high-s-signature',
      'oversize-frame-2049b',
    ]);
    for (const row of env.invalidCases)
      expect(
        Result.isFailure(authenticateEpochEnvelopeSignature(context, senderKey, bytes(row.frame)))
      ).toBe(true);
    expect(claimedEnvelopeSender(bytes(env.invalidCases[3]!.frame))).toBeUndefined();
  });
});

describe('key-installed/v2 vector', () => {
  const reports = vector.installationReports;
  it('decodes, re-encodes and verifies both report sources', () => {
    expect(hex(Reports.INSTALLATION_REPORT_DOMAIN)).toBe(
      hex(new TextEncoder().encode(reports.domain))
    );
    const tags = new Set<string>();
    for (const row of reports.validCases) {
      const decoded = ok(Reports.decodeInstallationReport(bytes(row.envelopeHex)));
      tags.add(decoded.context.source._tag);
      expect(hex(decoded.body)).toBe(row.bodyHex);
      expect(hex(decoded.recipient.toBytes())).toBe(row.recipientDeviceId);
      expect(decoded.context).toMatchObject({
        genesis: vector.actors.genesis,
        recipient: row.recipientDeviceId,
        revision: row.revision,
      });
      expect(hex(ok(Reports.installationBody(decoded.context)))).toBe(row.bodyHex);
      expect(hex(ok(Reports.encodeInstallationReport(decoded.context, decoded.signature)))).toBe(
        row.envelopeHex
      );
      expect(
        Result.isSuccess(
          verifyDeviceSignature(
            bytes(row.recipientSigningPublicKey),
            Reports.INSTALLATION_REPORT_DOMAIN,
            decoded.body,
            bytes(row.signature)
          )
        )
      ).toBe(true);
    }
    expect([...tags].sort()).toEqual(['Envelope', 'LocalPublication']);
  });
  it('rejects retired versions and domains, high-S and tampered bodies', () => {
    for (const row of reports.invalidCases) {
      const decoded = Reports.decodeInstallationReport(bytes(row.envelopeHex));
      if (row.name === 'wrong-body-version-1') {
        expect(Result.isFailure(decoded)).toBe(true);
        continue;
      }
      if (row.name === 'source-1-non-publisher-signer') {
        // A well-formed claim: only the ledger-bound `checkLocalPublication` rejects it,
        // because the publication record's signer is not this recipient.
        const claim = ok(decoded);
        expect(claim.context.source._tag).toBe('LocalPublication');
        expect(claim.context.recipient).not.toBe(vector.actors.senderDeviceId);
        continue;
      }
      const keys: string[] = [
        ...('recipientSigningPublicKey' in row ? [row.recipientSigningPublicKey!] : []),
        ...reports.validCases.map((item) => item.recipientSigningPublicKey),
      ];
      for (const key of keys)
        expect(
          Result.isSuccess(decoded) &&
            Result.isSuccess(
              verifyDeviceSignature(
                bytes(key),
                Reports.INSTALLATION_REPORT_DOMAIN,
                decoded.success.body,
                decoded.success.signature
              )
            )
        ).toBe(false);
    }
  });
});

describe('epoch-staging-request/v2 vector', () => {
  const staging = vector.stagingRequests;
  type Tuple = readonly (string | number | (readonly string[])[])[];
  const requestOf = (tuple: Tuple): EpochStagingRequest => {
    const key = {
      genesis: tuple[2] as string,
      epoch: tuple[3] as number,
      commitment: tuple[4] as string,
      recordHash: tuple[5] as string,
    };
    return tuple[0] === 'stage'
      ? {
          operation: 'stage',
          workspaceId: tuple[1] as string,
          group: {
            ...key,
            recordHex: tuple[6] as string,
            envelopes: (tuple[7] as (readonly string[])[]).map(([recipient, frameHex]) => ({
              recipient: recipient!,
              frameHex: frameHex!,
            })),
          },
        }
      : {
          operation: 'delete',
          workspaceId: tuple[1] as string,
          key,
          occupied: { epoch: tuple[6] as number, commitment: tuple[7] as string },
        };
  };
  const domain = new TextEncoder().encode(staging.domain);
  it('signs exactly the domain and JSON tuple, including a tag 12 stage', () => {
    expect(staging.signerDeviceId).toBe(vector.actors.senderDeviceId);
    for (const row of staging.validCases) {
      const signed = epochStagingRequestSigningBytes(requestOf(row.tuple as Tuple));
      expect(Buffer.from(signed.subarray(0, domain.length)).toString()).toBe(staging.domain);
      expect(Buffer.from(signed.subarray(domain.length)).toString()).toBe(row.signingPayloadUtf8);
      expect(
        Result.isSuccess(
          verifyP384Sync(bytes(staging.signerSigningPublicKey), signed, bytes(row.signature))
        )
      ).toBe(true);
    }
  });
  it('rejects unsorted or empty rows, the retired domain and a changed commitment', () => {
    for (const row of staging.invalidCases) {
      const request = requestOf(row.tuple as Tuple);
      if (row.name === 'stage-empty-recipients') {
        expect(() => epochStagingRequestSigningBytes(request)).toThrow(TypeError);
        continue;
      }
      expect(
        Result.isSuccess(
          verifyP384Sync(
            bytes(staging.signerSigningPublicKey),
            epochStagingRequestSigningBytes(request),
            bytes(row.signature)
          )
        )
      ).toBe(false);
    }
  });
});
