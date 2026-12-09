import { historicalDeviceIdentity } from './ledger/replay';
import { Effect, Result } from 'effect';
import { sha256 } from '@noble/hashes/sha2.js';
import * as Bytes from './foundation/bytes';
import { ContentError } from './foundation/errors';
import { keyId } from './foundation/identifiers';
import {
  bytesEqual,
  decodeMachineSharingCbor,
  decodeMachineSharingOuterCbor,
  encodeMachineSharingCbor,
  encodeMachineSharingOuterCbor,
  MACHINE_SHARING_OUTER_MAX_BYTES,
} from './foundation/cbor';
import {
  CONTENT_OVERHEAD_BYTES,
  encodeContentContext,
  type ContentScope,
} from './foundation/content-format';
import { COMPOSITE_SIGNATURE_BYTES, verifyCompositeSync } from './crypto/composite-signature';
import { deviceIdOf } from './crypto/device-keys';
import { captureDeviceKeySigner, type DeviceKeySigner } from './crypto/device-signer';
import { decodeMachineId, encodeMachineId } from './ledger/machine-id';
import { parseKeyBundle } from './ledger/records';
import {
  contentPermissions,
  deviceByTransportKey,
  deviceIdHex,
  deviceIdOfTransportKey,
  requireLedgerContinuation,
  type LedgerView,
} from './ledger';
import {
  requireMachineSharingGeneration,
  type VerifiedMachineSharingGeneration,
} from './machine-sharing-generation';
import { admitDocument, openDocument, sealDocument, type DocumentKey } from './content';

/** Independent trusted resource identity. Membership is an instance, never an account/display ID. */
export interface MachineSharingBinding {
  readonly workspaceId: string;
  readonly genesisHash: string;
  readonly machineId: string;
  readonly ownerMembershipId: string;
  /** Initial admission signing key (hex32) of the current uninterrupted replacement chain. */
  readonly generation: string;
}
/** Complete sharing state. Listed localProjectIds are shared only while the machine switch is on. */
export interface MachineSharingState {
  readonly sharedWithTeam: boolean;
  readonly projects: readonly string[];
  /** Read-only conversation grants, independent of the machine switch. */
  readonly sessions: readonly {
    readonly sessionId: string;
    readonly audience: 'team' | { readonly userId: string };
    readonly level: 'read';
  }[];
}
/** A single owner intent; enabling a project also enables the machine atomically. */
export type MachineSharingChange =
  | { readonly kind: 'machine'; readonly sharedWithTeam: boolean }
  | { readonly kind: 'project'; readonly localProjectId: string; readonly sharedWithTeam: boolean }
  | {
      readonly kind: 'session';
      readonly sessionId: string;
      readonly audience?: 'team' | { readonly userId: string };
      readonly level: 'read' | null;
    };
/** Complete policy body, inside content-v1 encryption/signature. issuedAt is descriptive, never freshness or admission proof. */
export interface MachineSharingPolicy extends MachineSharingBinding, MachineSharingState {
  readonly revision: number;
  readonly previousDigest: string | null;
  readonly requestId: string;
  readonly signer: string;
  /** Unix milliseconds, descriptive only; never renews execution freshness. */
  readonly issuedAt: number;
}
/** SHA-256 of the complete original encrypted frame, paired with its signed revision. */
export interface MachineSharingHead {
  readonly revision: number;
  readonly digest: string;
}
const verified: unique symbol = Symbol('VerifiedMachineSharingPolicy');
/** Module-created evidence of exact frame, binding, signer and version verification. Not a freshness grant. */
export interface VerifiedMachineSharingPolicy {
  readonly [verified]: true;
  readonly head: MachineSharingHead;
  /** Detached full state; mutating it never changes this evidence. */
  inspect(): MachineSharingPolicy;
}
const policies = new WeakMap<
  VerifiedMachineSharingPolicy,
  { policy: MachineSharingPolicy; ledger: LedgerView }
