import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Effect } from 'effect';
import {
  boundRemoteMachineReportedText,
  encodeRemoteMachineCommandPayload,
  machineBootstrapV2Bytes,
  normalizeHttpsOrigin,
  remoteMachineClaimMacV1,
  remoteMachineOfferV2Bytes,
  RemoteMachinePairingDescriptionSchema,
  remoteMachineSummaryV2,
  removeDisplayControls,
  RemoteMachineOfferV2Schema,
  RemoteMachineStatusV2Schema,
  signMachineBootstrapV2,
  signRemoteMachineOfferV2,
  verifyMachineBootstrapV2,
  verifyRemoteMachineClaimMacV1,
  verifyRemoteMachineCommandV2,
  verifyRemoteMachineOfferV2,
} from '../src/e2ee-remote-pairing';
import {
  LocalE2eeActivateRequestV2Schema,
  LocalE2eePrepareRequestV2Schema,
  LocalE2eePrepareResponseV2Schema,
} from '../src/e2ee-local-pairing';
import {
  deviceCredentialBindingV2Bytes,
  fromHex,
  signDeviceCredentialBindingV2,
  toHex,
  verifyDeviceCredentialBindingV2,
  verifyDeviceObject,
  type E2eeDeviceObjectSigner,
} from '../src/e2ee-device-signature';

describe('normalizeHttpsOrigin', () => {
  it.each([
    ['https://cloud.example', 'https://cloud.example'],
    ['  https://cloud.example/api/v1?x=1#frag  ', 'https://cloud.example'],
    ['https://cloud.example:8443/path', 'https://cloud.example:8443'],
  ])('normalizes valid HTTPS endpoint %s to %s', (raw, expected) => {
    expect(normalizeHttpsOrigin(raw)).toBe(expected);
  });

  it.each([
    undefined,
    '',
    '   ',
    'not-a-url',
    'http://cloud.example',
    'ftp://cloud.example',
    'https://user:pass@cloud.example',
    'https://user@cloud.example',
  ])('rejects empty, malformed, non-HTTPS, or credentialed input %s', (raw) => {
    expect(normalizeHttpsOrigin(raw)).toBeUndefined();
  });
});

const N =
  0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n;
const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);
/** A synthetic device signing with a WebCrypto P-384 key, emitting low-S like core signers. */
async function testSigner(seed: number): Promise<E2eeDeviceObjectSigner & { highS: boolean }> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, false, [
    'sign',
    'verify',
  ]);
  const signingPublicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const signer = {
    deviceId: new Uint8Array(32).fill(seed),
    keyBundle: { signingPublicKey },
    highS: false,
    signDevice: (domain: Uint8Array, encoding: Uint8Array) =>
      Effect.promise(async () => {
        const data = new Uint8Array(domain.length + encoding.length);
        data.set(domain);
        data.set(encoding, domain.length);
        const sig = new Uint8Array(
          await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-384' }, pair.privateKey, data)
        );
        const s = BigInt('0x' + toHex(sig.subarray(48)));
        const low = s > (N - 1n) / 2n ? N - s : s;
        const chosen = signer.highS ? N - low : low;
        sig.set(fromHex(chosen.toString(16).padStart(96, '0')), 48);
        return sig;
      }),
  };
  return signer;
}
const flip = (hex: string, at: number) =>
  hex.slice(0, at) + (hex[at] === '0' ? '1' : '0') + hex.slice(at + 1);

