import type { E2eeWorkspaceRuntime } from '@lody/platform';
import {
  makeAutomaticPairingRuntime,
  type AutomaticPairingRelay,
} from '../src/automatic-pairing-runtime';
import type { E2eeAutomaticPairingRecord } from '@lody/cloud-api';
import {
  decodePairingRequest,
  encodePairingSecret,
  formatPairingString,
} from '@lody/e2ee-core/protocol';
import { Deferred, Effect, Result } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import {
  makeAccountPairing,
  type AccountPairingAdmissionRecord,
  type AccountPairingRequestRecord,
  type AccountPairingStore,
} from '../src/account-pairing';
import { accountPairingStoreChecks } from './account-pairing-store-contract';
import { pairingEvidence, syntheticRecord } from './pairing-evidence';

/** The product's exact access-loss results only, as `e2eeAccessLoss` recognizes them. */
const exactAccessLoss = (error: unknown) =>
  error instanceof Error &&
  (error.message === 'e2ee_device_revoked' || error.message === 'e2ee_member_removed')
    ? error.message
    : null;

/** A well-formed pairing code under which no request was ever submitted. */
const unknownPairingCode = () =>
  formatPairingString(
    Result.getOrThrow(encodePairingSecret(crypto.getRandomValues(new Uint8Array(16))))
  );

/** A requester-shows request a native host returns for an automatic request. */
const shownRequest = (
  input: { expiresAt?: number },
  workspaceIds: readonly string[] = ['w1']
): import('@lody/platform').E2eeAccountPairingRequestState => ({
  lookupId: 'c3'.repeat(16),
  direction: 'requester-shows',
  pairingString: unknownPairingCode(),
  expiresAt: input.expiresAt ?? 600_000,
  status: 'waiting',
  workspaces: workspaceIds.map((workspaceId) => ({
    workspaceId,
    name: workspaceId,
    state: 'pending' as const,
  })),
});

/** Reference store for tests: the same semantics as the durable adapters. */
function memoryStore(): AccountPairingStore {
  const terminal = new Map<string, 'approved' | 'declined' | 'expired' | 'cancelled'>();
  const requests: AccountPairingRequestRecord[] = [];
  const joined = new Map<string, Set<string>>();
  const approved = new Map<string, { request: Uint8Array; requestTag: string }>();
  const admissions = new Map<string, AccountPairingAdmissionRecord>();
  const key = (workspaceId: string, signingKey: string) => `${workspaceId}\u0000${signingKey}`;
  return {
    terminal: (id) => Effect.sync(() => terminal.get(id) ?? null),
    settle: (id, _role, state) =>
      Effect.sync(() => {
        if (!terminal.has(id)) terminal.set(id, state);
      }),
    latestRequest: () => Effect.sync(() => requests.at(-1) ?? null),
    hasRequest: (id) => Effect.sync(() => requests.some((item) => item.lookupId === id)),
    insertRequest: (record) =>
      requests.some((item) => item.lookupId === record.lookupId)
        ? Effect.fail(new Error('duplicate request'))
        : Effect.sync(() => void requests.push(record)),
    joined: (id) => Effect.sync(() => new Set(joined.get(id) ?? [])),
    addJoined: (id, workspaceId) =>
      Effect.sync(() => void joined.set(id, new Set([...(joined.get(id) ?? []), workspaceId]))),
    approvedRequest: (id) => Effect.sync(() => approved.get(id) ?? null),
    putApprovedRequest: (id, request, requestTag) =>
      Effect.sync(() => {
        if (!approved.has(id)) approved.set(id, { request, requestTag });
      }),
    admission: (workspaceId, signingKey) =>
      Effect.sync(() => admissions.get(key(workspaceId, signingKey)) ?? null),
    insertAdmission: (record) =>
      admissions.has(key(record.workspaceId, record.signingKey))
        ? Effect.fail(new Error('duplicate admission'))
        : Effect.sync(
            () => void admissions.set(key(record.workspaceId, record.signingKey), record)
          ),
    setAdmissionInvitation: (workspaceId, signingKey, invitation) =>
      Effect.sync(() => {
        const current = admissions.get(key(workspaceId, signingKey));
        if (current && !current.invitation)
          admissions.set(key(workspaceId, signingKey), { ...current, invitation });
      }),
    deleteAdmission: (workspaceId, signingKey, requestId) =>
      Effect.sync(() => {
        if (admissions.get(key(workspaceId, signingKey))?.requestId === requestId)
          admissions.delete(key(workspaceId, signingKey));
      }),
    admissionCount: (id) =>
      Effect.sync(() => [...admissions.values()].filter((item) => item.lookupId === id).length),
  };
}

describe('account pairing store contract (reference)', () => {
  for (const [name, check] of accountPairingStoreChecks(async () => memoryStore())) it(name, check);
});