>();
const domain = () => new TextEncoder().encode('lody-e2ee/machine-sharing/v4\0');
const MAX_POLICY_FRAME_BYTES = MACHINE_SHARING_OUTER_MAX_BYTES + CONTENT_OVERHEAD_BYTES;
const fail = (code: string) => Result.fail(new ContentError({ code }));
const mapped = <A, E>(value: Result.Result<A, E>, code = 'invalid-policy') =>
  Result.mapError(value, () => new ContentError({ code }));
const hexPattern = (size: number) => new RegExp(`^[0-9a-f]{${size * 2}}$`);
function rawHex(value: unknown, size: number) {
  return typeof value === 'string' && hexPattern(size).test(value)
    ? Result.succeed(Uint8Array.from(value.match(/../g)!, (b) => Number.parseInt(b, 16)))
    : fail('invalid-policy');
}
const identity = (value: unknown) => mapped(encodeMachineId(value));
const compareBytes = (a: Uint8Array, b: Uint8Array): number => {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return a.length - b.length;
};
function projectSet(projects: readonly string[]) {
  return Result.gen(function* () {
    if (!Array.isArray(projects) || projects.length > 4096) return yield* fail('invalid-policy');
    const rows: { text: string; bytes: Uint8Array }[] = [];
    for (const text of projects) {
      const bytes = yield* identity(text);
      rows.push({ text, bytes });
    }
    rows.sort((a, b) => compareBytes(a.bytes, b.bytes));
    if (rows.some((row, i) => i > 0 && compareBytes(row.bytes, rows[i - 1]!.bytes) === 0))
      return yield* fail('invalid-policy');
    return rows;
  });
}
function sessionSet(sessions: MachineSharingState['sessions']) {
  return Result.gen(function* () {
    if (!Array.isArray(sessions) || sessions.length > 4096) return yield* fail('invalid-policy');
    const rows: { text: string; bytes: Uint8Array; audience: 0 | Uint8Array; sortKey: string }[] =
      [];
    for (const row of sessions) {
      if (!row || row.level !== 'read') return yield* fail('invalid-policy');
      const bytes = yield* identity(row.sessionId);
      const audience =
        row.audience === 'team'
          ? (0 as const)
          : row.audience &&
              typeof row.audience === 'object' &&
              Object.keys(row.audience).length === 1
            ? yield* identity(row.audience.userId)
            : undefined;
      if (audience === undefined) return yield* fail('invalid-policy');
      const sortKey = keyId(bytes) + ':' + (audience === 0 ? '0' : '1' + keyId(audience));
      rows.push({ text: row.sessionId, bytes, audience, sortKey });
    }
    rows.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
    if (rows.some((row, i) => i > 0 && row.sortKey === rows[i - 1]!.sortKey))
      return yield* fail('invalid-policy');
    return rows;
  });
}
const grant = (row: { text: string; audience: 0 | Uint8Array }) =>
  Object.freeze({
    sessionId: row.text,
    audience:
      row.audience === 0
        ? ('team' as const)
        : Object.freeze({ userId: Result.getOrThrow(decodeMachineId(row.audience)) }),
    level: 'read' as const,
  });
const sameAudience = (
  a: MachineSharingChange & { kind: 'session' },
  row: MachineSharingState['sessions'][number]
) =>
  (a.audience === undefined ? 'team' : a.audience) === 'team'
    ? row.audience === 'team'
    : row.audience !== 'team' && row.audience.userId === (a.audience as { userId: string }).userId;
