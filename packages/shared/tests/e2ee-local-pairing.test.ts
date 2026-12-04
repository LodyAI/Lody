import { describe, expect, it } from 'vitest';
import {
  LocalE2eeActivateRequestV2Schema,
  LocalE2eePairingRequestV2Schema,
  LocalE2eePrepareRequestSchema,
  LocalE2eePrepareRequestV2Schema,
  LocalE2eePrepareResponseSchema,
  LocalE2eePrepareResponseV2Schema,
} from '../src/e2ee-local-pairing';

const request = {
  type: 'prepare',
  accountId: 'account',
  workspaceId: 'workspace',
  genesisHash: '11'.repeat(32),
  genesisRecordHex: '00',
  membershipId: '22'.repeat(16),
  frontendSigningPublicKey: '33'.repeat(32),
  pairingSessionId: '44'.repeat(16),
};
const response = {
  type: 'prepare',
  ok: true,
  pairingSessionId: request.pairingSessionId,
  deviceId: '44'.repeat(32),
  signingPublicKey: '55'.repeat(32),
  encryptionPublicKey: '66'.repeat(1216),
  possessionEvidenceHex: '77'.repeat(7200),
  credentialHash: '88'.repeat(32),
  bindingSignature: '99'.repeat(64),
  protection: 'file',
};

describe('local machine pairing UTF-8 identity boundary', () => {
  it.each(['a'.repeat(256), 'é'.repeat(128), 'e\u0301', '\ufeffmachine'])(
    'preserves valid bytes without trimming or normalization',
    (machineId) => {
      expect(LocalE2eePrepareRequestSchema.parse({ ...request, machineId }).machineId).toBe(
        machineId
      );
      expect(LocalE2eePrepareResponseSchema.parse({ ...response, machineId }).machineId).toBe(
        machineId
      );
    }
  );
  it.each(['', 'x'.repeat(257), 'é'.repeat(129), '\ud800', '\udfff'])(
    'rejects invalid or oversized identity before local prepare/approval',
    (machineId) => {
      expect(LocalE2eePrepareRequestSchema.safeParse({ ...request, machineId }).success).toBe(
        false
      );
      expect(LocalE2eePrepareResponseSchema.safeParse({ ...response, machineId }).success).toBe(
        false
      );
    }
  );
});

describe('same-machine handoff v2 (formats-v1 §16.2)', () => {
  const pins = {
    version: 2,
    machineId: 'machine-1',
    accountId: 'account-A',
    workspaceId: 'workspace-A',
    genesisHash: '11'.repeat(32),
    approverDeviceId: '22'.repeat(32),
    approverSigningPublicKey: '04' + '33'.repeat(96),
    checkpointPosition: 129,
    checkpointHash: '44'.repeat(32),
  };
  const prepare = {
    ...pins,
    type: 'prepare',
    membershipId: '55'.repeat(16),
    pairingSessionId: '66'.repeat(16),
  };
  const activate = {
    ...pins,
    type: 'activate',
    pairingSessionId: '66'.repeat(16),
    machineDeviceId: '77'.repeat(32),
  };
  const material = {
    ok: true,
    version: 2,
    type: 'prepare',
    machineId: 'machine-1',
    pairingSessionId: '66'.repeat(16),
    deviceId: '77'.repeat(32),
    possessionEvidenceHex: '88'.repeat(16384),
    credentialHash: '99'.repeat(32),
    bindingSignature: 'aa'.repeat(96),
    protection: 'os-keystore',
  };

  it('accepts the approver pins and checkpoint, and the machine material, exactly', () => {
    expect(LocalE2eePairingRequestV2Schema.parse(prepare)).toEqual(prepare);
    expect(LocalE2eePairingRequestV2Schema.parse(activate)).toEqual(activate);
    expect(LocalE2eePrepareResponseV2Schema.parse(material)).toEqual(material);
    const atGenesis = { ...prepare, checkpointPosition: 0, checkpointHash: pins.genesisHash };
    expect(LocalE2eePrepareRequestV2Schema.parse(atGenesis)).toEqual(atGenesis);
  });

  it.each([
    ['a genesis record', { genesisRecordHex: '00' }],
    ['the v1 Ed25519 approver key', { frontendSigningPublicKey: '33'.repeat(32) }],
    ['version 1', { version: 1 }],
    ['a short approver key', { approverSigningPublicKey: '33'.repeat(48) }],
    ['a checkpoint off the interval', { checkpointPosition: 130 }],
    ['a genesis checkpoint with another hash', { checkpointPosition: 0 }],
    ['a negative checkpoint', { checkpointPosition: -129 }],
  ])('refuses a handoff request with %s', (_name, change) => {
    expect(LocalE2eePrepareRequestV2Schema.safeParse({ ...prepare, ...change }).success).toBe(
      false
    );
    expect(LocalE2eeActivateRequestV2Schema.safeParse({ ...activate, ...change }).success).toBe(
      false
    );
  });

  it.each([
    ['transport and X-Wing keys beside the evidence', { signingPublicKey: '55'.repeat(32) }],
    ['an Ed25519 binding signature', { bindingSignature: 'aa'.repeat(64) }],
    ['evidence over 32,768 hex chars', { possessionEvidenceHex: '88'.repeat(16385) }],
    ['no version', { version: undefined }],
  ])('refuses machine material with %s', (_name, change) => {
    expect(LocalE2eePrepareResponseV2Schema.safeParse({ ...material, ...change }).success).toBe(
      false
    );
  });
});