describe('portable account pairing workflow', () => {
  it.each([
    'before-confirmation',
    'during-cancellation',
    'other-workspace',
    'reader-handoff',
  ] as const)(
    'preserves verified admission during explicit pairing recovery: %s',
    async (timing) => {
      const lookupId = 'a1'.repeat(16);
      const waiting = {
        lookupId,
        status: 'waiting' as const,
        direction: 'approver-shows' as const,
        pairingString: null,
        expiresAt: 600_000,
        workspaces: [{ workspaceId: 'w1', name: 'Alpha', state: 'pending' as const }],
      };
      let state: import('@lody/platform').E2eeAccountPairingRequestState =
        timing === 'before-confirmation' || timing === 'reader-handoff'
          ? {
              ...waiting,
              status: 'joined',
              workspaces: [{ workspaceId: 'w1', name: 'Alpha', state: 'joined' }],
            }
          : timing === 'other-workspace'
            ? {
                ...waiting,
                status: 'joined',
                workspaces: [{ workspaceId: 'w2', name: 'Beta', state: 'joined' }],
              }
            : waiting;
      let entered!: () => void, release!: () => void;
      const cancelling = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const resumed = new Promise<void>((resolve) => {
        release = resolve;
      });
      let readers = 0;
      const recovered = makeAutomaticPairingRuntime({
        account: () => 'synthetic-account',
        workspaces: () => [{ workspaceId: 'w1', name: 'Alpha', genesisHash: '11'.repeat(32) }],
        deviceName: 'Phone',
        canPresent: () => true,
        accessLoss: exactAccessLoss,
        crypto,
        now: () => 0,
        run: Effect.runPromise,
        relay: {
          pending: () => Effect.succeed([]),
          read: () => Effect.succeed(null),
          exchange: (command) =>
            command.context
              ? Effect.succeed({ context: command.context, state: 'pending' })
              : Effect.fail(new Error('advisory cleanup offline')),
        },
        runtime: {
          accountPairingRequest: async () => structuredClone(state),
          requestAccountPairing: async (input: { expiresAt?: number }) => shownRequest(input),
          cancelAccountPairing: async (input?: { expectedLookupId: string }) => {
            expect(input).toEqual({ expectedLookupId: lookupId });
            entered();
            await resumed;
            // Actual native cancellation preserves an already settled admission.
            if (state.status === 'waiting') state = { ...state, status: 'expired' };
          },
          open: async () => {
            readers++;
            return { readerOwner: 'automatic-key-receive' };
          },
          close: async () => {
            readers--;
          },
          status: async () => {
            if (timing === 'reader-handoff' && readers === 0) throw new Error('e2ee_not_open');
            return {
              deviceKind: 'personal',
              hasDeviceCredential: true,
              hasCurrentKey: timing !== 'reader-handoff',
            };
          },
          refresh: async () => {
            expect(readers).toBe(1);
            return { deviceKind: 'personal', hasDeviceCredential: true, hasCurrentKey: true };
          },
        } as unknown as E2eeWorkspaceRuntime,
      });
      try {
        const result = recovered.restartAutomaticPairing('w1', { expectedLookupId: lookupId });
        if (timing === 'during-cancellation') {
          await cancelling;
          state = {
            ...waiting,
            status: 'joined',
            workspaces: [{ workspaceId: 'w1', name: 'Alpha', state: 'joined' }],
          };
          release();
        }
        expect((await result).phase).toBe(timing === 'other-workspace' ? 'waiting' : 'joined');
        expect(state.status).toBe('joined');
        expect(state.lookupId).toBe(lookupId);
        expect(readers).toBe(0);
      } finally {
        release();
        recovered.disposeAutomaticPairing();
      }
    }
  );
  it.each([
    'cancel',
    'expiry',
    'renderer-recovery',
    'replacement',
    'old-host',
    'concurrent-poll',
  ] as const)(
    'preserves the first native request and workspace when another window is refused, then %s',
    async (cleanup) => {
      let time = 0;
      const hints = [
        { workspaceId: 'w1', name: 'Alpha', genesisHash: '11'.repeat(32) },
        { workspaceId: 'w2', name: 'Beta', genesisHash: '22'.repeat(32) },
      ];
      const contexts = new Map<string, E2eeAutomaticPairingRecord>();
      const discovery: AutomaticPairingRelay = {
        pending: () => Effect.sync(() => structuredClone([...contexts.values()])),
        read: (id) => Effect.sync(() => structuredClone(contexts.get(id) ?? null)),
        exchange: (command) =>
          Effect.sync(() => {
            let row = contexts.get(command.id);
            if (!row) {
              if (!command.context) throw new Error('missing discovery original');
              row = { context: structuredClone(command.context), state: 'pending' };
              contexts.set(command.id, row);
            }
            if (command.terminal) row.state = command.terminal;
            return structuredClone(row);
          }),
      };
      const store = memoryStore();
      type Submitted = Parameters<Parameters<typeof makeAccountPairing>[0]['relay']['submit']>[0];
      const submitted = new Map<string, Submitted>();
      const native = makeAccountPairing({
        store,
        now: () => time,
        account: 'synthetic-account',
        deviceName: 'Synthetic phone',
        relay: {
          submit: (input) =>
            Effect.sync(() => {
              submitted.set(input.lookupId, structuredClone(input));
              return {
                requestId: input.lookupId,
                status: 'pending' as const,
                deviceName: input.deviceName,
                requestedAt: 0,
                expiresAt: input.expiresAt,
                approximateLocation: null,
              };
            }),
          read: () => Effect.succeed(null),
          claim: () => Effect.succeed({ status: 'pending' as const, approvals: [] }),
          publish: () => Effect.void,
          decline: () => Effect.void,
        },
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: () =>
          Effect.succeed(
            hints.map((hint) => ({
              workspaceId: hint.workspaceId,
              name: hint.name,
              genesis: new Uint8Array(32).fill(hint.workspaceId === 'w1' ? 0x11 : 0x22),
              identity: () =>
                Effect.succeed({
                  possessionEvidence: pairingEvidence(0x30),
                  credentialHash: new Uint8Array(32).fill(0x60),
                }),
              accept: () => Effect.void,
            }))
          ),
      });
      const host = {
        accountPairingRequest: () => Effect.runPromise(native.accountPairingRequest()),
        requestAccountPairing: async (
          input: Parameters<NonNullable<E2eeWorkspaceRuntime['requestAccountPairing']>>[0]
        ) =>
          Effect.runPromise(
            native.requestAccountPairing({
              pairingString: input.pairingString,
              expiresAt: input.expiresAt,
              preserveExisting: input.preserveExisting,
              workspaceId: input.workspace?.workspaceId,
            })
          ),
        cancelAccountPairing: (input?: { expectedLookupId: string }) =>
          Effect.runPromise(native.cancelAccountPairing(input)),
      } as unknown as E2eeWorkspaceRuntime;
      // The second window read "no request" before the first one submitted, so only the
      // native owner's own check stands between it and the first window's request.
      let secondReachedHost!: () => void, releaseSecond!: () => void;
      const secondAtHost = new Promise<void>((resolve) => (secondReachedHost = resolve));
      const secondMayContinue = new Promise<void>((resolve) => (releaseSecond = resolve));
      const secondHost = {
        ...host,
        requestAccountPairing: async (
          input: Parameters<NonNullable<E2eeWorkspaceRuntime['requestAccountPairing']>>[0]
        ) => {
          secondReachedHost();
          await secondMayContinue;
          return host.requestAccountPairing!(input);
        },
      } as E2eeWorkspaceRuntime;
      const common = {
        relay: discovery,
        account: () => 'synthetic-account',
        workspaces: () => hints,
        deviceName: 'Synthetic phone',
        canPresent: () => true,
        accessLoss: exactAccessLoss,
        crypto,
        now: () => time,
        run: Effect.runPromise,
      };
      // Separate coordinators model separate renderers; a per-renderer request
      // slot cannot protect the shared host from this interleaving.
      const first = makeAutomaticPairingRuntime({ ...common, runtime: host });
      const second = makeAutomaticPairingRuntime({ ...common, runtime: secondHost });
      try {
        const secondStart = second.startAutomaticPairing('w2');
        await secondAtHost;
        time = 1_000;
        const shown = await first.startAutomaticPairing('w1');
        expect(shown.phase).toBe('waiting');
        releaseSecond();
        await expect(secondStart).rejects.toThrow('e2ee_pairing-elsewhere');
        // A later poll of the refused window reads the first request and is refused too.
        await expect(second.automaticPairingState('w2')).rejects.toThrow('e2ee_pairing-elsewhere');
        expect(submitted.size).toBe(1);
        const original = [...submitted.values()][0]!;
        expect(original.expiresAt).toBe(601_000);
        expect(original.workspaces).toEqual([
          { workspaceId: 'w1', genesisHash: hints[0]!.genesisHash },
          { workspaceId: 'w2', genesisHash: hints[1]!.genesisHash },
        ]);
        const saved = await Effect.runPromise(store.latestRequest());
        expect(saved?.lookupId).toBe(original.lookupId);
        expect(await Effect.runPromise(store.terminal(original.lookupId))).toBeNull();
        expect(decodePairingRequest(saved!.request)).toMatchObject({
          _tag: 'Success',
          success: {
            rows: [
              expect.objectContaining({ genesis: new Uint8Array(32).fill(0x11) }),
              expect.objectContaining({ genesis: new Uint8Array(32).fill(0x22) }),
            ],
          },
        });
        // The code is shown only on this device; the discovery relay never carries it.
        expect(JSON.stringify([...contexts.values()])).not.toContain(shown.pairingString);
        if (
          cleanup === 'renderer-recovery' ||
          cleanup === 'replacement' ||
          cleanup === 'old-host' ||
          cleanup === 'concurrent-poll'
        ) {
          first.disposeAutomaticPairing();
          let suspendSubmission = false;
          let submissionEntered!: () => void, releaseSubmission!: () => void;
          const enteredSubmission = new Promise<void>((resolve) => {
            submissionEntered = resolve;
          });
          const submissionReady = new Promise<void>((resolve) => {
            releaseSubmission = resolve;
          });
          const recoveringHost = {
            ...host,
            requestAccountPairing: async (
              input: Parameters<NonNullable<E2eeWorkspaceRuntime['requestAccountPairing']>>[0]
            ) => {
              if (suspendSubmission) {
                suspendSubmission = false;
                submissionEntered();
                await submissionReady;
              }
              return host.requestAccountPairing!(input);
            },
            accountPairingRequest: async () => {
              const state = await host.accountPairingRequest!();
              if (state && cleanup === 'old-host') {
                const { lookupId: _lookupId, ...legacy } = state;
                return legacy;
              }
              return state;
            },
            cancelAccountPairing: async (input?: { expectedLookupId: string }) => {
              await host.cancelAccountPairing!(input);
              if (cleanup === 'replacement')
                await Effect.runPromise(native.requestAccountPairing({}));
            },
          } as E2eeWorkspaceRuntime;
          const reopened = makeAutomaticPairingRuntime({ ...common, runtime: recoveringHost });
          try {
            await expect(reopened.startAutomaticPairing('w1')).rejects.toThrow(
              'e2ee_pairing-elsewhere'
            );
            if (cleanup === 'concurrent-poll') {
              await Effect.runPromise(
                native.cancelAccountPairing({ expectedLookupId: original.lookupId })
              );
              suspendSubmission = true;
              const polling = reopened.automaticPairingState('w1');
              await enteredSubmission;
              const recovering = reopened.restartAutomaticPairing('w1', {
                expectedLookupId: original.lookupId,
              });
              const settled = Promise.allSettled([polling, recovering]);
              releaseSubmission();
              const results = await settled;
              expect(results[0]).toMatchObject({
                status: 'fulfilled',
                value: { phase: 'waiting' },
              });
              expect(results[1]).toMatchObject({
                status: 'rejected',
                reason: { message: 'e2ee_pairing-elsewhere' },
              });
              const pending = await Effect.runPromise(native.accountPairingRequest());
              expect(pending?.lookupId).not.toBe(original.lookupId);
              expect(pending?.status).toBe('waiting');
              // Recovery cannot retire a still-valid request submitted by a late poll.
              expect((await reopened.automaticPairingState('w1'))?.phase).toBe('waiting');
            } else if (cleanup === 'old-host') {
              await expect(
                reopened.restartAutomaticPairing('w1', { expectedLookupId: original.lookupId })
              ).rejects.toThrow('e2ee_pairing-update-required');
              expect(await Effect.runPromise(store.terminal(original.lookupId))).toBeNull();
            } else if (cleanup === 'replacement') {
              await expect(
                reopened.restartAutomaticPairing('w1', { expectedLookupId: original.lookupId })
              ).rejects.toThrow('e2ee_pairing-elsewhere');
              const replacement = await Effect.runPromise(native.accountPairingRequest());
              expect(replacement?.status).toBe('waiting');
              expect(replacement?.lookupId).not.toBe(original.lookupId);
              await expect(
                reopened.restartAutomaticPairing('w1', { expectedLookupId: original.lookupId })
              ).rejects.toThrow('e2ee_pairing-elsewhere');
              expect(await Effect.runPromise(native.accountPairingRequest())).toEqual(replacement);
            } else {
              const restarted = await reopened.restartAutomaticPairing('w1', {
                expectedLookupId: original.lookupId,
              });
              expect(restarted.phase).toBe('waiting');
              expect(restarted.pairingString).not.toBe(shown.pairingString);
              expect((await Effect.runPromise(native.accountPairingRequest()))?.lookupId).not.toBe(
                original.lookupId
              );
              expect(await Effect.runPromise(store.terminal(original.lookupId))).toBe('cancelled');
            }
          } finally {
            releaseSubmission();
            reopened.disposeAutomaticPairing();
          }
          return;
        }
        if (cleanup === 'cancel') await second.cancelAutomaticPairing('w2');
        else {
          // The refused window's own request expires first; starting it again still
          // leaves the first window's request alone.
          time = 600_001;
          await expect(second.startAutomaticPairing('w2')).rejects.toThrow(
            'e2ee_pairing-elsewhere'
          );
        }
        expect(await Effect.runPromise(store.terminal(original.lookupId))).toBeNull();
        expect((await first.automaticPairingState('w1'))?.phase).toBe('waiting');
        expect([...submitted.values()]).toEqual([original]);
        await first.cancelAutomaticPairing('w1');
        expect(await Effect.runPromise(store.terminal(original.lookupId))).toBe('cancelled');
      } finally {
        releaseSecond();
        first.disposeAutomaticPairing();
        second.disposeAutomaticPairing();
      }
    }
  );

  it.each([
    ['an Admin approver with a snapshot invitation', new Uint8Array([7]), 'w1', false, 'approve'],
    ['an automatic Admin approval', new Uint8Array([7]), 'w1', true, 'approve'],
    ['an automatic Member approval', null, 'history:w1', true, 'approve'],
    ['a Member approver through full history', null, 'history:w1', false, 'approve'],
    ['an automatic decline', null, 'history:w1', true, 'decline'],
    ['an automatic cancellation', null, 'history:w1', true, 'cancel'],
    [
      'a cancellation whose relay notice never settles, then a fresh request',
      null,
      'history:w1',
      true,
      'offline-cancel',
    ],
    ['an expired automatic approval', null, 'history:w1', true, 'expire'],
    [
      'an automatic approval first given a code from no request',
      null,
      'history:w1',
      true,
      'other-code',
    ],
    [
      'a background device notification followed by foreground approval',
      null,
      'history:w1',
      true,
      'background',
    ],
  ] as const)(
    'runs request, approval and install for %s',
    async (_, invitation, install, automatic, action) => {
      let time = 0;
      let foreground = action !== 'background';
      const notices: string[] = [];
      const now = () => (automatic ? time : Date.now());
      const fill = (byte: number, size = 32) => new Uint8Array(size).fill(byte);
      const requests = new Map<string, Record<string, unknown>>();
      const approvals = new Map<string, unknown[]>();
      const relay = {
        submit: (args: { lookupId: string; expiresAt: number; deviceName: string }) =>
          Effect.sync(() => {
            requests.set(args.lookupId, { ...args, requestId: 'request-1' });
            return {
              requestId: 'request-1',
              status: 'pending' as const,
              deviceName: args.deviceName,
              approximateLocation: null,
              requestedAt: 0,
              expiresAt: args.expiresAt,
            };
          }),
        read: (lookupId: string) =>
          Effect.sync(() => {
            const row = requests.get(lookupId) as never;
            return row
              ? { ...(row as object), status: 'pending', approximateLocation: null, requestedAt: 0 }
              : null;
          }) as never,
        decline: () => Effect.void,
        publish: (args: { lookupId: string }) =>
          Effect.sync(() => void approvals.set(args.lookupId, [{ ...args, publishedAt: 0 }])),
        claim: (lookupId: string) =>
          Effect.sync(() => ({
            status: 'pending' as const,
            approvals: (approvals.get(lookupId) ?? []) as never,
          })),
      };
      const installed: string[] = [];
      // Exact evidence bytes each admission append submits.
      const appendedEvidence: Uint8Array[] = [];
      const requester = makeAccountPairing({
        store: memoryStore(),
        now,
        account: 'synthetic-account',
        deviceName: 'Synthetic browser',
        relay: relay as never,
        approverWorkspaces: () => Effect.succeed([]),
        requesterWorkspaces: () =>
          Effect.succeed([
            {
              workspaceId: 'w1',
              name: 'Alpha',
              genesis: fill(0x11),
              identity: () =>
                Effect.succeed({
                  possessionEvidence: pairingEvidence(0x30),
                  credentialHash: fill(0x60),
                }),
              accept: () => Effect.sync(() => void installed.push('w1')),
              acceptHistory: () => Effect.sync(() => void installed.push('history:w1')),
            },
          ]),
      });
      const approver = makeAccountPairing({
        store: memoryStore(),
        now,
        account: 'synthetic-account',
        deviceName: 'Synthetic desktop',
        relay: relay as never,
        requesterWorkspaces: () => Effect.succeed([]),
        approverWorkspaces: () =>
          Effect.succeed([
            {
              workspaceId: 'w1',
              name: 'Alpha',
              genesis: fill(0x11),
              deviceId: fill(0x70),
              sign: () => Effect.succeed({ requestId: 'admit-1', record: syntheticRecord(9) }),
              append: (_requestId, _record, _credentialHash, evidence) =>
                Effect.sync(() => void appendedEvidence.push(evidence)),
              invitation: () => Effect.succeed(invitation),
              access: () => Effect.succeed({ workspaceId: 'w1', credential: '99'.repeat(32) }),
            },
          ]),
      });
      if (automatic) {
        const contexts = new Map<string, E2eeAutomaticPairingRecord>();
        // A hosted client queues mutations while offline: a held terminal write never settles.
        let releaseTerminal: (() => void) | undefined;
        let terminalHold: Promise<void> | undefined;
        const discovery: AutomaticPairingRelay = {
          pending: () =>
            Effect.sync(() =>
              structuredClone([...contexts.values()].filter((row) => row.state === 'pending'))
            ),
          read: (id) => Effect.sync(() => structuredClone(contexts.get(id) ?? null)),
          exchange: (command) => {
            const held = command.terminal ? terminalHold : undefined;
            const write = () =>
              Effect.sync(() => {
                let row = contexts.get(command.id);
                if (!row) {
                  if (!command.context) throw new Error('missing discovery original');
                  row = { context: structuredClone(command.context), state: 'pending' };
                  contexts.set(command.id, row);
                }
                if (command.terminal) row.state = command.terminal;
                return structuredClone(row);
              });
            return held ? Effect.promise(() => held).pipe(Effect.flatMap(write)) : write();
          },
        };
        let lostReply = true;
        const requestingRuntime = {
          requestAccountPairing: async (
            input: Parameters<typeof requester.requestAccountPairing>[0]
          ) => {
            const result = await Effect.runPromise(requester.requestAccountPairing(input));
            if (lostReply) {
              lostReply = false;
              throw new Error('synthetic lost IPC reply');
            }
            return result;
          },
          accountPairingRequest: () => Effect.runPromise(requester.accountPairingRequest()),
          cancelAccountPairing: () => Effect.runPromise(requester.cancelAccountPairing()),
          status: async () => ({
            deviceKind: 'personal',
            hasDeviceCredential: installed.length > 0,
            hasCurrentKey: installed.length > 0,
          }),
        } as unknown as E2eeWorkspaceRuntime;
        let lostApprovalReply = true;
        let nativeDeclines = 0;
        const approvingRuntime = {
          inspectAccountPairing: (value: string) =>
            Effect.runPromise(approver.inspectAccountPairing(value)),
          approveAccountPairing: async (
            input: Parameters<typeof approver.approveAccountPairing>[0]
          ) => {
            const result = await Effect.runPromise(approver.approveAccountPairing(input));
            if (lostApprovalReply) {
              lostApprovalReply = false;
              throw new Error('synthetic lost approval reply');
            }
            return result;
          },
          declineAccountPairing: (input: Parameters<typeof approver.declineAccountPairing>[0]) => {
            nativeDeclines += 1;
            return Effect.runPromise(approver.declineAccountPairing(input));
          },
          readIdentity: async () => ({ workspaceId: 'w1', genesisHash: '11'.repeat(32) }),
        } as unknown as E2eeWorkspaceRuntime;
        const common = {
          relay: discovery,
          account: () => 'synthetic-account',
          workspaces: () => [{ workspaceId: 'w1', name: 'Alpha', genesisHash: '11'.repeat(32) }],
          deviceName: 'Synthetic phone',
          canPresent: () => foreground,
          accessLoss: exactAccessLoss,
          notifyPending: (id: string) => {
            notices.push(id);
          },
          crypto,
          now,
          run: Effect.runPromise,
        };
        const phone = makeAutomaticPairingRuntime({ ...common, runtime: requestingRuntime });
        const desktop = makeAutomaticPairingRuntime({ ...common, runtime: approvingRuntime });
        try {
          // The host journaled the request before its reply was lost; the retry resumes
          // that same request instead of drawing another code.
          await expect(phone.startAutomaticPairing('w1')).rejects.toThrow(
            'synthetic lost IPC reply'
          );
          expect(await desktop.pendingAutomaticPairing()).toEqual([]);
          time = 5000;
          const waiting = await phone.automaticPairingState('w1');
          expect(waiting?.phase).toBe('waiting');
          const shown = waiting!.pairingString!;
          expect(requests.size).toBe(1);
          expect([...requests.values()][0]!.expiresAt).toBe(600_000);
          // The announcement is discovery only: the relay never carries the code.
          expect(JSON.stringify([...contexts.values()])).not.toContain(shown);
          if (action === 'background') {
            expect(await desktop.pendingAutomaticPairing()).toEqual([]);
            expect(await desktop.pendingAutomaticPairing()).toEqual([]);
            expect(notices).toHaveLength(1);
            foreground = true;
          }
          const reviews = await desktop.pendingAutomaticPairing();
          expect(reviews).toHaveLength(1);
          expect(reviews[0]!.workspaceId).toBe('w1');
          // Without the new device's code the approver knows no workspaces and signs nothing.
          expect(reviews[0]).not.toHaveProperty('workspaces');
          expect(reviews[0]).not.toHaveProperty('pairingString');
          await expect(desktop.approveAutomaticPairing(reviews[0]!.id)).rejects.toThrow(
            'e2ee_pairing-tampered'
          );
          expect(approvals.size).toBe(0);
          if (action === 'decline') {
            await desktop.verifyAutomaticPairingCode(reviews[0]!.id, shown);
            await desktop.declineAutomaticPairing(reviews[0]!.id);
            expect(nativeDeclines).toBe(1);
            expect((await phone.automaticPairingState('w1'))?.phase).toBe('declined');
            expect(installed).toEqual([]);
            return;
          }
          if (action === 'cancel') {
            await phone.cancelAutomaticPairing('w1');
            expect(await desktop.pendingAutomaticPairing()).toEqual([]);
            expect(installed).toEqual([]);
            // Returning to automatic pairing starts over instead of showing the ended one.
            expect(await phone.automaticPairingState('w1')).toBeNull();
            const fresh = await phone.startAutomaticPairing('w1');
            expect(fresh.phase).toBe('waiting');
            expect(fresh.id).not.toBe(waiting!.id);
            expect(fresh.pairingString).not.toBe(shown);
            return;
          }
          if (action === 'offline-cancel') {
            // Offline: the hosted client queues the `cancelled` write and never settles it.
            terminalHold = new Promise((resolve) => (releaseTerminal = resolve));
            let cancelled = false;
            const cancelling = phone.cancelAutomaticPairing('w1').then(() => {
              cancelled = true;
            });
            // The local cancellation is done; nothing waits on the relay for this request.
            expect(await phone.automaticPairingState('w1')).toBeNull();
            const fresh = await phone.startAutomaticPairing('w1');
            expect(fresh.phase).toBe('waiting');
            expect(fresh.id).not.toBe(waiting!.id);
            expect(cancelled).toBe(false);
            terminalHold = undefined;
            releaseTerminal!();
            await cancelling;
            expect(installed).toEqual([]);
            return;
          }
          if (action === 'expire') {
            time = 600_001;
            await expect(desktop.verifyAutomaticPairingCode(reviews[0]!.id, shown)).rejects.toThrow(
              'e2ee_pairing-expired'
            );
            expect((await phone.automaticPairingState('w1'))?.phase).toBe('expired');
            expect(installed).toEqual([]);
            return;
          }
          if (action === 'other-code') {
            // A well-formed code with no request behind it is refused before anything is
            // signed. A 128-bit code cannot be guessed, so a wrong entry ends nothing.
            for (let attempt = 0; attempt < 4; attempt++)
              await expect(
                desktop.verifyAutomaticPairingCode(reviews[0]!.id, unknownPairingCode())
              ).rejects.toMatchObject({ code: 'pairing-code-mismatch' });
            expect(approvals.size).toBe(0);
            expect((await phone.automaticPairingState('w1'))?.phase).toBe('waiting');
          }
          const verified = await desktop.verifyAutomaticPairingCode(reviews[0]!.id, shown);
          expect(verified.workspaces).toEqual([{ workspaceId: 'w1', name: 'Alpha' }]);
          expect(verified.deviceName).toBe('Synthetic browser');
          await expect(desktop.approveAutomaticPairing(reviews[0]!.id)).rejects.toThrow(
            'synthetic lost approval reply'
          );
          expect(await desktop.pendingAutomaticPairing()).toEqual([]);
          expect((await phone.automaticPairingState('w1'))?.phase).toBe('joined');
          expect(installed).toEqual([install]);
          expect(await desktop.pendingAutomaticPairing()).toEqual([]);
        } finally {
          phone.disposeAutomaticPairing();
          desktop.disposeAutomaticPairing();
        }
        return;
      }
      const state = await Effect.runPromise(requester.requestAccountPairing({}));
      const preview = await Effect.runPromise(approver.inspectAccountPairing(state.pairingString!));
      expect(preview?.workspaces).toEqual([{ workspaceId: 'w1', name: 'Alpha' }]);
      const result = await Effect.runPromise(
        approver.approveAccountPairing({
          pairingString: state.pairingString!,
          requestId: 'request-1',
          workspaceIds: ['w1'],
        })
      );
      expect(result.workspaces).toEqual([{ workspaceId: 'w1', outcome: 'admitted' }]);
      expect((await Effect.runPromise(requester.accountPairingRequest()))?.status).toBe('joined');
      expect(installed).toEqual([install]);
      // The admission is submitted with the request row's own evidence, byte for byte.
      expect(appendedEvidence).toEqual([pairingEvidence(0x30)]);
    }
  );
});