/** Apply the plaintext-compatible switches without mutating the source. Turning the machine off retains every project record. */
export function updateMachineSharingState(
  state: MachineSharingState,
  change: MachineSharingChange
) {
  return Result.gen(function* () {
    const current = yield* projectSet(state.projects);
    let sessions = (yield* sessionSet(state.sessions)).map(grant);
    if (
      typeof state.sharedWithTeam !== 'boolean' ||
      (change.kind !== 'session' && typeof change.sharedWithTeam !== 'boolean')
    )
      return yield* fail('invalid-policy');
    let projects = current.map((row) => row.text);
    let sharedWithTeam = state.sharedWithTeam;
    if (change.kind === 'machine') sharedWithTeam = change.sharedWithTeam;
    else if (change.kind === 'project') {
      yield* identity(change.localProjectId);
      projects = projects.filter((id) => id !== change.localProjectId);
      if (change.sharedWithTeam) {
        projects.push(change.localProjectId);
        sharedWithTeam = true;
      }
    } else if (change.kind === 'session') {
      yield* identity(change.sessionId);
      if (change.level !== null && change.level !== 'read') return yield* fail('invalid-policy');
      yield* sessionSet([
        {
          sessionId: change.sessionId,
          audience: change.audience === undefined ? 'team' : change.audience,
          level: 'read',
        },
      ]);
      sessions = sessions.filter(
        (row) => row.sessionId !== change.sessionId || !sameAudience(change, row)
      );
      if (change.level === 'read')
        sessions.push({
          sessionId: change.sessionId,
          audience: change.audience ?? 'team',
          level: 'read',
        });
    } else return yield* fail('invalid-policy');
    return Object.freeze({
      sharedWithTeam,
      sessions: Object.freeze((yield* sessionSet(sessions)).map(grant)),
      projects: Object.freeze((yield* projectSet(projects)).map((row) => row.text)),
    });
  });
}
/** Canonical, bounded v4 business body (formats-v1 §18.2). Project order is bytewise UTF-8; sessions use composite ASCII hex keys; duplicates fail. */
export function encodeMachineSharingPolicy(
  policy: MachineSharingPolicy
): Result.Result<Uint8Array, ContentError> {
  return Result.gen(function* () {
    const workspace = yield* identity(policy.workspaceId),
      machine = yield* identity(policy.machineId);
    const genesis = yield* rawHex(policy.genesisHash, 32),
      owner = yield* rawHex(policy.ownerMembershipId, 16);
    const signer = yield* rawHex(policy.signer, 32),
      request = yield* rawHex(policy.requestId, 16);
    const generation = yield* rawHex(policy.generation, 32);
    yield* mapped(Bytes.deviceId(signer));
    if (
      !Number.isSafeInteger(policy.revision) ||
      policy.revision < 1 ||
      !Number.isSafeInteger(policy.issuedAt) ||
      policy.issuedAt < 0 ||
      typeof policy.sharedWithTeam !== 'boolean' ||
      (policy.revision === 1) !== (policy.previousDigest === null)
    )
      return yield* fail('invalid-policy');
    const previous =
      policy.previousDigest === null ? null : yield* rawHex(policy.previousDigest, 32);
    const projects = yield* projectSet(policy.projects);
    const sessions = yield* sessionSet(policy.sessions);
    return yield* mapped(
      encodeMachineSharingCbor([
        4,
        1,
        workspace,
        genesis,
        machine,
        owner,
        policy.revision,
        previous,
        policy.sharedWithTeam,
        projects.map((row) => row.bytes),
        signer,
        policy.issuedAt,
        request,
        generation,
        sessions.map((row) => [row.bytes, row.audience, 1]),
      ])
    );
  });
}
/** Decode exact canonical v4 bytes. Does not establish signature, authority, ordering or freshness. */
export function decodeMachineSharingPolicy(
  bytes: Uint8Array
): Result.Result<MachineSharingPolicy, ContentError> {
  return Result.gen(function* () {
    const row = yield* mapped(decodeMachineSharingCbor(bytes));
    if (!Array.isArray(row) || row.length !== 15) return yield* fail('invalid-policy');
    if (row[0] !== 4) return yield* fail('unsupported-policy-version');
    if (row[1] !== 1) return yield* fail('invalid-policy-purpose');
    const [
      ,
      ,
      workspace,
      genesis,
      machine,
      owner,
      revision,
      previous,
      shared,
      projects,
      signer,
      issuedAt,
      request,
      generation,
      sessions,
    ] = row;
    const text = (value: unknown) => mapped(decodeMachineId(value));
    if (
      !(genesis instanceof Uint8Array) ||
      !(owner instanceof Uint8Array) ||
      !(signer instanceof Uint8Array) ||
      !(request instanceof Uint8Array) ||
      !(generation instanceof Uint8Array) ||
      (previous !== null && !(previous instanceof Uint8Array)) ||
      typeof revision !== 'number' ||
      typeof issuedAt !== 'number' ||
      typeof shared !== 'boolean' ||
      !Array.isArray(projects) ||
      !Array.isArray(sessions)
    )
      return yield* fail('invalid-policy');
    const names: string[] = [];
    for (const project of projects) names.push(yield* text(project));
    const grants: MachineSharingState['sessions'][number][] = [];
    for (const session of sessions) {
      if (!Array.isArray(session) || session.length !== 3 || session[2] !== 1)
        return yield* fail('invalid-policy');
      grants.push(
        Object.freeze({
          sessionId: yield* text(session[0]),
          audience: session[1] === 0 ? 'team' : Object.freeze({ userId: yield* text(session[1]) }),
          level: 'read',
        })
      );
    }
    const policy: MachineSharingPolicy = Object.freeze({
      sessions: Object.freeze(grants),
      workspaceId: yield* text(workspace),
      genesisHash: keyId(genesis),
      machineId: yield* text(machine),
      ownerMembershipId: keyId(owner),
      revision,
      previousDigest: previous === null ? null : keyId(previous),
      sharedWithTeam: shared,
      projects: Object.freeze(names),
      signer: keyId(signer),
      issuedAt,
      requestId: keyId(request),
      generation: keyId(generation),
    });
    const encoded = yield* encodeMachineSharingPolicy(policy);
    const canonical = bytesEqual(encoded, bytes);
    encoded.fill(0);
    if (!canonical) return yield* fail('invalid-policy');
    return policy;
  });
}
/** Existing document-update purpose with an exact machine/member resource; callers also use the fixed business signature/AAD domain. */
export function machineSharingContentScope(
  binding: MachineSharingBinding,
  epoch: number
): Result.Result<ContentScope, ContentError> {
  return Result.gen(function* () {
    yield* identity(binding.workspaceId);
    yield* rawHex(binding.genesisHash, 32);
    yield* rawHex(binding.ownerMembershipId, 16);
    yield* rawHex(binding.generation, 32);
    const machine = yield* identity(binding.machineId);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let encoded = '';
    for (let i = 0; i < machine.length; i += 3) {
      const a = machine[i]!,
        b = machine[i + 1],
        c = machine[i + 2];
      encoded += alphabet[a >> 2]! + alphabet[((a & 3) << 4) | ((b ?? 0) >> 4)]!;
      if (b !== undefined) encoded += alphabet[((b & 15) << 2) | ((c ?? 0) >> 6)];
      if (c !== undefined) encoded += alphabet[c & 63];
    }
    const scope: ContentScope = Object.freeze({
      genesis: binding.genesisHash,
      epoch,
      docEpoch: 0,
      purpose: 'doc-update',
      resource: `machine-access:${encoded}:${binding.ownerMembershipId}:${binding.generation}`,
    });
    yield* encodeContentContext(scope);
    return scope;
  });
}
/** Digest exact original frame bytes for server CAS and local high-water pins; hashing alone proves no authority. */
export function machineSharingDigest(frame: Uint8Array): Result.Result<string, ContentError> {
  return frame instanceof Uint8Array &&
    frame.length >= CONTENT_OVERHEAD_BYTES &&
    frame.length <= MAX_POLICY_FRAME_BYTES
    ? Result.succeed(keyId(sha256(frame)))
    : fail('invalid-policy-frame');
}
function policyAuthority(
  ledger: LedgerView,
  policy: MachineSharingBinding & { readonly signer: string },
  machineGeneration: VerifiedMachineSharingGeneration,
  acceptRetiredPersonal = false
) {
  return Result.gen(function* () {
    yield* mapped(requireLedgerContinuation(ledger, ledger), 'invalid-policy-ledger');
    yield* requireMachineSharingGeneration(ledger, policy, machineGeneration);
    if (keyId(ledger.genesis.toBytes()) !== policy.genesisHash)
      return yield* fail('policy-binding-mismatch');
    const state = ledger.inspectState();
    const signerId = yield* mapped(Bytes.deviceId(yield* rawHex(policy.signer, 32)));
    const currentSigner = state.devices.get(deviceIdHex(signerId));
    const historical = acceptRetiredPersonal ? historicalDeviceIdentity(ledger, signerId) : null;
    const signer =
      currentSigner ??
      (historical && Result.isSuccess(historical)
        ? { kind: historical.success.kind, membershipId: historical.success.memberInstance }
        : undefined);
    const owner = state.members.get(policy.ownerMembershipId);
    const machine = [...state.devices.values()].find(
      (d) => d.kind === 'machine' && d.machineId === policy.machineId
    );
    if (
      !owner ||
      owner.role === 'guest' ||
      !machine ||
      keyId(machine.membershipId.toBytes()) !== policy.ownerMembershipId ||
      !signer ||
      signer.kind !== 'personal' ||
      keyId(signer.membershipId.toBytes()) !== policy.ownerMembershipId
    )
      return yield* fail('policy-signer-ineligible');
    return undefined;
  });
}
function sameBinding(a: MachineSharingBinding, b: MachineSharingBinding) {
  return (
    a.workspaceId === b.workspaceId &&
    a.genesisHash === b.genesisHash &&
    a.machineId === b.machineId &&
    a.ownerMembershipId === b.ownerMembershipId &&
    a.generation === b.generation
  );
}
/** Backend admission without decryption. The authenticated device must be the current machine owner's personal
 * device; verifies the fixed resource/purpose/business domain and returns the original frame digest. The host
 * still atomically enforces DTO metadata, request identity and head CAS; clients verify the encrypted body. */