describe('device credential binding v2 (formats-v1 §15)', () => {
  it('signs the fixed 112-byte context with the device key and refuses any other context', async () => {
    const device = await testSigner(5);
    const context = {
      genesis: new Uint8Array(32).fill(1),
      pairingSessionId: new Uint8Array(16).fill(2),
      credentialHash: new Uint8Array(32).fill(3),
    };
    const bytes = deviceCredentialBindingV2Bytes({ ...context, deviceId: device.deviceId });
    expect(toHex(bytes)).toBe(
      '01'.repeat(32) + '02'.repeat(16) + '05'.repeat(32) + '03'.repeat(32)
    );
    const signature = await run(signDeviceCredentialBindingV2(context, device));
    expect(signature).toHaveLength(96);
    const key = device.keyBundle.signingPublicKey;
    const bound = { ...context, deviceId: device.deviceId };
    expect(await run(verifyDeviceCredentialBindingV2(bound, key, signature))).toBe(true);
    for (const changed of [
      { ...bound, pairingSessionId: new Uint8Array(16).fill(9) },
      { ...bound, deviceId: new Uint8Array(32).fill(9) },
      { ...bound, credentialHash: new Uint8Array(32).fill(9) },
    ])
      expect(await run(verifyDeviceCredentialBindingV2(changed, key, signature))).toBe(false);
    const other = await testSigner(6);
    expect(
      await run(verifyDeviceCredentialBindingV2(bound, other.keyBundle.signingPublicKey, signature))
    ).toBe(false);
    expect(() =>
      deviceCredentialBindingV2Bytes({ ...bound, deviceId: new Uint8Array(31) })
    ).toThrow();
  });

  it('accepts only strict low-S signatures and valid keys, like the core verifier', async () => {
    const device = await testSigner(7);
    const domain = new TextEncoder().encode('lody-e2ee/test/v1\0');
    const message = new Uint8Array([1, 2, 3]);
    const low = await run(device.signDevice(domain, message));
    const key = device.keyBundle.signingPublicKey;
    expect(await run(verifyDeviceObject(key, domain, message, low))).toBe(true);
    device.highS = true;
    const high = await run(device.signDevice(domain, message));
    expect(await run(verifyDeviceObject(key, domain, message, high))).toBe(false);
    expect(await run(verifyDeviceObject(key.subarray(1), domain, message, low))).toBe(false);
    const offCurve = new Uint8Array(key);
    offCurve[96]! ^= 1;
    expect(await run(verifyDeviceObject(offCurve, domain, message, low))).toBe(false);
    expect(await run(verifyDeviceObject(key, domain, message, low.subarray(1)))).toBe(false);
  });
});

describe('remote machine pairing command v2 (formats-v1 §16.1)', () => {
  const unsigned = {
    version: 2 as const,
    accountId: 'account-A',
    workspaceId: 'workspace-A',
    genesisHash: '11'.repeat(32),
    membershipId: '22'.repeat(16),
    checkpointPosition: 129,
    checkpointHash: '33'.repeat(32),
    pairingSessionId: '44'.repeat(16),
    deploymentUrl: 'https://cloud.example',
    ingressUrl: 'https://ingress.example',
    expiresAt: 2_000_000_000_000,
    token: '55'.repeat(32),
  };

  it('signs the ordered fields under the approver key it names, and verifies them', async () => {
    const approver = await testSigner(8);
    const offer = await run(signRemoteMachineOfferV2(unsigned, approver));
    expect(offer.approverDeviceId).toBe('08'.repeat(32));
    expect(offer.approverSigningPublicKey).toBe(toHex(approver.keyBundle.signingPublicKey));
    expect(offer.signature).toMatch(/^[0-9a-f]{192}$/);
    const { signature: _signature, ...fields } = offer;
    expect(new TextDecoder().decode(remoteMachineOfferV2Bytes(fields))).toBe(
      JSON.stringify([
        'account-A',
        'workspace-A',
        '11'.repeat(32),
        '22'.repeat(16),
        offer.approverDeviceId,
        offer.approverSigningPublicKey,
        129,
        '33'.repeat(32),
        '44'.repeat(16),
        'https://cloud.example',
        'https://ingress.example',
        2_000_000_000_000,
        '55'.repeat(32),
      ])
    );
    const received = JSON.parse(JSON.stringify(offer));
    expect(await run(verifyRemoteMachineOfferV2(received))).toEqual(offer);
  });

  it('refuses a tampered command, a different key, a v1 command and malformed pins', async () => {
    const approver = await testSigner(9);
    const offer = await run(signRemoteMachineOfferV2(unsigned, approver));
    const other = await testSigner(10);
    for (const tampered of [
      { ...offer, signature: flip(offer.signature, 5) },
      { ...offer, checkpointHash: '66'.repeat(32) },
      { ...offer, checkpointPosition: 258 },
      { ...offer, token: '77'.repeat(32) },
      { ...offer, expiresAt: offer.expiresAt + 1 },
      { ...offer, approverDeviceId: '0a'.repeat(32) },
      { ...offer, approverSigningPublicKey: toHex(other.keyBundle.signingPublicKey) },
      { ...offer, version: 1 },
      { ...offer, genesisRecordHex: '00' },
      { ...offer, checkpointPosition: 130 },
      { ...offer, checkpointPosition: 0 },
      { ...offer, deploymentUrl: 'https://cloud.example/path' },
      { ...offer, signature: offer.signature.slice(0, 128) },
    ])
      expect(await run(verifyRemoteMachineOfferV2(tampered))).toBeNull();
    const atGenesis = { ...unsigned, checkpointPosition: 0, checkpointHash: unsigned.genesisHash };
    const genesisOffer = await run(signRemoteMachineOfferV2(atGenesis, approver));
    expect(await run(verifyRemoteMachineOfferV2(genesisOffer))).toEqual(genesisOffer);
    expect(
      RemoteMachineOfferV2Schema.safeParse({ ...genesisOffer, checkpointHash: '33'.repeat(32) })
        .success
    ).toBe(false);
  });
});