describe('automatic pairing requester wake-ups', () => {
  it('watches its own live request row only while a page listens, and releases it when the request ends', async () => {
    // A requester learns of approval from the relay hint instead of its next poll; the
    // hint is held only for a live request and never outlives the page or the runtime.
    const watched = new Map<string, () => void>();
    let contexts = new Map<string, unknown>();
    const relay = {
      subscribeRead: (id: string, changed: () => void) => {
        watched.set(id, changed);
        return () => watched.delete(id);
      },
      pending: () => Effect.succeed([]),
      read: () => Effect.succeed(null),
      exchange: (command: { id: string; context?: unknown; terminal?: string }) => {
        if (command.context) contexts.set(command.id, command.context);
        return Effect.succeed({
          id: command.id,
          state: command.terminal ?? 'pending',
          context: contexts.get(command.id),
        } as unknown as E2eeAutomaticPairingRecord);
      },
    };
    const make = () =>
      makeAutomaticPairingRuntime({
        relay,
        runtime: {
          requestAccountPairing: async (input: { expiresAt?: number }) => shownRequest(input),
          accountPairingRequest: async () => null,
          cancelAccountPairing: async () => {},
        } as unknown as E2eeWorkspaceRuntime,
        account: () => 'synthetic-account',
        workspaces: () => [{ workspaceId: 'w1', name: 'Alpha', genesisHash: '11'.repeat(32) }],
        deviceName: 'Synthetic phone',
        canPresent: () => true,
        accessLoss: exactAccessLoss,
        crypto,
        now: () => 1000,
        run: Effect.runPromise,
      });
    const pairing = make();
    let wakes = 0;
    const unsubscribe = pairing.subscribeAutomaticPairing!(() => {
      wakes += 1;
    });
    const started = await pairing.startAutomaticPairing('w1');
    expect([...watched.keys()]).toEqual([started.id]);
    watched.get(started.id)!();
    expect(wakes).toBe(1);
    await pairing.cancelAutomaticPairing('w1');
    expect(watched.size).toBe(0);

    await pairing.startAutomaticPairing('w1');
    expect(watched.size).toBe(1);
    unsubscribe();
    expect(watched.size).toBe(0);

    const disposed = make();
    contexts = new Map();
    disposed.subscribeAutomaticPairing!(() => {});
    await disposed.startAutomaticPairing('w1');
    expect(watched.size).toBe(1);
    disposed.disposeAutomaticPairing();
    expect(watched.size).toBe(0);
  });
});