export function admitMachineSharingFrame(input: {
  readonly ledger: LedgerView;
  readonly binding: MachineSharingBinding;
  readonly epoch: number;
  readonly frame: Uint8Array;
  readonly authenticatedDevice: Bytes.SigningPublicKey;
  readonly machineGeneration: VerifiedMachineSharingGeneration;
}): Effect.Effect<Readonly<{ digest: string }>, ContentError> {
  return Effect.gen(function* () {
    const scope = yield* Effect.fromResult(machineSharingContentScope(input.binding, input.epoch));
    const signerDeviceId = deviceIdOfTransportKey(input.ledger, input.authenticatedDevice);
    if (signerDeviceId === undefined)
      return yield* new ContentError({ code: 'policy-signer-ineligible' });
    yield* Effect.fromResult(
      policyAuthority(
        input.ledger,
        {
          ...input.binding,
          signer: signerDeviceId,
        },
        input.machineGeneration
      )
    );
    const digest = yield* Effect.fromResult(machineSharingDigest(input.frame));
    yield* admitDocument(input.ledger, scope, input.frame, input.authenticatedDevice, domain());
    return Object.freeze({ digest });
  });
}
/** Seal a complete owner v4 policy with an inner composite signature + key bundle inside content-v1 encryption.
 * Captures before async work; checks current owner-personal authority before/after signing. Borrows the document key.
 * Retain the returned original frame for exact retries; this helper performs no publication or CAS. */