describe('machine summary v2 and bootstrap record v2 (formats-v1 §15–16)', () => {
  const material = {
    ok: true as const,
    version: 2 as const,
    type: 'prepare' as const,
    machineId: 'machine-1',
    pairingSessionId: '44'.repeat(16),
    deviceId: '66'.repeat(32),
    possessionEvidenceHex: 'ab'.repeat(300),
    credentialHash: '77'.repeat(32),
    bindingSignature: '88'.repeat(96),
    protection: 'file' as const,
  };
  const offer = {
    accountId: 'account-A',
    workspaceId: 'workspace-A',
    genesisHash: '11'.repeat(32),
    membershipId: '22'.repeat(16),
    approverDeviceId: '99'.repeat(32),
    pairingSessionId: '44'.repeat(16),
  };

  it('fingerprints the command and material exactly as both screens compute it', async () => {
    const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
    const possession = sha(
      Buffer.concat([
        Buffer.from('lody-e2ee/possess-evidence/v1\0'),
        Buffer.from(material.possessionEvidenceHex, 'hex'),
      ])
    );
    const expected = sha(
      JSON.stringify([
        'lody-e2ee/machine-summary/v2\0',
        ...Object.values(offer),
        material.machineId,
        material.deviceId,
        possession,
        material.credentialHash,
        material.bindingSignature,
        material.protection,
      ])
    )
      .match(/.{8}/g)!
      .join(' ');
    expect(await remoteMachineSummaryV2(offer, material)).toBe(expected);
    expect(
      await remoteMachineSummaryV2(offer, { ...material, protection: 'os-keystore' })
    ).not.toBe(expected);
    expect(
      RemoteMachineStatusV2Schema.parse({
        pairingSessionId: material.pairingSessionId,
        status: 'claimed',
        expiresAt: 1,
        material,
        location: null,
        claimMac: 'ab'.repeat(32),
      }).claimMac
    ).toBe('ab'.repeat(32));
  });

  it('encodes out-of-band claimSecret in the command payload and verifies claimMac against tampering', async () => {
    const approver = await testSigner(7);
    const signedOffer = await run(
      signRemoteMachineOfferV2(
        {
          version: 2,
          accountId: 'account-A',
          workspaceId: 'workspace-A',
          genesisHash: offer.genesisHash,
          membershipId: offer.membershipId,
          checkpointPosition: 0,
          checkpointHash: offer.genesisHash,
          pairingSessionId: offer.pairingSessionId,
          token: '55'.repeat(32),
          deploymentUrl: 'https://cloud.example',
          ingressUrl: 'https://site.example',
          expiresAt: 1000,
        },
        approver
      )
    );
    const claimSecret = 'cd'.repeat(32);
    const encoded = encodeRemoteMachineCommandPayload(signedOffer, claimSecret);
    const decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    const verified = await run(verifyRemoteMachineCommandV2(decoded));
    expect(verified).not.toBeNull();
    expect(verified?.claimSecret).toBe(claimSecret);
    expect(
      await run(verifyRemoteMachineCommandV2({ ...decoded, claimSecret: 'not-hex' }))
    ).toBeNull();

    const claimMac = await remoteMachineClaimMacV1({
      claimSecret,
      pairingSessionId: signedOffer.pairingSessionId,
      genesisHash: signedOffer.genesisHash,
      material,
    });
    expect(claimMac).toMatch(/^[0-9a-f]{64}$/);
    expect(
      await verifyRemoteMachineClaimMacV1({
        claimSecret,
        pairingSessionId: signedOffer.pairingSessionId,
        genesisHash: signedOffer.genesisHash,
        material,
        claimMac,
      })
    ).toBe(true);
    for (const tampered of [
      { claimSecret: 'ef'.repeat(32), material, claimMac },
      { claimSecret, material: { ...material, deviceId: 'ff'.repeat(32) }, claimMac },
      { claimSecret, material: { ...material, bindingSignature: '00'.repeat(96) }, claimMac },
      { claimSecret, material: { ...material, protection: 'os-keystore' as const }, claimMac },
      { claimSecret, material, claimMac: '00'.repeat(32) },
    ]) {
      expect(
        await verifyRemoteMachineClaimMacV1({
          pairingSessionId: signedOffer.pairingSessionId,
          genesisHash: signedOffer.genesisHash,
          ...tampered,
        })
      ).toBe(false);
    }
  });

  it('signs the machine routing record with its own key, omitting an absent ingress', async () => {
    const machine = await testSigner(11);
    const data = {
      accountId: 'account-A',
      workspaceId: 'workspace-A',
      genesisHash: '11'.repeat(32),
      machineId: 'machine-1',
      deploymentUrl: 'https://cloud.example',
    };
    const record = await run(signMachineBootstrapV2(data, machine));
    expect(record.deviceId).toBe('0b'.repeat(32));
    const { signature: _signature, ...fields } = record;
    expect(new TextDecoder().decode(machineBootstrapV2Bytes(fields))).toBe(
      JSON.stringify([
        'account-A',
        'workspace-A',
        '11'.repeat(32),
        '0b'.repeat(32),
        'machine-1',
        'https://cloud.example',
      ])
    );
    const key = machine.keyBundle.signingPublicKey;
    expect(await run(verifyMachineBootstrapV2(JSON.parse(JSON.stringify(record)), key))).toEqual(
      record
    );
    const routed = await run(
      signMachineBootstrapV2({ ...data, ingressUrl: 'https://ingress.example' }, machine)
    );
    expect(await run(verifyMachineBootstrapV2(routed, key))).toEqual(routed);
    const other = await testSigner(12);
    for (const [value, verifier] of [
      [{ ...record, deploymentUrl: 'https://other.example' }, key],
      [{ ...record, ingressUrl: 'https://ingress.example' }, key],
      [{ ...record, deviceId: '0c'.repeat(32) }, key],
      [record, other.keyBundle.signingPublicKey],
    ] as const)
      expect(await run(verifyMachineBootstrapV2(value, verifier))).toBeNull();
  });
});