describe('automatic pairing requester after access loss', () => {
  type Status = Awaited<ReturnType<E2eeWorkspaceRuntime['status']>>;
  type Loss = 'e2ee_device_revoked' | 'e2ee_member_removed';
  const genesisHash = '11'.repeat(32);
  const retained = {
    genesisHash,
    deviceKind: 'personal',
    hasDeviceCredential: true,
    hasCurrentKey: false,
  } as unknown as Status;
  /** The product's exact access-loss result, as the runtime boundary projects it. */
  const exactLoss = (code: Loss) => Object.assign(new Error(code), { code });
  const setup = () => {
    let time = 0;
    const host = {
      status: vi.fn<(workspaceId: string) => Promise<Status>>(async () => retained),
      refresh: vi.fn<(workspaceId: string) => Promise<Status>>(async () => retained),
    };
    const relayed = new Map<string, unknown>();
    const pairing = makeAutomaticPairingRuntime({
      relay: {
        pending: () => Effect.succeed([]),
        read: () => Effect.succeed(null),
        exchange: (command) => {
          if (command.context) relayed.set(command.id, command.context);
          return Effect.succeed({
            id: command.id,
            state: command.terminal ?? 'pending',
            context: relayed.get(command.id),
          } as unknown as E2eeAutomaticPairingRecord);
        },
      },
      runtime: {
        status: (workspaceId: string) => host.status(workspaceId),
        refresh: (workspaceId: string) => host.refresh(workspaceId),
        open: async () => {
          throw new Error('unused');
        },
        close: async () => {},
        requestAccountPairing: async (input: { expiresAt?: number }) =>
          shownRequest(input, ['w1', 'w2']),
        accountPairingRequest: async () => null,
        cancelAccountPairing: async () => {},
      } as unknown as E2eeWorkspaceRuntime,
      account: () => 'synthetic-account',
      workspaces: () => [
        { workspaceId: 'w1', name: 'Alpha', genesisHash },
        { workspaceId: 'w2', name: 'Beta', genesisHash: '22'.repeat(32) },
      ],
      deviceName: 'Synthetic phone',
      canPresent: () => true,
      accessLoss: exactAccessLoss,
      crypto,
      now: () => time,
      run: Effect.runPromise,
    });
    return { pairing, host, advance: (ms: number) => (time += ms) };
  };

  it.each([
    ['status', 'e2ee_device_revoked', 'revoked'],
    ['status', 'e2ee_member_removed', 'removed'],
    ['receive', 'e2ee_device_revoked', 'revoked'],
    ['receive', 'e2ee_member_removed', 'removed'],
  ] as const)(
    'ends a retained admission when %s reports the exact %s, and nothing revives it',
    async (where, code, phase) => {
      const { pairing, host, advance } = setup();
      expect(await pairing.startAutomaticPairing('w1')).toMatchObject({ phase: 'syncing' });
      if (where === 'status') host.status.mockRejectedValue(exactLoss(code));
      else host.refresh.mockRejectedValue(exactLoss(code));
      expect(await pairing.automaticPairingState('w1')).toMatchObject({ phase });
      // The loss is terminal for this request: polling, time and the device's retained
      // credential coming back never turn it into an admission again.
      host.status.mockResolvedValue(retained);
      host.refresh.mockResolvedValue({ ...retained, hasCurrentKey: true } as Status);
      advance(3_600_000);
      expect(await pairing.automaticPairingState('w1')).toMatchObject({ phase });
      // Another workspace is not held back by this one's loss.
      host.status.mockRejectedValueOnce(new Error('e2ee_network'));
      expect(await pairing.startAutomaticPairing('w2')).toMatchObject({
        workspaceId: 'w2',
        phase: 'waiting',
      });
    }
  );

  it('pairs a revoked device again only on request, as a new pairing rather than its old credential', async () => {
    const { pairing, host } = setup();
    await pairing.startAutomaticPairing('w1');
    host.refresh.mockRejectedValue(exactLoss('e2ee_device_revoked'));
    const lost = await pairing.automaticPairingState('w1');
    expect(lost).toMatchObject({ phase: 'revoked' });
    // Reopening the page reads the same loss; it does not start a request by itself.
    expect(await pairing.automaticPairingState('w1')).toMatchObject({
      id: lost!.id,
      phase: 'revoked',
    });
    // Its retained credential still reads as present; that is no current admission.
    host.refresh.mockResolvedValue({ ...retained, hasCurrentKey: true } as Status);
    const again = await pairing.startAutomaticPairing('w1');
    expect(again).toMatchObject({ phase: 'waiting' });
    expect(again.id).not.toBe(lost!.id);
    expect(await pairing.automaticPairingState('w1')).toMatchObject({
      id: again.id,
      phase: 'waiting',
    });
  });

  it.each([
    ['e2ee_device_revoked', 'revoked'],
    ['e2ee_member_removed', 'removed'],
  ] as const)(
    'reports a later exact %s over its earlier joined result when the page reads it again',
    async (code, phase) => {
      const { pairing, host } = setup();
      try {
        await pairing.startAutomaticPairing('w1');
        host.refresh.mockResolvedValueOnce({ ...retained, hasCurrentKey: true } as Status);
        const joined = await pairing.automaticPairingState('w1');
        expect(joined).toMatchObject({ phase: 'joined' });
        // While nothing has changed, reading the joined result asks the host once and
        // starts nothing: no key round, no new request.
        host.status.mockResolvedValue({ ...retained, hasCurrentKey: true } as Status);
        const refreshes = host.refresh.mock.calls.length;
        expect(await pairing.automaticPairingState('w1')).toMatchObject({ phase: 'joined' });
        // Offline or an ordinary refusal never takes the completed approval back.
        host.status.mockRejectedValueOnce(new Error('e2ee_network'));
        expect(await pairing.automaticPairingState('w1')).toMatchObject({ phase: 'joined' });
        expect(host.refresh.mock.calls.length).toBe(refreshes);
        host.status.mockRejectedValue(exactLoss(code));
        host.refresh.mockRejectedValue(exactLoss(code));
        expect(await pairing.automaticPairingState('w1')).toMatchObject({
          id: joined!.id,
          phase,
        });
        // A remounted page reads the loss rather than "joined", and starts nothing.
        expect(await pairing.automaticPairingState('w1')).toMatchObject({ id: joined!.id, phase });
        expect(host.refresh.mock.calls.length).toBe(refreshes);
        // Only the person's explicit start acts: a revoked device asks as a new pairing,
        // a removed member's start re-verifies and still finds the loss.
        expect(await pairing.startAutomaticPairing('w1')).toMatchObject({
          phase: phase === 'revoked' ? 'waiting' : 'removed',
        });
        expect(host.refresh.mock.calls.length).toBe(refreshes);
      } finally {
        pairing.disposeAutomaticPairing();
      }
    }
  );

  it.each([
    ['e2ee_device_revoked', 'revoked'],
    ['e2ee_member_removed', 'removed'],
  ] as const)(
    'shows an exact %s found on a fresh start instead of asking for approval by itself',
    async (code, phase) => {
      const { pairing, host } = setup();
      try {
        // A scanned join already ended this page's automatic request; the next mount
        // starts fresh against a device whose access is gone.
        host.status.mockRejectedValue(exactLoss(code));
        const shown = await pairing.startAutomaticPairing('w1');
        expect(shown).toMatchObject({ phase, pairingString: null });
        expect(await pairing.automaticPairingState('w1')).toMatchObject({ id: shown.id, phase });
        expect(host.refresh).not.toHaveBeenCalled();
      } finally {
        pairing.disposeAutomaticPairing();
      }
    }
  );

  it('keeps syncing through outages and ordinary failures, and finishes once they clear', async () => {
    const { pairing, host, advance } = setup();
    await pairing.startAutomaticPairing('w1');
    for (const failure of [
      new Error('e2ee_network'),
      new Error('timeout'),
      Object.assign(new Error('Unauthorized'), { code: 'e2ee_device_revoked_hint' }),
    ]) {
      host.status.mockRejectedValueOnce(failure);
      expect(await pairing.automaticPairingState('w1')).toMatchObject({ phase: 'syncing' });
      host.refresh.mockRejectedValueOnce(failure);
      expect(await pairing.automaticPairingState('w1')).toMatchObject({ phase: 'syncing' });
    }
    // A slow key delivery is not an expiry.
    advance(3_600_000);
    expect(await pairing.automaticPairingState('w1')).toMatchObject({ phase: 'syncing' });
    host.refresh.mockResolvedValueOnce({ ...retained, hasCurrentKey: true } as Status);
    expect(await pairing.automaticPairingState('w1')).toMatchObject({ phase: 'joined' });
  });
});