export const sealMachineSharingPolicy = Effect.fnUntraced(function* (input: {
  readonly policy: MachineSharingPolicy;
  readonly epoch: number;
  readonly documentKey: DocumentKey;
  /** The owner's personal device signer; its deviceId must be the policy's `signer`. */
  readonly signer: DeviceKeySigner;
  readonly ledger: () => Effect.Effect<LedgerView, ContentError>;
  readonly machineGeneration: VerifiedMachineSharingGeneration;
}) {
  const signer = captureDeviceKeySigner(input.signer);
  return yield* Effect.acquireUseRelease(
    Effect.suspend(() => Effect.fromResult(encodeMachineSharingPolicy(input.policy))),
    (policyBytes) =>
      Effect.gen(function* () {
        const policy = yield* Effect.fromResult(decodeMachineSharingPolicy(policyBytes));
        const scope = yield* Effect.fromResult(machineSharingContentScope(policy, input.epoch));
        const bundle = yield* Effect.fromResult(
          mapped(
            parseKeyBundle([
              signer.keyBundle.controlPublicKey,
              signer.keyBundle.signingPublicKey,
              signer.keyBundle.encryptionPublicKey,
              signer.keyBundle.transportPublicKey,
            ])
          )
        );
        if (keyId(signer.deviceId) !== policy.signer || keyId(deviceIdOf(bundle)) !== policy.signer)
          return yield* new ContentError({ code: 'policy-signer-ineligible' });
        const lookup = input.ledger;
        const machineGeneration = input.machineGeneration;
        const documentKey = input.documentKey;
        const before = yield* lookup();
        yield* Effect.fromResult(policyAuthority(before, policy, machineGeneration));
        const compositeSignature = yield* signer.signControl(domain(), policyBytes);
        if (
          !(compositeSignature instanceof Uint8Array) ||
          compositeSignature.length !== COMPOSITE_SIGNATURE_BYTES
        )
          return yield* new ContentError({ code: 'bad-content-signature' });
        yield* Effect.fromResult(
          mapped(
            verifyCompositeSync(bundle.controlPublicKey, domain(), policyBytes, compositeSignature),
            'bad-content-signature'
          )
        );
        const frame = yield* Effect.acquireUseRelease(
          Effect.suspend(() =>
            Effect.fromResult(
              mapped(
                encodeMachineSharingOuterCbor([
                  policyBytes,
                  [
                    bundle.controlPublicKey,
                    bundle.signingPublicKey,
                    bundle.encryptionPublicKey,
                    bundle.transportPublicKey,
                  ],
                  compositeSignature,
                ])
              )
            )
          ),
          (outerPlaintext) =>
            sealDocument({
              scope,
              documentKey,
              signer,
              plaintext: outerPlaintext,
              additionalData: domain(),
              ledger: lookup,
            }),
          (outerPlaintext) => Effect.sync(() => outerPlaintext.fill(0))
        );
        const after = yield* lookup();
        yield* Effect.fromResult(
          mapped(requireLedgerContinuation(before, after), 'invalid-policy-ledger')
        );
        yield* Effect.fromResult(policyAuthority(after, policy, machineGeneration));
        return frame;
      }),
    (policyBytes) => Effect.sync(() => policyBytes.fill(0))
  );
});
/** Exact latest original and local high-water pin. Parent digests are server CAS metadata,
 * not a client history-chain proof. A cold client may open any positive revision. */
