import { Clock, Effect, Result, Semaphore } from 'effect';
import { z } from 'zod';
import {
  Bytes,
  decodeRecord,
  hashRecordBytes,
  hasVerifiedRecordHash,
  checkLedgerCommand,
  evidenceKeyBundle,
  latestVerifiedCheckpoint,
  prepareLedgerCommand,
  signLedgerRecord,
  type DeviceKeySigner,
  deviceByTransportKey,
  deviceIdHex,
  deviceIdOf,
  type LedgerView,
} from '@lody/e2ee-core/protocol';
import { verifyDevicePossession } from './pairing';
import type { E2eeAppendRecordRequest, E2eeMachinePairingRequests } from '@lody/cloud-api';
import {
  RemoteMachineOfferV2Schema,
  RemoteMachineStatusV2Schema,
  encodeRemoteMachineCommandPayload,
  remoteMachineSummaryV2,
  signRemoteMachineOfferV2,
  verifyRemoteMachineClaimMacV1,
  verifyRemoteMachineOfferV2,
  type RemoteMachineStatusV2 as RemoteMachineStatus,
} from '@lody/shared/e2ee-remote-pairing';
import { LocalE2eePrepareResponseV2Schema } from '@lody/shared/e2ee-local-pairing';
import { verifyDeviceCredentialBindingV2 } from '@lody/shared/e2ee-device-signature';
import { fromHex, toHex } from './bytes';

/** Long enough for a slow download and install before the machine claims the command. */
const REMOTE_MACHINE_OFFER_LIFETIME_MS = 30 * 60_000;
/** Durable command and admission originals. A terminal receipt archives rather than erases them. */
export const remoteMachineJournalSchema = z
  .object({
    offer: RemoteMachineOfferV2Schema,
    material: LocalE2eePrepareResponseV2Schema.nullable(),
    request: z
      .object({
        requestId: z.string().min(1),
        recordHex: z
          .string()
          .regex(/^(?:[0-9a-f]{2})+$/)
          .max(32768),
      })
      .nullable(),
    retired: z.boolean(),
  })
  .strict();
/** One incarnation's remote-machine approval original. Never evidence of authority. */
export type RemoteMachineJournal = z.infer<typeof remoteMachineJournalSchema>;
/** Atomic original storage; CAS failure must reject, and retirement must retain the old row. */
export interface RemoteMachineStore {
  read(): Effect.Effect<RemoteMachineJournal | null, unknown>;
  save(
    previous: RemoteMachineJournal | null,
    next: RemoteMachineJournal
  ): Effect.Effect<void, unknown>;
}
/** Authenticated, bounded relay calls. Replies remain hints until verified ledger readback. */
export interface RemoteMachineRelay {
  begin(input: E2eeMachinePairingRequests['begin']): Effect.Effect<RemoteMachineStatus, unknown>;
  inspect(
    input: E2eeMachinePairingRequests['inspect']
  ): Effect.Effect<RemoteMachineStatus, unknown>;
  authorizeExisting(
    input: E2eeMachinePairingRequests['inspect']
  ): Effect.Effect<RemoteMachineStatus, unknown>;
  cancel(input: E2eeMachinePairingRequests['cancel']): Effect.Effect<RemoteMachineStatus, unknown>;
  append(input: E2eeAppendRecordRequest): Effect.Effect<unknown, unknown>;
}
/** Platform ports for a single retained installation. No key or signing capability leaves the session. */
export interface PersonalRemoteMachinePorts {
  readonly endpoints: { deploymentUrl: string; ingressUrl: string };
  readonly store: RemoteMachineStore;
  readonly relay: RemoteMachineRelay;
  /** Locally verified originals bounded to the supplied current view. */
  records(view: LedgerView): Effect.Effect<readonly Uint8Array[], unknown>;
}
const fail = (code = 'conflict') => new Error(`e2ee_${code}`);
const attempt = <A>(work: () => A) => Effect.try({ try: work, catch: () => fail() });
const staged = new Set(['claimed', 'admitting', 'admitted', 'ready']);
/** Portable approval workflow. The owning session fences account/identity, serializes local
 * signing and retains native lifetimes; this owner serializes pairing operations only. */