describe('approval coverage across workspaces', () => {
  const fill = (byte: number, size = 32) => new Uint8Array(size).fill(byte);
  const setup = (options: {
    approverHas: string[];
    invitationFails?: Set<string>;
    /** Records the order of key deliveries, invitations, accesses and publishes. */
    log?: string[];
    deliverKeys?: (
      workspaceId: string
    ) => Effect.Effect<Effect.Effect<void, never> | void, unknown>;
    firstKeyDeliveryWaitMs?: number;
    /** How many approver appends fail with an unknown outcome before they succeed. */
    failAppends?: number;
    /** Wraps each per-workspace invitation and access call. */
    around?: <A>(step: string, work: Effect.Effect<A, unknown>) => Effect.Effect<A, unknown>;
  }) => {
    const around = options.around ?? (<A>(_: string, work: Effect.Effect<A, unknown>) => work);
    const requests = new Map<string, Record<string, unknown>>();
    const approvals = new Map<string, unknown[]>();
    let publishes = 0;
    const relay = {
      submit: (args: { lookupId: string; expiresAt: number; deviceName: string }) =>
        Effect.sync(() => {
          requests.set(args.lookupId, { ...args, requestId: 'request-1' });
          return {
            requestId: 'request-1',
            status: 'pending' as const,
            deviceName: args.deviceName,
            approximateLocation: null,
            requestedAt: 0,
            expiresAt: args.expiresAt,
          };
        }),
      read: (lookupId: string) =>
        Effect.sync(() => {
          const row = requests.get(lookupId);
          return row
            ? { ...row, status: 'pending', approximateLocation: null, requestedAt: 0 }
            : null;
        }) as never,
      decline: () => Effect.void,
      publish: (args: { lookupId: string }) =>
        Effect.sync(() => {
          publishes += 1;
          options.log?.push('publish');
          approvals.set(args.lookupId, [...(approvals.get(args.lookupId) ?? []), args]);
        }),
      claim: (lookupId: string) =>
        Effect.sync(() => ({
          status: 'pending' as const,
          approvals: (approvals.get(lookupId) ?? []) as never,
        })),
    };
    const genesis = { w1: fill(0x11), w2: fill(0x12) } as const;
    const failingInstalls = new Map<string, number>();
    // Each request draws new evidence for the same keys, as a real requester does.
    let identities = 0,
      signs = 0,
      failAppends = options.failAppends ?? 0;
    const appended: { record: Uint8Array; evidence: Uint8Array }[] = [];
    const installed: string[] = [];
    const requester = makeAccountPairing({
      store: memoryStore(),
      now: () => 0,
      account: 'synthetic-account',
      deviceName: 'Synthetic phone',
      relay: relay as never,
      approverWorkspaces: () => Effect.succeed([]),
      requesterWorkspaces: () =>
        Effect.succeed(
          (['w1', 'w2'] as const).map((workspaceId, index) => ({
            workspaceId,
            name: workspaceId,
            genesis: genesis[workspaceId],
            identity: () =>
              Effect.sync(() => ({
                possessionEvidence: pairingEvidence(0x30 + index, Math.floor(identities++ / 2)),
                credentialHash: fill(0x60 + index),
              })),
            accept: () =>
              Effect.suspend(() => {
                const left = failingInstalls.get(workspaceId) ?? 0;
                if (left > 0) {
                  failingInstalls.set(workspaceId, left - 1);
                  return Effect.fail(new Error('synthetic transient install failure'));
                }
                installed.push(workspaceId);
                return Effect.void;
              }),
            acceptHistory: () => Effect.void,
          }))
        ),
    });
    const invitationFails = options.invitationFails ?? new Set<string>();
    const approver = makeAccountPairing({
      store: memoryStore(),
      now: () => 0,
      account: 'synthetic-account',
      deviceName: 'Synthetic desktop',
      relay: relay as never,
      requesterWorkspaces: () => Effect.succeed([]),
      ...(options.firstKeyDeliveryWaitMs === undefined
        ? {}
        : { firstKeyDeliveryWaitMs: options.firstKeyDeliveryWaitMs }),
      approverWorkspaces: () =>
        Effect.succeed(
          options.approverHas.map((workspaceId) => ({
            workspaceId,
            name: workspaceId,
            genesis: genesis[workspaceId as 'w1' | 'w2'],
            deviceId: fill(0x70),
            sign: () =>
              Effect.sync(() => ({
                requestId: `admit-${workspaceId}-${++signs}`,
                record: syntheticRecord(9 + signs),
              })),
            append: (_requestId, record, _credentialHash, evidence) =>
              Effect.suspend(() => {
                appended.push({ record, evidence });
                return failAppends-- > 0
                  ? Effect.fail(new Error('synthetic unknown append outcome'))
                  : Effect.void;
              }),
            invitation: () =>
              around(
                `invitation:${workspaceId}`,
                invitationFails.has(workspaceId)
                  ? Effect.fail(new Error('synthetic invitation outage'))
                  : Effect.succeed(new Uint8Array([7]))
              ),
            access: () =>
              around(
                `access:${workspaceId}`,
                Effect.succeed({ workspaceId, credential: '99'.repeat(32) })
              ),
            ...(options.deliverKeys
              ? { deliverKeys: () => options.deliverKeys!(workspaceId) }
              : {}),
          }))
        ),
    });
    return {
      requester,
      approver,
      installed,
      failingInstalls,
      invitationFails,
      appended,
      signs: () => signs,
      publishes: () => publishes,
      published: () =>
        [...approvals.values()].flat() as { invitations: { genesisHash: string }[] }[],
    };
  };
  const coverageOf = (
    state: { workspaces: { workspaceId: string; state: string; approval?: string }[] } | null
  ) =>
    Object.fromEntries(
      (state?.workspaces ?? []).map((item) => [item.workspaceId, `${item.state}/${item.approval}`])
    );

  it('signs a new admission for a new request of the same keys instead of resubmitting an earlier record with new evidence', async () => {
    const harness = setup({ approverHas: ['w1'], failAppends: 1 });
    const approve = async () => {
      const state = await Effect.runPromise(harness.requester.requestAccountPairing({}));
      await Effect.runPromise(
        harness.approver.approveAccountPairing({
          pairingString: state.pairingString!,
          requestId: 'request-1',
          workspaceIds: ['w1'],
        })
      );
      return state;
    };
    const first = await approve();
    await Effect.runPromise(
      harness.requester.cancelAccountPairing({ expectedLookupId: first.lookupId! })
    );
    await approve();
    // Evidence is randomized per request: the second request's evidence never travels
    // with the first record, whose possessionDigest binds the first evidence.
    expect(harness.signs()).toBe(2);
    expect(harness.appended.map(({ evidence }) => evidence)).toEqual([
      pairingEvidence(0x30, 0),
      pairingEvidence(0x30, 1),
    ]);
    expect(harness.appended[0]!.record).not.toEqual(harness.appended[1]!.record);
  });

  it('keeps an approved workspace installing through transient failures, and names one left out', async () => {
    const harness = setup({ approverHas: ['w1'] });
    harness.failingInstalls.set('w1', 7);
    const state = await Effect.runPromise(harness.requester.requestAccountPairing({}));
    expect(coverageOf(state)).toEqual({ w1: 'pending/waiting', w2: 'pending/waiting' });
    const preview = await Effect.runPromise(
      harness.approver.inspectAccountPairing(state.pairingString!)
    );
    expect(preview?.unavailable.map((item) => item.workspaceId)).toEqual(['w2']);
    await Effect.runPromise(
      harness.approver.approveAccountPairing({
        pairingString: state.pairingString!,
        requestId: 'request-1',
        workspaceIds: ['w1'],
      })
    );
    // Seven failed installs: still approved, never read as left out.
    for (let poll = 0; poll < 7; poll++)
      expect(
        coverageOf(await Effect.runPromise(harness.requester.accountPairingRequest()))
      ).toEqual({ w1: 'pending/approved', w2: 'pending/omitted' });
    expect(coverageOf(await Effect.runPromise(harness.requester.accountPairingRequest()))).toEqual({
      w1: 'joined/approved',
      w2: 'pending/omitted',
    });
    expect(harness.installed).toEqual(['w1']);
  });

  it('publishes nothing while one admitted workspace still lacks its invitation', async () => {
    const harness = setup({ approverHas: ['w1', 'w2'], invitationFails: new Set(['w2']) });
    const state = await Effect.runPromise(harness.requester.requestAccountPairing({}));
    const approve = () =>
      Effect.runPromise(
        harness.approver.approveAccountPairing({
          pairingString: state.pairingString!,
          requestId: 'request-1',
          workspaceIds: ['w1', 'w2'],
        })
      );
    expect((await approve()).workspaces.map((item) => item.outcome)).toEqual([
      'awaiting-delivery',
      'awaiting-delivery',
    ]);
    expect(harness.publishes()).toBe(0);
    expect(coverageOf(await Effect.runPromise(harness.requester.accountPairingRequest()))).toEqual({
      w1: 'pending/waiting',
      w2: 'pending/waiting',
    });
    harness.invitationFails.clear();
    expect((await approve()).workspaces.map((item) => item.outcome)).toEqual([
      'admitted',
      'admitted',
    ]);
    expect(coverageOf(await Effect.runPromise(harness.requester.accountPairingRequest()))).toEqual({
      w1: 'joined/approved',
      w2: 'joined/approved',
    });
  });

  const approveAll = (harness: ReturnType<typeof setup>, pairingString: string) =>
    Effect.runPromise(
      harness.approver.approveAccountPairing({
        pairingString,
        requestId: 'request-1',
        workspaceIds: ['w1', 'w2'],
      })
    );

  it('publishes the approval only after the first key delivery attempt lands, so the new device finds its key on first activation', async () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      const harness = setup({
        approverHas: ['w1', 'w2'],
        log,
        deliverKeys: (workspaceId) =>
          Effect.gen(function* () {
            const firstPass = yield* Deferred.make<void>();
            Effect.runFork(
              Effect.sleep(100).pipe(
                Effect.andThen(Effect.sync(() => log.push(`delivered:${workspaceId}`))),
                Effect.andThen(Deferred.succeed(firstPass, undefined))
              )
            );
            return Deferred.await(firstPass);
          }),
      });
      const state = await Effect.runPromise(harness.requester.requestAccountPairing({}));
      const approved = approveAll(harness, state.pairingString!);
      await vi.advanceTimersByTimeAsync(100);
      expect((await approved).workspaces.map((item) => item.outcome)).toEqual([
        'admitted',
        'admitted',
      ]);
      expect(log).toEqual(['delivered:w1', 'delivered:w2', 'publish']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('publishes after the bounded wait when a first key delivery attempt hangs, and leaves that delivery running', async () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      let interrupted = false;
      const background = Effect.runSync(Deferred.make<void>());
      const harness = setup({
        approverHas: ['w1'],
        log,
        firstKeyDeliveryWaitMs: 50,
        deliverKeys: () =>
          Effect.sync(() => {
            Effect.runFork(
              Deferred.await(background).pipe(
                Effect.andThen(Effect.sync(() => log.push('delivered:w1'))),
                Effect.onInterrupt(() => Effect.sync(() => (interrupted = true)))
              )
            );
            return Deferred.await(background);
          }),
      });
      const state = await Effect.runPromise(harness.requester.requestAccountPairing({}));
      const approved = Effect.runPromise(
        harness.approver.approveAccountPairing({
          pairingString: state.pairingString!,
          requestId: 'request-1',
          workspaceIds: ['w1'],
        })
      );
      await vi.advanceTimersByTimeAsync(49);
      expect(log).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect((await approved).workspaces.map((item) => item.outcome)).toEqual(['admitted']);
      expect(log).toEqual(['publish']);
      Effect.runSync(Deferred.succeed(background, undefined));
      await vi.advanceTimersByTimeAsync(0);
      expect(log).toEqual(['publish', 'delivered:w1']);
      expect(interrupted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks every admitted workspace for its invitation and access at once, and still publishes them in genesis order', async () => {
    const inFlight = new Map<string, number>();
    const peak = new Map<string, number>();
    const harness = setup({
      approverHas: ['w2', 'w1'],
      around: (step, work) => {
        const kind = step.split(':')[0]!;
        return Effect.gen(function* () {
          inFlight.set(kind, (inFlight.get(kind) ?? 0) + 1);
          peak.set(kind, Math.max(peak.get(kind) ?? 0, inFlight.get(kind)!));
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          inFlight.set(kind, inFlight.get(kind)! - 1);
          return yield* work;
        });
      },
    });
    const state = await Effect.runPromise(harness.requester.requestAccountPairing({}));
    await approveAll(harness, state.pairingString!);
    expect(Object.fromEntries(peak)).toEqual({ invitation: 2, access: 2 });
    expect(harness.published()[0]!.invitations.map((item) => item.genesisHash)).toEqual([
      '11'.repeat(32),
      '12'.repeat(32),
    ]);
  });

  it("names the shown code's relay lookup key, so the approver can watch for the request the new device submits under it", async () => {
    const harness = setup({ approverHas: ['w1'] });
    const code = await Effect.runPromise(harness.approver.accountPairingCode());
    expect(code.lookupId).toMatch(/^[0-9a-f]{32}$/);
    const state = await Effect.runPromise(
      harness.requester.requestAccountPairing({ pairingString: code.pairingString })
    );
    expect(state.lookupId).toBe(code.lookupId);
  });
  /** Automatic pairing over this harness: an in-memory relay, a new phone and a computer
   * that can approve both workspaces. */
  const automatic = (
    harness: ReturnType<typeof setup>,
    options: {
      loseFirstApprovalReply?: boolean;
      /** A host whose request names only this workspace, whatever the runtime asks. */
      onlyRequest?: string;
      siblingRetry?: Parameters<typeof makeAutomaticPairingRuntime>[0]['siblingRetry'];
    } = {}
  ) => {
    const rows = new Map<string, E2eeAutomaticPairingRecord>();
    const discovery: AutomaticPairingRelay = {
      pending: () =>
        Effect.sync(() => structuredClone([...rows.values()].filter((r) => r.state === 'pending'))),
      read: (id) => Effect.sync(() => structuredClone(rows.get(id) ?? null)),
      exchange: (command) =>
        Effect.sync(() => {
          let row = rows.get(command.id);
          if (!row) {
            if (!command.context) throw new Error('missing discovery original');
            row = {
              context: structuredClone(command.context),
              state: 'pending',
            };
            rows.set(command.id, row);
          }
          if (command.terminal) row.state = command.terminal;
          return structuredClone(row);
        }),
    };
    const signed: string[][] = [];
    let loseReply = options.loseFirstApprovalReply === true;
    const genesisOf = { w1: '11'.repeat(32), w2: '12'.repeat(32) } as const;
    const common = {
      relay: discovery,
      account: () => 'synthetic-account',
      workspaces: () =>
        (['w1', 'w2'] as const).map((workspaceId) => ({
          workspaceId,
          name: workspaceId,
          genesisHash: genesisOf[workspaceId],
        })),
      deviceName: 'Synthetic phone',
      canPresent: () => true,
      accessLoss: exactAccessLoss,
      crypto,
      now: () => 0,
      run: Effect.runPromise,
    };
    const phone = makeAutomaticPairingRuntime({
      ...common,
      ...(options.siblingRetry ? { siblingRetry: options.siblingRetry } : {}),
      runtime: {
        requestAccountPairing: (
          input: Parameters<typeof harness.requester.requestAccountPairing>[0]
        ) => {
          return Effect.runPromise(
            harness.requester.requestAccountPairing(
              options.onlyRequest ? { ...input, workspaceId: options.onlyRequest } : input
            )
          );
        },
        accountPairingRequest: () => Effect.runPromise(harness.requester.accountPairingRequest()),
        cancelAccountPairing: (
          input?: Parameters<typeof harness.requester.cancelAccountPairing>[0]
        ) => Effect.runPromise(harness.requester.cancelAccountPairing(input)),
        status: async (workspaceId: string) => ({
          deviceKind: 'personal',
          hasDeviceCredential: harness.installed.includes(workspaceId),
          hasCurrentKey: harness.installed.includes(workspaceId),
        }),
      } as unknown as E2eeWorkspaceRuntime,
    });
    const desktop = makeAutomaticPairingRuntime({
      ...common,
      deviceName: 'Synthetic desktop',
      runtime: {
        inspectAccountPairing: (value: string) =>
          Effect.runPromise(harness.approver.inspectAccountPairing(value)),
        approveAccountPairing: async (
          input: Parameters<typeof harness.approver.approveAccountPairing>[0]
        ) => {
          signed.push([...input.workspaceIds]);
          const result = await Effect.runPromise(harness.approver.approveAccountPairing(input));
          if (loseReply) {
            loseReply = false;
            throw new Error('synthetic lost approval reply');
          }
          return result;
        },
        declineAccountPairing: (
          input: Parameters<typeof harness.approver.declineAccountPairing>[0]
        ) => Effect.runPromise(harness.approver.declineAccountPairing(input)),
        readIdentity: async ({ workspaceId }: { workspaceId: 'w1' | 'w2' }) => ({
          workspaceId,
          genesisHash: genesisOf[workspaceId],
        }),
      } as unknown as E2eeWorkspaceRuntime,
    });
    /** The phone requests; the computer finds the announcement and enters the shown code. */
    const review = async (workspaceId = 'w1') => {
      const shown = (await phone.startAutomaticPairing(workspaceId)).pairingString!;
      const announced = (await desktop.pendingAutomaticPairing()).find(
        (item) => item.workspaceId === workspaceId
      );
      if (!announced) throw new Error('the request never reached the computer');
      expect(announced.workspaces).toBeUndefined();
      return { review: await desktop.verifyAutomaticPairingCode!(announced.id, shown), shown };
    };
    return { phone, desktop, signed, review };
  };

  it('offers only the workspace the new device opened when it asks for that one', async () => {
    const pair = automatic(setup({ approverHas: ['w1', 'w2'] }), { onlyRequest: 'w1' });
    try {
      const { review, shown } = await pair.review();
      expect(review.workspaces).toEqual([{ workspaceId: 'w1', name: 'w1' }]);
      await pair.desktop.approveAutomaticPairing!(review.id, ['w1', 'w2']);
      expect(pair.signed).toEqual([['w1']]);
    } finally {
      pair.phone.disposeAutomaticPairing();
      pair.desktop.disposeAutomaticPairing();
    }
  });

  it('approves every requested workspace by default once the typed code matches', async () => {
    const harness = setup({ approverHas: ['w1', 'w2'] });
    const pair = automatic(harness);
    try {
      const { review, shown } = await pair.review();
      expect(review.workspaces).toEqual([
        { workspaceId: 'w1', name: 'w1' },
        { workspaceId: 'w2', name: 'w2' },
      ]);
      await pair.desktop.approveAutomaticPairing!(review.id);
      expect(pair.signed).toEqual([['w1', 'w2']]);
      expect((await pair.phone.automaticPairingState('w1'))?.phase).toBe('joined');
      expect([...harness.installed].sort()).toEqual(['w1', 'w2']);
    } finally {
      pair.phone.disposeAutomaticPairing();
      pair.desktop.disposeAutomaticPairing();
    }
  });

  it('keeps the request own workspace in a narrowed choice and signs the same set on a retry', async () => {
    const harness = setup({ approverHas: ['w1', 'w2'] });
    const pair = automatic(harness, { loseFirstApprovalReply: true });
    try {
      const { review, shown } = await pair.review();
      await expect(pair.desktop.approveAutomaticPairing!(review.id, ['w9'])).rejects.toThrow(
        'synthetic lost approval reply'
      );
      await pair.desktop.approveAutomaticPairing!(review.id, ['w1', 'w2']);
      expect(pair.signed).toEqual([['w1'], ['w1']]);
      expect((await pair.phone.automaticPairingState('w1'))?.phase).toBe('joined');
      expect(harness.installed).toEqual(['w1']);
      expect(
        coverageOf(await Effect.runPromise(harness.requester.accountPairingRequest()))
      ).toEqual({ w1: 'joined/approved', w2: 'pending/omitted' });
      expect((await pair.phone.automaticPairingState('w1'))?.phase).toBe('joined');
    } finally {
      pair.phone.disposeAutomaticPairing();
      pair.desktop.disposeAutomaticPairing();
    }
  });

  it('ends a request that does not name the opened workspace instead of waiting on it', async () => {
    const harness = setup({ approverHas: ['w1', 'w2'] });
    const pair = automatic(harness, { onlyRequest: 'w2' });
    try {
      await expect(pair.phone.startAutomaticPairing('w1')).rejects.toThrow(
        'e2ee_pairing-unavailable'
      );
      expect(await Effect.runPromise(harness.requester.accountPairingRequest())).toMatchObject({
        status: 'expired',
      });
      expect(pair.signed).toEqual([]);
    } finally {
      pair.phone.disposeAutomaticPairing();
      pair.desktop.disposeAutomaticPairing();
    }
  });

  it('approves only after the shown code, and a code from no request ends nothing', async () => {
    const harness = setup({ approverHas: ['w1', 'w2'] });
    const pair = automatic(harness);
    try {
      const shown = (await pair.phone.startAutomaticPairing('w1')).pairingString!;
      const [announced] = await pair.desktop.pendingAutomaticPairing();
      await expect(pair.desktop.approveAutomaticPairing!(announced!.id)).rejects.toThrow(
        'e2ee_pairing-tampered'
      );
      for (let attempt = 0; attempt < 4; attempt++)
        await expect(
          pair.desktop.verifyAutomaticPairingCode!(announced!.id, unknownPairingCode())
        ).rejects.toMatchObject({ code: 'pairing-code-mismatch' });
      expect(pair.signed).toEqual([]);
      const verified = await pair.desktop.verifyAutomaticPairingCode!(announced!.id, shown);
      await pair.desktop.approveAutomaticPairing!(verified.id, ['w1']);
      expect(pair.signed).toEqual([['w1']]);
      expect((await pair.phone.automaticPairingState('w1'))?.phase).toBe('joined');
      expect(harness.installed).toEqual(['w1']);
    } finally {
      pair.phone.disposeAutomaticPairing();
      pair.desktop.disposeAutomaticPairing();
    }
  });

  it('settles partial approvals once approved workspaces join so an omitted workspace pairs immediately without pairing-elsewhere', async () => {
    const harness = setup({ approverHas: ['w1', 'w2'] });
    const pair = automatic(harness);
    try {
      const first = await pair.review('w1');
      await pair.desktop.approveAutomaticPairing!(first.review.id, ['w1']);
      expect((await pair.phone.automaticPairingState('w1'))?.phase).toBe('joined');
      const settled = await Effect.runPromise(harness.requester.accountPairingRequest());
      expect(settled?.status).not.toBe('waiting');
      expect(coverageOf(settled)).toEqual({ w1: 'joined/approved', w2: 'pending/omitted' });

      const second = await pair.review('w2');
      await pair.desktop.approveAutomaticPairing!(second.review.id, ['w2']);
      expect((await pair.phone.automaticPairingState('w2'))?.phase).toBe('joined');
      expect([...harness.installed].sort()).toEqual(['w1', 'w2']);
    } finally {
      pair.phone.disposeAutomaticPairing();
      pair.desktop.disposeAutomaticPairing();
    }
  });

  it('keeps retrying a transiently failing approved sibling in the background after the primary workspace joins', async () => {
    const harness = setup({ approverHas: ['w1', 'w2'] });
    harness.failingInstalls.set('w2', 1);
    let sleepCalls = 0;
    const waitStarted = Deferred.makeUnsafe<void>();
    const releaseSleep = Deferred.makeUnsafe<void>();
    const pair = automatic(harness, {
      siblingRetry: {
        intervalMs: 1,
        maxAttempts: 5,
        sleep: () =>
          Effect.gen(function* () {
            sleepCalls++;
            yield* Deferred.succeed(waitStarted, undefined);
            yield* Deferred.await(releaseSleep);
          }),
      },
    });
    try {
      const { review, shown } = await pair.review('w1');
      await pair.desktop.approveAutomaticPairing!(review.id, ['w1', 'w2']);
      expect((await pair.phone.automaticPairingState('w1'))?.phase).toBe('joined');
      expect(harness.installed).toEqual(['w1']);

      await Effect.runPromise(Deferred.await(waitStarted));
      expect(sleepCalls).toBe(1);
      await Effect.runPromise(Deferred.succeed(releaseSleep, undefined));

      for (let i = 0; i < 20 && harness.installed.length < 2; i++) {
        await Promise.resolve();
      }
      expect([...harness.installed].sort()).toEqual(['w1', 'w2']);
      expect((await Effect.runPromise(harness.requester.accountPairingRequest()))?.status).toBe(
        'joined'
      );
      expect(sleepCalls).toBe(1);
    } finally {
      pair.phone.disposeAutomaticPairing();
      pair.desktop.disposeAutomaticPairing();
    }
  });
});