interface OpenPolicyInput {
  readonly machineGeneration: VerifiedMachineSharingGeneration;
  readonly ledger: LedgerView;
  readonly binding: MachineSharingBinding;
  readonly epoch: number;
  readonly documentKey: DocumentKey;
  readonly frame: Uint8Array;
  readonly expectedHead: MachineSharingHead;
  readonly previous: MachineSharingHead | null;
}
function readPolicyFrame(input: OpenPolicyInput) {
  return Effect.gen(function* () {
    yield* Effect.fromResult(
      requireMachineSharingGeneration(input.ledger, input.binding, input.machineGeneration)
    );
    const digest = yield* Effect.fromResult(machineSharingDigest(input.frame));
    if (digest !== input.expectedHead.digest)
      return yield* new ContentError({ code: 'policy-version-conflict' });
    const scope = yield* Effect.fromResult(machineSharingContentScope(input.binding, input.epoch));
    const opened = yield* openDocument(
      input.ledger,
      scope,
      input.documentKey,
      input.frame,
      domain()
    );
    try {
      const outer = yield* Effect.fromResult(
        mapped(decodeMachineSharingOuterCbor(opened.plaintext))
      );
      if (
        !Array.isArray(outer) ||
        outer.length !== 3 ||
        !(outer[0] instanceof Uint8Array) ||
        !(outer[2] instanceof Uint8Array) ||
        outer[2].length !== COMPOSITE_SIGNATURE_BYTES
      )
        return yield* new ContentError({ code: 'invalid-policy' });
      const policyBytes = outer[0];
      const rawKeyBundle = outer[1];
      const compositeSignature = outer[2];
      const policy = yield* Effect.fromResult(decodeMachineSharingPolicy(policyBytes));
      if (
        !sameBinding(policy, input.binding) ||
        policy.signer !== opened.header.signerDeviceId ||
        keyId(opened.author.memberInstance.toBytes()) !== policy.ownerMembershipId
      )
        return yield* new ContentError({ code: 'policy-binding-mismatch' });
      const head = Object.freeze({ revision: policy.revision, digest });
      const previous = input.previous;
      if (
        head.revision !== input.expectedHead.revision ||
        (previous !== null &&
          (!Number.isSafeInteger(previous.revision) ||
            previous.revision < 1 ||
            !hexPattern(32).test(previous.digest) ||
            head.revision < previous.revision ||
            (head.revision === previous.revision && head.digest !== previous.digest)))
      )
        return yield* new ContentError({ code: 'policy-version-conflict' });
      const bundle = yield* Effect.fromResult(mapped(parseKeyBundle(rawKeyBundle)));
      if (keyId(deviceIdOf(bundle)) !== policy.signer)
        return yield* new ContentError({ code: 'policy-binding-mismatch' });
      yield* Effect.fromResult(
        policyAuthority(input.ledger, policy, input.machineGeneration, true)
      );
      yield* Effect.fromResult(
        mapped(
          verifyCompositeSync(bundle.controlPublicKey, domain(), policyBytes, compositeSignature),
          'bad-content-signature'
        )
      );
      return { policy, head };
    } finally {
      opened.plaintext.fill(0);
    }
  });
}
/** Verify/decrypt the latest v4 state against a caller-owned high-water pin, then verify
 * the inner composite trust-root signature and a historically admitted owner-personal signer.
 * Revision gaps are allowed; the same revision must have the same digest. */