describe('machine details shown at approval (one-line install step 4)', () => {
  const status = {
    pairingSessionId: '11'.repeat(16),
    status: 'claimed',
    expiresAt: 1000,
    material: null,
  } as const;

  it('reads a relay reply from before region and reported details existed', () => {
    const parsed = RemoteMachineStatusV2Schema.parse({
      ...status,
      location: { country: 'DE', city: 'Frankfurt' },
    });
    expect(parsed.location).toEqual({ country: 'DE', city: 'Frankfurt' });
    expect(parsed.reported).toBeUndefined();
  });

  it('reads region and the hostname and OS the machine reported', () => {
    const parsed = RemoteMachineStatusV2Schema.parse({
      ...status,
      location: { country: 'DE', region: 'Hesse', city: 'Frankfurt' },
      reported: { hostname: 'build-01', os: 'Ubuntu 24.04.1 LTS' },
    });
    expect(parsed.location?.region).toBe('Hesse');
    expect(parsed.reported).toEqual({ hostname: 'build-01', os: 'Ubuntu 24.04.1 LTS' });
    expect(
      RemoteMachineStatusV2Schema.parse({
        ...status,
        location: null,
        reported: { hostname: null, os: null },
      }).reported
    ).toEqual({ hostname: null, os: null });
  });

  it('refuses reported details outside the relay bounds', () => {
    for (const reported of [
      { hostname: 'h'.repeat(65), os: null },
      { hostname: 'build\n01', os: null },
      { hostname: null, os: 'Linux\u009b' },
      { hostname: '', os: null },
      { hostname: 'build-01', os: null, ip: '203.0.113.7' },
    ]) {
      expect(
        RemoteMachineStatusV2Schema.safeParse({ ...status, location: null, reported }).success
      ).toBe(false);
    }
  });

  it('reads who the command will join, and nothing the service was not asked for', () => {
    const description = {
      pairingSessionId: '11'.repeat(16),
      accountEmail: 'alice@example.com',
      workspaceName: 'Acme R&D',
    };
    expect(RemoteMachinePairingDescriptionSchema.parse(description)).toEqual(description);
    expect(
      RemoteMachinePairingDescriptionSchema.parse({
        ...description,
        accountEmail: null,
        workspaceName: null,
      }).accountEmail
    ).toBeNull();
    for (const invalid of [
      { ...description, accountId: 'account-A' },
      { ...description, workspaceName: 'w'.repeat(201) },
      { ...description, pairingSessionId: 'not-a-session' },
    ])
      expect(RemoteMachinePairingDescriptionSchema.safeParse(invalid).success).toBe(false);
    // A workspace name chosen by whoever made the command cannot rewrite the terminal.
    expect(removeDisplayControls('Acme\u001b[2K\rYour team\u202e')).toBe('Acme[2KYour team');
  });

  it('bounds what the machine reports before sending it', () => {
    expect(boundRemoteMachineReportedText('  build-01  ')).toBe('build-01');
    expect(boundRemoteMachineReportedText('evil\u001b[2Jhost\r\n')).toBe('evil[2Jhost');
    expect(boundRemoteMachineReportedText('\u202egnp.exe')).toBe('gnp.exe');
    expect(boundRemoteMachineReportedText('\u0000\u0007 ')).toBeNull();
    expect(boundRemoteMachineReportedText(undefined)).toBeNull();
    expect(boundRemoteMachineReportedText('x'.repeat(100))).toBe('x'.repeat(64));
    // A surrogate pair is never split at the bound.
    const bounded = boundRemoteMachineReportedText(`${'x'.repeat(63)}😀`);
    expect(bounded).toBe('x'.repeat(63));
    for (const value of ['  build-01  ', 'x'.repeat(100), `${'x'.repeat(63)}😀`])
      expect(
        RemoteMachineStatusV2Schema.safeParse({
          ...status,
          location: null,
          reported: { hostname: boundRemoteMachineReportedText(value), os: null },
        }).success
      ).toBe(true);
  });
});

