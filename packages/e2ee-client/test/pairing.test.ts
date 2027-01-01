import { describe, expect, it } from 'vitest';
import { Effect, Result } from 'effect';
import { sha256 } from '@noble/hashes/sha2.js';
import hpke from '../../e2ee-core/test/hpke-vector.json';
import {
  Bytes,
  hashRecordBytes,
  prepareDeviceAdmission,
  signDeviceCredentialBinding,
} from '@lody/e2ee-core/protocol';
import { credentialPacket, openCredentialPacket } from '../src/identity';
import { envelopeFixture } from '../../e2ee-core/test/keys/fixture';
import {
  PersonalPairingOfferSchema,
  decodePersonalRequest,
  verifyPersonalOffer,
  verifyPersonalRequest,
} from '../src/pairing';
import {
  MemberOfferSchema,
  computeMemberJoinRequestMac,
  generateMemberLinkSecret,
  memberOfferCheckpoint,
  memberCheckpointHolds,
  memberOfferWithGenesis,
  memberPairingOffer,
  memberSafetyNumber,
  parseMemberLinkSecret,
  signMemberOffer,
  verifyMemberJoinRequestMac,
  verifyMemberOffer,
} from '../src/member';

describe('shared desktop and portable personal pairing proofs', () => {
  it('validates personal pairing offers with optional paired checkpoint anchors', () => {
    const f = envelopeFixture();
    const baseOffer = {
      version: 1 as const,
      workspaceId: 'workspace-A',
      genesisHash: Buffer.from(f.context.genesis.toBytes()).toString('hex'),
      genesisRecordHex: Buffer.from(f.genesisRecord).toString('hex'),
      endorser: Buffer.from(f.owner.raw).toString('hex'),
      membershipId: '0a'.repeat(16),
      pairingSessionId: '11'.repeat(16),
    };
    const withoutCheckpoint = PersonalPairingOfferSchema.parse(baseOffer);
    expect(Result.isSuccess(verifyPersonalOffer(withoutCheckpoint))).toBe(true);
    const withCheckpoint = PersonalPairingOfferSchema.parse({
      ...baseOffer,
      checkpointPosition: 0,
      checkpointHash: baseOffer.genesisHash,
    });
    expect(Result.isSuccess(verifyPersonalOffer(withCheckpoint))).toBe(true);
    expect(
      PersonalPairingOfferSchema.safeParse({ ...baseOffer, checkpointPosition: 0 }).success
    ).toBe(false);
    expect(
      PersonalPairingOfferSchema.safeParse({
        ...baseOffer,
        checkpointHash: baseOffer.genesisHash,
      }).success
    ).toBe(false);
    expect(
      PersonalPairingOfferSchema.safeParse({
        ...baseOffer,
        checkpointPosition: 1,
        checkpointHash: baseOffer.genesisHash,
      }).success
    ).toBe(false);
    expect(() => decodePersonalRequest('00')).toThrow();
  });
  it('verifies possession and credential proofs for both protection disclosures without treating them as approval', async () => {
    const f = envelopeFixture(),
      hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
    const offer = PersonalPairingOfferSchema.parse({
      version: 1,
      workspaceId: 'workspace-A',
      genesisHash: hex(f.context.genesis.toBytes()),
      genesisRecordHex: hex(f.genesisRecord),
      endorser: hex(f.owner.raw),
      membershipId: '0a'.repeat(16),
      pairingSessionId: '11'.repeat(16),
    });
    const proof = await Effect.runPromise(
      prepareDeviceAdmission({
        genesis: f.context.genesis,
        membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(10))),
        kind: 'personal',
        signer: f.phone.ledgerSigner,
      })
    );
    const credentialHash = sha256(new Uint8Array(32).fill(0x73));
    const bound = await Effect.runPromise(
      signDeviceCredentialBinding({
        genesis: f.context.genesis,
        pairingSessionId: new Uint8Array(16).fill(0x11),
        credentialHash,
        signer: f.phone.ledgerSigner,
      })
    );
    const request = {
      ...offer,
      deviceId: hex(f.phone.deviceId.toBytes()),
      signingPublicKey: hex(f.phone.raw),
      encryptionPublicKey: hpke.epoch.pkR,
      credentialHash: hex(credentialHash),
      possessionEvidence: hex(proof.evidence),
      bindingSignature: hex(bound),
      protection: 'os-keystore',
    };
    const encode = (value: unknown) => hex(new TextEncoder().encode(JSON.stringify(value)));
    for (const protection of ['os-keystore', 'web-crypto'])
      expect(
        Result.isSuccess(verifyPersonalRequest(offer, encode({ ...request, protection })))
      ).toBe(true);
    for (const wrong of [
      { workspaceId: 'other' },
      { membershipId: '22'.repeat(16) },
      { genesisHash: '33'.repeat(32) },
      { encryptionPublicKey: '44'.repeat(32) },
      { signingPublicKey: hex(f.owner.raw) },
      { credentialHash: '55'.repeat(32) },
      { bindingSignature: '00'.repeat(96) },
      { deviceId: hex(f.owner.deviceId.toBytes()) },
      { possessionEvidence: hex(proof.evidence).slice(0, -2) + '00' },
      { protection: 'file' },
      { checkpointPosition: 0, checkpointHash: offer.genesisHash },
    ])
      expect(Result.isFailure(verifyPersonalRequest(offer, encode({ ...request, ...wrong })))).toBe(
        true
      );
    const pinnedOffer = { ...offer, checkpointPosition: 0, checkpointHash: offer.genesisHash };
    expect(Result.isFailure(verifyPersonalRequest(pinnedOffer, encode(request)))).toBe(true);
    expect(
      Result.isSuccess(
        verifyPersonalRequest(
          pinnedOffer,
          encode({ ...request, checkpointPosition: 0, checkpointHash: offer.genesisHash })
        )
      )
    ).toBe(true);
  });

  it('authenticates retained offer pins in the protected credential package, excluding only retry session identity', () => {
    const f = envelopeFixture(),
      hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
    const binding = {
      accountId: 'account',
      workspaceId: 'workspace-A',
      genesis: f.context.genesis,
      device: f.phone.publicKey,
      deviceId: Result.getOrThrow(Bytes.deviceId(new Uint8Array(32).fill(0x1d))),
      installationId: '44'.repeat(32),
    };
    const offer = PersonalPairingOfferSchema.parse({
      version: 1,
      workspaceId: binding.workspaceId,
      genesisHash: hex(binding.genesis.toBytes()),
      genesisRecordHex: hex(f.genesisRecord),
      endorser: hex(f.owner.raw),
      membershipId: '0a'.repeat(16),
      pairingSessionId: '11'.repeat(16),
    });
    const credential = new Uint8Array(32).fill(0x73);
    const packet = Result.getOrThrow(credentialPacket(binding, offer, credential));
    expect(Result.getOrThrow(openCredentialPacket(binding, offer, packet))).toEqual(credential);
    expect(
      Result.getOrThrow(
        openCredentialPacket(binding, { ...offer, pairingSessionId: '55'.repeat(16) }, packet)
      )
    ).toEqual(credential);
    for (const wrong of [
      { endorser: hex(f.phone.raw) },
      { membershipId: '66'.repeat(16) },
      { workspaceId: 'other' },
    ])
      expect(Result.isFailure(openCredentialPacket(binding, { ...offer, ...wrong }, packet))).toBe(
        true
      );
    expect(
      Result.isFailure(openCredentialPacket({ ...binding, accountId: 'other' }, offer, packet))
    ).toBe(true);
    expect(
      Result.isFailure(
        openCredentialPacket({ ...binding, installationId: '77'.repeat(32) }, offer, packet)
      )
    ).toBe(true);
    expect(Result.isFailure(openCredentialPacket(binding, offer, credential))).toBe(true);
    const altered = new Uint8Array(packet);
    altered[altered.length - 1] ^= 1;
    expect(Result.isFailure(openCredentialPacket(binding, offer, altered))).toBe(true);
  });
});