export function openMachineSharingPolicy(
  input: OpenPolicyInput
): Effect.Effect<VerifiedMachineSharingPolicy, ContentError> {
  return Effect.gen(function* () {
    const { policy, head } = yield* readPolicyFrame(input);
    const evidence: VerifiedMachineSharingPolicy = Object.freeze({
      [verified]: true as const,
      head,
      inspect: () => ({
        ...policy,
        projects: [...policy.projects],
        sessions: policy.sessions.map((row) => ({
          ...row,
          audience: row.audience === 'team' ? ('team' as const) : { ...row.audience },
        })),
      }),
    });
    policies.set(evidence, { policy, ledger: input.ledger });
    return evidence;
  });
}
/** Execution decision at the supplied current verified endpoint; no network/cache/clock or task cancellation. */
export type MachineExecutionDecision =
  | { readonly allowed: true; readonly reason: 'owner' | 'team' }
  | {
      readonly allowed: false;
      readonly reason:
        | 'ledger-unverified'
        | 'requester-ineligible'
        | 'target-ineligible'
        | 'target-generation-mismatch'
        | 'policy-unavailable'
        | 'policy-unverified'
        | 'policy-ledger-conflict'
        | 'policy-binding-mismatch'
        | 'policy-signer-ineligible'
        | 'machine-not-shared'
        | 'project-not-shared'
        | 'invalid-project';
    };