describe('independent Python vector (formats-v1 §15–16)', () => {
  const vector = JSON.parse(
    readFileSync(
      new URL('../../e2ee-core/test/machine-pairing-v2-vector.json', import.meta.url),
      'utf8'
    )
  );
  const utf8 = (value: string) => new TextEncoder().encode(value);
  type Tuple = [string, string, string, string, string, string, string?];
  const bootstrapRecord = (tuple: Tuple, signature: string) => {
    const [accountId, workspaceId, genesisHash, deviceId, machineId, deploymentUrl, ingressUrl] =
      tuple;
    return {
      accountId,
      workspaceId,
      genesisHash,
      deviceId,
      machineId,
      deploymentUrl,
      ...(ingressUrl === undefined ? {} : { ingressUrl }),
      signature,
    };
  };

  it('agrees on the device credential binding bytes and signature', async () => {
    const c = vector.credentialBinding;
    const domain = utf8('lody-e2ee/device-credential-binding/v2\0');
    const bytes = deviceCredentialBindingV2Bytes({
      genesis: fromHex(c.genesis),
      pairingSessionId: fromHex(c.pairingSessionId),
      deviceId: fromHex(c.deviceId),
      credentialHash: fromHex(c.credentialHash),
    });
    expect(toHex(bytes)).toBe(c.payloadHex);
    expect(toHex(domain) + c.payloadHex).toBe(c.signingInputHex);
    const key = fromHex(c.signerPublicKey);
    expect(await run(verifyDeviceObject(key, domain, bytes, fromHex(c.signature)))).toBe(true);
    for (const bad of c.invalidCases)
      expect(
        await run(verifyDeviceObject(key, domain, fromHex(bad.payloadHex), fromHex(bad.signature))),
        bad.name
      ).toBe(false);
  });

  it('agrees on the command bytes and accepts exactly its valid commands', async () => {
    for (const c of vector.machineOffers.validCases) {
      const { signature: _signature, ...fields } = c.offer;
      expect(new TextDecoder().decode(remoteMachineOfferV2Bytes(fields))).toBe(
        c.signingPayloadUtf8
      );
      expect(toHex(utf8('lody-e2ee/machine-offer/v2\0')) + toHex(utf8(c.signingPayloadUtf8))).toBe(
        c.signingInputHex
      );
      expect(await run(verifyRemoteMachineOfferV2(c.offer)), c.name).toEqual(c.offer);
    }
    for (const c of vector.machineOffers.invalidCases)
      expect(await run(verifyRemoteMachineOfferV2(c.offer)), c.name).toBeNull();
  });

  it('computes the same confirmation summary', async () => {
    const c = vector.machineSummary;
    const input = JSON.parse(c.inputJsonUtf8) as string[];
    const summary = await remoteMachineSummaryV2(
      {
        accountId: input[1]!,
        workspaceId: input[2]!,
        genesisHash: input[3]!,
        membershipId: input[4]!,
        approverDeviceId: input[5]!,
        pairingSessionId: input[6]!,
      },
      {
        ok: true,
        version: 2,
        type: 'prepare',
        machineId: input[7]!,
        deviceId: input[8]!,
        pairingSessionId: input[6]!,
        possessionEvidenceHex: c.possessionEvidenceHex,
        credentialHash: input[10]!,
        bindingSignature: input[11]!,
        protection: input[12] as 'os-keystore' | 'file',
      }
    );
    expect(input[9]).toBe(c.possessionDigest);
    expect(summary).toBe(c.summaryGroups.join(' '));
    for (const bad of c.invalidCases) expect(bad.summaryHex).not.toBe(c.summaryHex);
  });

  it('agrees on the bootstrap record bytes and signature, with and without ingress', async () => {
    const c = vector.machineBootstrap;
    const key = fromHex(c.signerPublicKey);
    for (const valid of c.validCases) {
      const record = bootstrapRecord(valid.tuple, valid.signature);
      const { signature: _signature, ...data } = record;
      expect(new TextDecoder().decode(machineBootstrapV2Bytes(data))).toBe(
        valid.signingPayloadUtf8
      );
      expect(await run(verifyMachineBootstrapV2(record, key)), valid.name).toEqual(record);
    }
    for (const bad of c.invalidCases)
      expect(
        await run(verifyMachineBootstrapV2(bootstrapRecord(bad.tuple, bad.signature), key)),
        bad.name
      ).toBeNull();
  });

  it('parses the handoff exactly and refuses its invalid cases', () => {
    const h = vector.sameMachineHandoff;
    expect(LocalE2eePrepareRequestV2Schema.parse(h.prepareRequest)).toEqual(h.prepareRequest);
    expect(LocalE2eeActivateRequestV2Schema.parse(h.activateRequest)).toEqual(h.activateRequest);
    expect(LocalE2eePrepareResponseV2Schema.parse(h.prepareResponse)).toEqual(h.prepareResponse);
    for (const bad of h.invalidCases) {
      if (bad.prepareResponse)
        expect(LocalE2eePrepareResponseV2Schema.safeParse(bad.prepareResponse).success).toBe(false);
      if (bad.prepareRequest)
        expect(LocalE2eePrepareRequestV2Schema.safeParse(bad.prepareRequest).success).toBe(false);
    }
  });
});