describe('member invitation v2 (formats-v1 §18.1)', () => {
  it('issues, parses and verifies an invitation under the endorser ledger keys, and refuses tampering', async () => {
    const f = envelopeFixture();
    for (let i = 0; i < 140; i++) f.append([9, [1]]);
    const view = f.view();
    const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
    const signed = await Effect.runPromise(
      signMemberOffer(
        {
          version: 2,
          workspaceId: 'workspace-A',
          genesisHash: hex(f.context.genesis.toBytes()),
          genesisRecordHex: hex(f.genesisRecord),
          endorser: hex(f.owner.ledgerSigner.deviceId),
          token: '77'.repeat(32),
          mode: 'email',
          expiresAt: 2_000_000_000_000,
          ...memberOfferCheckpoint(view),
        },
        f.owner.ledgerSigner
      )
    );
    expect(signed.checkpointPosition).toBe(129);
    expect(signed.checkpointHash).toBe(hex(hashRecordBytes(f.records()[129]!).toBytes()));
    expect(signed.signature).toMatch(/^[0-9a-f]{6810}$/);
    const parsed = MemberOfferSchema.parse(JSON.parse(JSON.stringify(signed)));
    expect(Result.getOrThrow(verifyMemberOffer(view, 'workspace-A', parsed))).toEqual(signed);
    // A joiner derives its identity offer from the link, which must carry the genesis record.
    expect(memberPairingOffer('account', parsed).genesisRecordHex).toBe(signed.genesisRecordHex);
    const { genesisRecordHex: record, signature: _signature, ...link } = parsed;
    expect(() => memberPairingOffer('account', link)).toThrow('e2ee_invalid-input');
    // The link's genesis hash admits only the relay preview's genuine record.
    expect(memberOfferWithGenesis(link, record).genesisRecordHex).toBe(record);
    for (const forged of [hex(f.records()[1]!), record!.slice(0, 200) + 'ff' + record!.slice(202)])
      expect(() => memberOfferWithGenesis(link, forged)).toThrow('e2ee_invalid-input');
    const flip = (value: string, at: number) =>
      value.slice(0, at) + (value[at] === '0' ? '1' : '0') + value.slice(at + 1);
    for (const tampered of [
      { ...signed, signature: flip(signed.signature, 10) },
      { ...signed, signature: flip(signed.signature, 6800) },
      { ...signed, checkpointHash: flip(signed.checkpointHash, 0) },
      { ...signed, checkpointPosition: 0 },
      { ...signed, checkpointPosition: 258 },
      { ...signed, expiresAt: signed.expiresAt + 1 },
      { ...signed, endorser: hex(f.phone.deviceId.toBytes()) },
      { ...signed, genesisRecordHex: hex(f.records()[1]!) },
      { ...signed, version: 1 },
      { ...signed, signature: signed.signature.slice(0, 128) },
    ])
      expect(Result.isFailure(verifyMemberOffer(view, 'workspace-A', tampered))).toBe(true);
    expect(Result.isFailure(verifyMemberOffer(view, 'workspace-B', signed))).toBe(true);
    // A joiner's downloaded history must hold the linked checkpoint: same hash at 129.
    expect(memberCheckpointHolds(view, signed)).toBe(true);
    const other = hex(hashRecordBytes(f.records()[130]!).toBytes());
    expect(memberCheckpointHolds(view, { ...signed, checkpointHash: other })).toBe(false);
    expect(memberCheckpointHolds(view, { ...signed, checkpointPosition: 258 })).toBe(false);
  }, 30_000);

  it('computes and verifies domain-separated invitation-link requestMac in constant time', () => {
    const linkSecret = generateMemberLinkSecret();
    expect(linkSecret).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(parseMemberLinkSecret(linkSecret)?.byteLength).toBe(16);
    expect(parseMemberLinkSecret('too-short')).toBeNull();
    expect(parseMemberLinkSecret('A'.repeat(21) + 'B')).toBeNull();

    const base = {
      linkSecret,
      workspaceId: 'workspace-A',
      genesisHash: '11'.repeat(32),
      token: '22'.repeat(32),
      keyPackageHex: JSON.stringify({ version: 2, evidenceHex: 'aa'.repeat(32) }),
    };
    const requestMac = computeMemberJoinRequestMac(base);
    expect(requestMac).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyMemberJoinRequestMac({ ...base, requestMac })).toBe(true);
    expect(verifyMemberJoinRequestMac({ ...base, requestMac: undefined })).toBe(false);
    expect(verifyMemberJoinRequestMac({ ...base, requestMac: '00'.repeat(32) })).toBe(false);
    expect(
      verifyMemberJoinRequestMac({
        ...base,
        keyPackageHex: JSON.stringify({ version: 2, evidenceHex: 'bb'.repeat(32) }),
        requestMac,
      })
    ).toBe(false);
    expect(verifyMemberJoinRequestMac({ ...base, token: '33'.repeat(32), requestMac })).toBe(false);
    expect(verifyMemberJoinRequestMac({ ...base, workspaceId: 'workspace-B', requestMac })).toBe(
      false
    );
    expect(verifyMemberJoinRequestMac({ ...base, genesisHash: '44'.repeat(32), requestMac })).toBe(
      false
    );
    expect(
      verifyMemberJoinRequestMac({
        ...base,
        linkSecret: generateMemberLinkSecret(),
        requestMac,
      })
    ).toBe(false);
  });

  it('shows the same safety number for a join request as the Rust client', () => {
    expect(memberSafetyNumber('{"version":2,"evidenceHex":"00"}')).toBe(
      '94841 64122 34751 73346 90101 44082'
    );
  });
});