export function makeRemoteMachinePairing(
  input: PersonalRemoteMachinePorts & {
    accountId: string;
    workspaceId: string;
    genesisRecordHex: string;
    credential: string;
    /** Ed25519 transport key that finds this device in the verified state. */
    signer: { readonly publicKey: Bytes.SigningPublicKey };
    /** Signs the command (P-384 device key) and the admission record (composite). */
    ledgerSigner: DeviceKeySigner;
    current(): Effect.Effect<LedgerView, unknown>;
    refresh(): Effect.Effect<unknown, unknown>;
    /** Append the due position-1 declaration or checkpoint before this host signs its own record. */
    appendDuePrefix(): Effect.Effect<unknown, unknown>;
    local<A>(work: Effect.Effect<A, unknown>): Effect.Effect<A, unknown>;
    /** Run a key round for `recipient`, the admitted machine's deviceId hex. */
    keyRound(recipient: string): Effect.Effect<unknown, unknown>;
  }
) {
  const serial = Semaphore.makeUnsafe(1);
  const claimSecrets = new Map<string, Uint8Array>();
  const clearClaimSecret = (session: string) => {
    claimSecrets.get(session)?.fill(0);
    claimSecrets.delete(session);
  };
  const getOrCreateClaimSecret = (session: string) => {
    let secret = claimSecrets.get(session);
    if (!secret) {
      secret = crypto.getRandomValues(new Uint8Array(32));
      claimSecrets.set(session, secret);
    }
    return secret;
  };
  const access = Effect.fnUntraced(function* () {
    const view = yield* input.current();
    const state = view.inspectState();
    const device = state.devices.get(deviceIdHex(input.ledgerSigner.deviceId));
    const member = device && state.members.get(toHex(device.membershipId.toBytes()));
    if (!device || device.kind !== 'personal' || !member || member.role === 'guest')
      return yield* Effect.fail(fail('management_unauthorized'));
    if (
      toHex(view.genesis.toBytes()) !==
      toHex(hashRecordBytes(fromHex(input.genesisRecordHex)).toBytes())
    )
      return yield* Effect.fail(fail());
    return { view, membershipId: toHex(device.membershipId.toBytes()) };
  });
  /** The stored original; a row written for a v1 command reads as `legacy`, which only a new
   * command may replace. */
  const stored = Effect.fnUntraced(function* () {
    const saved: unknown = yield* input.store.read();
    if (!saved) return { saved: null, row: null };
    const parsed = remoteMachineJournalSchema.safeParse(saved);
    if (parsed.success) return { saved: parsed.data, row: parsed.data };
    const version = (saved as { offer?: { version?: unknown } }).offer?.version;
    if (version === 1) return { saved: saved as RemoteMachineJournal, row: null };
    return yield* Effect.fail(fail());
  });
  const read = Effect.fnUntraced(function* (session?: string) {
    const { view, membershipId } = yield* access();
    const { row } = yield* stored();
    if (!row) return null;
    const offer = row.offer;
    if (
      offer.accountId !== input.accountId ||
      offer.workspaceId !== input.workspaceId ||
      offer.genesisHash !== toHex(view.genesis.toBytes()) ||
      offer.approverDeviceId !== toHex(input.ledgerSigner.deviceId) ||
      offer.approverSigningPublicKey !== toHex(input.ledgerSigner.keyBundle.signingPublicKey) ||
      offer.membershipId !== membershipId ||
      (session && (session !== offer.pairingSessionId || row.retired))
    )
      return yield* Effect.fail(fail());
    if (!(yield* verifyRemoteMachineOfferV2(offer))) return yield* Effect.fail(fail());
    return row;
  });
  const required = Effect.fnUntraced(function* (session: string) {
    const row = yield* read(session);
    return row ?? (yield* Effect.fail(fail()));
  });
  const deviceAccess = (session: string) => ({
    workspaceId: input.workspaceId,
    credential: input.credential,
    pairingSessionId: session,
  });
  const status = Effect.fnUntraced(function* (
    session: string,
    work: Effect.Effect<RemoteMachineStatus, unknown>
  ) {
    const result = yield* work;
    yield* access();
    const parsed = yield* attempt(() => RemoteMachineStatusV2Schema.parse(result));
    if (parsed.pairingSessionId !== session) return yield* Effect.fail(fail());
    return parsed;
  });
  const check = Effect.fnUntraced(function* (row: RemoteMachineJournal) {
    const { view, membershipId } = yield* access();
    const material = row.material;
    if (!material || material.pairingSessionId !== row.offer.pairingSessionId)
      return yield* Effect.fail(fail());
    // The machine's keys come from its own evidence; the deviceId commits to all of them.
    const bundle = yield* Effect.fromResult(
      evidenceKeyBundle(fromHex(material.possessionEvidenceHex))
    );
    const bound = yield* verifyDeviceCredentialBindingV2(
      {
        genesis: view.genesis.toBytes(),
        pairingSessionId: fromHex(material.pairingSessionId),
        deviceId: fromHex(material.deviceId),
        credentialHash: fromHex(material.credentialHash),
      },
      bundle.signingPublicKey,
      fromHex(material.bindingSignature)
    );
    if (!bound) return yield* Effect.fail(fail());
    const possession = yield* Effect.fromResult(
      verifyDevicePossession({
        genesis: view.genesis,
        membershipId: Result.getOrThrow(Bytes.membershipId(fromHex(membershipId))),
        kind: 'machine',
        machineId: material.machineId,
        evidence: fromHex(material.possessionEvidenceHex),
        deviceId: fromHex(material.deviceId),
        transportPublicKey: bundle.transportPublicKey,
        encryptionPublicKey: bundle.encryptionPublicKey,
      })
    );
    if (row.request) {
      const signed = yield* Effect.fromResult(decodeRecord(fromHex(row.request.recordHex)));
      const body = signed.body;
      if (
        body.type !== 'ordinary' ||
        toHex(body.signer.toBytes()) !== toHex(input.ledgerSigner.deviceId) ||
        body.operation.type !== 'admitDevice' ||
        body.operation.kind !== 'machine' ||
        body.operation.machineId !== material.machineId ||
        !body.operation.possessionDigest.equals(possession.possessionDigest) ||
        !Result.getOrElse(hasVerifiedRecordHash(view, body.previousHash), () => false)
      )
        return yield* Effect.fail(fail('local-evidence-conflict'));
    }
    const admitted = deviceByTransportKey(view.inspectState(), bundle.transportPublicKey);
    if (admitted) {
      if (
        admitted.kind !== 'machine' ||
        admitted.machineId !== material.machineId ||
        toHex(admitted.membershipId.toBytes()) !== membershipId ||
        toHex(admitted.deviceId.toBytes()) !== material.deviceId
      )
        return yield* Effect.fail(fail());
      return {
        view,
        admitted: true,
        proposal: null,
        evidence: possession.evidence,
        transport: toHex(bundle.transportPublicKey),
      };
    }
    const previous = [...view.inspectState().devices.values()].find(
      (d) => d.kind === 'machine' && d.machineId === material.machineId
    );
    const signer = Result.getOrThrow(Bytes.deviceId(input.ledgerSigner.deviceId));
    const command = {
      _tag: 'AdmitDevice',
      kind: 'machine',
      machineId: material.machineId,
      replaces: previous ? previous.deviceId : null,
      keyBundle: possession.keyBundle,
      possessionDigest: possession.possessionDigest,
    } as const;
    const eligible = checkLedgerCommand(view, signer, command);
    if (Result.isFailure(eligible))
      return yield* Effect.fail(
        fail(eligible.failure.code === 'replay' ? 'pairing_key_revoked' : 'invalid-input')
      );
    const proposal = prepareLedgerCommand(view, signer, command);
    return {
      view,
      admitted: false,
      proposal: Result.isSuccess(proposal) ? proposal.success : null,
      evidence: possession.evidence,
      transport: toHex(bundle.transportPublicKey),
    };
  });
  const inspect = Effect.fnUntraced(function* (session: string) {
    const row = yield* input.local(required(session));
    const result = yield* status(
      session,
      input.relay.inspect({ ...deviceAccess(session), includeDetails: true })
    );
    if (['cancelled', 'expired', 'conflict', 'ready'].includes(result.status)) {
      clearClaimSecret(session);
    }
    let summary: string | null = null;
    let macVerified = false;
    if (result.material && staged.has(result.status)) {
      const secret = claimSecrets.get(session);
      if (secret && result.claimMac) {
        macVerified = yield* Effect.tryPromise({
          try: () =>
            verifyRemoteMachineClaimMacV1({
              claimSecret: toHex(secret),
              pairingSessionId: session,
              genesisHash: row.offer.genesisHash,
              material: result.material!,
              claimMac: result.claimMac!,
            }),
          catch: () => fail(),
        });
      }
      if (macVerified || row.request !== null || result.status === 'ready') {
        yield* input.local(
          Effect.gen(function* () {
            const current = yield* required(session);
            const material = result.material!;
            if (current.material && JSON.stringify(current.material) !== JSON.stringify(material))
              return yield* Effect.fail(fail());
            const next = { ...current, material };
            yield* check(next);
            if (!current.material) yield* input.store.save(current, next);
          })
        );
        summary = yield* Effect.tryPromise({
          try: () => remoteMachineSummaryV2(row.offer, result.material!),
          catch: () => fail(),
        });
      }
    }
    return { ...result, summary, macVerified };
  });
  const begin = Effect.fnUntraced(function* () {
    const row = yield* input.local(
      Effect.gen(function* () {
        const old = yield* read();
        if (old && !old.retired) return old;
        const { saved } = yield* stored();
        const { view, membershipId } = yield* access();
        const now = yield* Clock.currentTimeMillis;
        const checkpoint = yield* Effect.fromResult(latestVerifiedCheckpoint(view));
        const offer = yield* signRemoteMachineOfferV2(
          {
            version: 2,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            genesisHash: toHex(view.genesis.toBytes()),
            membershipId,
            checkpointPosition: checkpoint.position,
            checkpointHash: toHex(checkpoint.hash.toBytes()),
            pairingSessionId: toHex(crypto.getRandomValues(new Uint8Array(16))),
            token: toHex(crypto.getRandomValues(new Uint8Array(32))),
            ...input.endpoints,
            expiresAt: now + REMOTE_MACHINE_OFFER_LIFETIME_MS,
          },
          input.ledgerSigner
        );
        const next = { offer, material: null, request: null, retired: false };
        yield* input.store.save(saved, next);
        return next;
      })
    );
    const claimSecret = getOrCreateClaimSecret(row.offer.pairingSessionId);
    const result = yield* status(
      row.offer.pairingSessionId,
      input.relay.begin({
        workspaceId: input.workspaceId,
        credential: input.credential,
        offer: row.offer,
      })
    );
    const encoded = encodeRemoteMachineCommandPayload(row.offer, toHex(claimSecret));
    return { ...result, payload: encoded, command: `lody machine pair --offer ${encoded}` };
  });
  const approve = Effect.fnUntraced(function* (session: string, summary: string) {
    yield* input.appendDuePrefix();
    const preview = yield* inspect(session);
    if (!staged.has(preview.status)) return yield* Effect.fail(fail());
    const existing = yield* input.local(required(session));
    if (!preview.macVerified && existing.request === null)
      return yield* Effect.fail(fail('pairing_mac_invalid'));
    if (!preview.summary || preview.summary !== summary) return yield* Effect.fail(fail());
    const pending = yield* input.local(
      Effect.gen(function* () {
        const row = yield* required(session);
        const checked = yield* check(row);
        if (checked.admitted) return row;
        if (row.request) return row;
        if (!checked.proposal) return yield* Effect.fail(fail());
        const record = yield* signLedgerRecord(checked.proposal, input.ledgerSigner);
        const next = {
          ...row,
          request: { requestId: `remote-device-${crypto.randomUUID()}`, recordHex: toHex(record) },
        };
        yield* input.store.save(row, next);
        return next;
      })
    );
    if (pending.request) {
      // A lost acknowledgement never permits a new signature; verified readback below decides.
      const appended = yield* Effect.result(
        input.relay.append({
          workspaceId: input.workspaceId,
          ...pending.request,
          evidenceHex: pending.material!.possessionEvidenceHex,
          credentialHash: pending.material!.credentialHash,
          machinePairingSessionId: session,
        })
      );
      if (
        Result.isFailure(appended) &&
        appended.failure instanceof Error &&
        appended.failure.message === 'e2ee_pairing_key_revoked'
      )
        return yield* Effect.fail(appended.failure);
    } else {
      yield* status(session, input.relay.authorizeExisting(deviceAccess(session)));
    }
    yield* input.refresh();
    yield* input.local(
      Effect.gen(function* () {
        const row = yield* required(session);
        const checked = yield* check(row);
        if (!checked.admitted) return yield* Effect.fail(fail('append_unconfirmed'));
        if (row.request) {
          if (
            !Result.getOrElse(
              hasVerifiedRecordHash(checked.view, hashRecordBytes(fromHex(row.request.recordHex))),
              () => false
            )
          )
            return yield* Effect.fail(fail('local-evidence-conflict'));
        }
      })
    );
    const bundle = yield* Effect.fromResult(
      evidenceKeyBundle(fromHex(pending.material!.possessionEvidenceHex))
    );
    yield* input.keyRound(toHex(deviceIdOf(bundle)));
    const result = yield* inspect(session);
    return {
      admitted: result.status === 'admitted' || result.status === 'ready',
      ready: result.status === 'ready',
    };
  });
  const cancel = Effect.fnUntraced(function* (session: string) {
    clearClaimSecret(session);
    yield* input.local(required(session));
    const result = yield* status(session, input.relay.cancel(deviceAccess(session)));
    if (!['cancelled', 'expired', 'conflict', 'ready'].includes(result.status))
      return yield* Effect.fail(fail());
    if (!result.noAdmissionReserved) yield* input.refresh();
    yield* input.local(
      Effect.gen(function* () {
        const row = yield* required(session);
        if (row.request && !result.noAdmissionReserved) {
          const { view } = yield* access();
          const signedBytes = fromHex(row.request.recordHex);
          const signed = yield* Effect.fromResult(decodeRecord(signedBytes));
          if (signed.body.type !== 'ordinary') return yield* Effect.fail(fail());
          const parent = signed.body.previousHash;
          const settled =
            Result.getOrElse(
              hasVerifiedRecordHash(view, hashRecordBytes(signedBytes)),
              () => false
            ) ||
            (Result.getOrElse(hasVerifiedRecordHash(view, parent), () => false) &&
              !view.head.equals(parent));
          if (!settled) return yield* Effect.fail(fail());
        }
        yield* input.store.save(row, { ...row, retired: true });
      })
    );
    return result;
  });
  return {
    begin: () => serial.withPermit(begin()),
    inspect: (session: string) => serial.withPermit(inspect(session)),
    approve: (session: string, summary: string) => serial.withPermit(approve(session, summary)),
    cancel: (session: string) => serial.withPermit(cancel(session)),
  };
}