/** Device kinds that may request machine execution (allowlist; a target must be a `machine`). */
const EXECUTION_REQUESTER_KINDS: ReadonlySet<string> = new Set(['personal', 'machine']);
/** Pure execution gate. All current/future qualified members may use explicitly shared machines/projects.
 * Recovery/Guest never execute; same-owner execution needs no sharing policy. Each later action must call again
 * with the newest verified policy/ledger. Host freshness, actual project resolution and durable-start deduplication remain mandatory. */
export function authorizeMachineExecution(input: {
  readonly machineGeneration: VerifiedMachineSharingGeneration;
  readonly ledger: LedgerView;
  readonly policy: VerifiedMachineSharingPolicy | null;
  readonly signer: Bytes.SigningPublicKey;
  readonly localProjectId?: string;
  readonly target: {
    readonly workspaceId: string;
    readonly genesisHash: string;
    readonly machineId: string;
    readonly generation: string;
    readonly device: Bytes.SigningPublicKey;
  };
}): MachineExecutionDecision {
  const deny = (
    reason: Extract<MachineExecutionDecision, { allowed: false }>['reason']
  ): MachineExecutionDecision => ({ allowed: false, reason });
  const permissions = contentPermissions(input.ledger, input.signer);
  if (Result.isFailure(permissions)) return deny('ledger-unverified');
  if (!permissions.success.mayWriteDocument) return deny('requester-ineligible');
  const state = input.ledger.inspectState(),
    target = input.target;
  const requesterKind = deviceByTransportKey(state, input.signer.toBytes())?.kind;
  if (requesterKind === undefined || !EXECUTION_REQUESTER_KINDS.has(requesterKind))
    return deny('requester-ineligible');
  const machine = deviceByTransportKey(state, target.device.toBytes());
  const targetPermissions = contentPermissions(input.ledger, target.device);
  if (
    target.genesisHash !== keyId(input.ledger.genesis.toBytes()) ||
    !machine ||
    machine.kind !== 'machine' ||
    machine.machineId !== target.machineId ||
    Result.isFailure(identity(target.workspaceId)) ||
    Result.isFailure(targetPermissions) ||
    !targetPermissions.success.mayWriteDocument
  )
    return deny('target-ineligible');
  if (input.localProjectId !== undefined && Result.isFailure(identity(input.localProjectId)))
    return deny('invalid-project');
  if (
    Result.isFailure(
      requireMachineSharingGeneration(
        input.ledger,
        { ...target, ownerMembershipId: keyId(machine.membershipId.toBytes()) },
        input.machineGeneration
      )
    )
  )
    return deny('target-generation-mismatch');
  const requester = deviceByTransportKey(state, input.signer.toBytes())!;
  if (requester.membershipId.equals(machine.membershipId))
    return { allowed: true, reason: 'owner' };
  if (!input.policy) return deny('policy-unavailable');
  const evidence = policies.get(input.policy);
  if (!evidence) return deny('policy-unverified');
  if (Result.isFailure(requireLedgerContinuation(evidence.ledger, input.ledger)))
    return deny('policy-ledger-conflict');
  const policy = evidence.policy;
  if (!sameBinding(policy, { ...target, ownerMembershipId: keyId(machine.membershipId.toBytes()) }))
    return deny('policy-binding-mismatch');
  if (Result.isFailure(policyAuthority(input.ledger, policy, input.machineGeneration, true)))
    return deny('policy-signer-ineligible');
  if (!policy.sharedWithTeam) return deny('machine-not-shared');
  if (input.localProjectId !== undefined && !policy.projects.includes(input.localProjectId))
    return deny('project-not-shared');
  return { allowed: true, reason: 'team' };
}
