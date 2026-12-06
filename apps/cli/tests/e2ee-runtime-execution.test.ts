import { transportKeyHex } from '@lody/e2ee-core/protocol';
import { recordScheduleAuthorization } from '@lody/shared/schedule-authorization';
import { readScheduleAuthorization } from '@lody/shared/schedule-authorization';
import { ScheduleRepository } from '@lody/shared/schedule-repository';
import { reuseRuntimeKeyPairs } from './e2ee-runtime-key-pairs';
import { authorizeCliE2eeSessionTarget } from '../src/lib/e2ee/execution-authorization';
import { createDaemonLossRegistry } from '../src/lib/e2ee/client-loss-observer';
import { authorizeEncryptedSchedule } from '../src/lib/e2ee/schedule-execution-authorization';
import {
  decodeE2eeIntentRecord,
  encodeE2eeIntentRecord,
  manualScheduleRunKey,
  scheduleDeclarationSubject,
  scheduleDefinitionFingerprint,
  type ScheduleAuthorizationRequest,
} from '@lody/shared';
import {
  getScheduleRegistryFlockDocId,
  getScheduleRoomId,
  type ScheduleDocument,
  type WorkspaceId,
} from '@lody/shared';
import { ScheduleEngine, type ScheduleEnginePorts } from '../src/lib/schedules/schedule-engine';
import { ScheduleStore } from '../src/lib/schedules/schedule-store';
import { LoroRepo } from 'loro-repo';
import { LoroDocumentManager, SessionDocument } from '../src/lib/loro/doc';
import { prepareSessionInput, resolveTurnDispatchConfig } from '../src/commands/session';
import {
  commitPreparedSessionDispatch,
  materializePreparedSessionInput,
} from '../src/lib/prepared-session-input';
import {
  buildScheduleRunTarget,
  buildScheduleSessionCreateOptions,
  withScheduledMessageInput,
} from '../src/lib/schedules/schedule-run-preparation';
import {
  getSessionRoomId,
  type AgentConfigMeta,
  type MachineMeta,
  type SessionId,
} from '@lody/shared';
import type { AuthContext } from '../src/lib/command-runtime';
import type { WorkspaceSummary } from '../src/lib/workspace';
import { E2eeRpcOriginals, makeE2eeRpcNative } from '@lody/loro-streams-rpc/e2ee-native';
import { makeStreamsUpdateBinding } from '@lody/e2ee-core/adapters/loro-streams';
import { makeVerifiedExecutionIntent } from '../src/lib/e2ee/execution-intent-verification';
import { lazyExecutionJournal, makeEncryptedAgentExecution } from '../src/lib/e2ee/agent-execution';
import { CloudE2eeLedgerOutage } from '../src/lib/cloud-e2ee-errors';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Clock, Effect, Fiber, Result } from 'effect';
import { LoroDoc, LoroMap } from 'loro-crdt';
import { describe, expect, it, vi } from 'vitest';
import { it as effectIt } from '@effect/vitest';
import { TestClock } from 'effect/testing';
import {
  Bytes,
  encodeCbor,
  extendLedger,
  hashRecordBytes,
  signExecutionIntent,
  signForkClaimResolution,
} from '@lody/e2ee-core/protocol';
import {
  prepareDeviceAdmission,
  prepareJoinRequest,
  prepareLedgerCommand,
  signLedgerRecord,
} from './e2ee-ledger-v2';
import { makeNodeE2eeCustody } from '@lody/e2ee-core/adapters/node-custody';
import { makeCliE2eeCustody } from '../src/lib/e2ee/custody';
import { makeCliE2eeRuntime } from '../src/lib/e2ee/runtime';
import { makeCliE2eeExecutionAuthorization } from '../src/lib/e2ee/execution-authorization';
import {
  execute,
  executionFixture,
  hex,
  memberAccount,
  noKeyring,
  ownerAccount,
  page,
  queuedInputHarness,
  queuedSessionId,
  queuedTimestamp,
  run,
  setup,
  testDeclarationSigner,
  testIntentSigner,
  testMachineInputSigner,
  wrapper,
} from './e2ee-runtime-helpers';
import {
  createDeferred,
  createSilentLogger,
  inboxExecutionFixture,
} from './session-execution-service-helpers';
import { MachineRuntime } from '../src/lib/machine-runtime';
import { MessageHandler } from '../src/lib/message-handler';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});
reuseRuntimeKeyPairs();

describe('encrypted queued input evidence', () => {
  it('keeps the machine account for an owner device input', () =>
    run(false, (h) =>
      Effect.gen(function* () {
        yield* h.send('owner-label-turn', h.ownerRpc);
        const turn = yield* h.promote();
        expect(
          yield* h.execution.resolveRequester({
            workspaceId: 'workspace',
            sessionId: queuedSessionId,
            userTurnId: turn.id,
            inputConfig: turn.inputConfig,
          })
        ).toEqual({ userId: ownerAccount });
        expect(yield* h.claim(turn)).toMatchObject({ state: 'claimed', principal: 'owner' });
      })
    ));

  it.each([
    ['shared', true, { allowed: true }],
    ['unshared', false, { allowed: false, reason: 'not_visible' }],
  ] as const)('decides a %s member machine access locally', (_name, shared, expected) =>
    run(shared, (h) =>
      Effect.gen(function* () {
        expect(yield* h.execution.verifyRequesterAccess(h.memberRequester)).toEqual(expected);
      })
    )
  );

  it('reaches another machine only as this machine owner', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        expect(yield* h.execution.verifyMachineTarget(h.memberRequester, 'other-machine')).toEqual({
          allowed: false,
          reason: 'not_visible',
        });
        expect(yield* h.execution.verifyMachineTarget(ownerAccount, 'other-machine')).toEqual({
          allowed: true,
        });
      })
    ));

  it('routes encrypted machine access away from the workspace service', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        const { MessageHandler } = yield* Effect.promise(
          () => import('../src/lib/message-handler')
        );
        const handler = Object.create(MessageHandler.prototype) as InstanceType<
          typeof MessageHandler
        >;
        let asked = 0;
        Object.assign(handler, {
          encryptedExecution: h.execution,
          machineId: 'machine',
          userId: ownerAccount,
          cloudPort: {
            access: {
              verifyMachineAccess: async () => {
                asked += 1;
                return { allowed: true };
              },
            },
          },
        });
        const check = handler as unknown as {
          checkEncryptedMachineAccess: (target: {
            machineId: string;
            requesterUserId: string;
          }) => Promise<unknown>;
          verifyRequesterMachineAccess: (input: { requesterUserId: string }) => Promise<unknown>;
        };
        const allowed = { allowed: true };
        expect(
          yield* Effect.promise(() =>
            check.checkEncryptedMachineAccess({
              machineId: 'machine',
              requesterUserId: h.memberRequester,
            })
          )
        ).toEqual(allowed);
        expect(
          yield* Effect.promise(() =>
            check.verifyRequesterMachineAccess({ requesterUserId: h.memberRequester })
          )
        ).toEqual(allowed);
        expect(asked).toBe(0);
      })
    ));

  it.each([
    ['ios-simulator', 'iosSimulatorService'],
    ['android-emulator', 'androidEmulatorService'],
  ] as const)('applies the member device gate to %s agent control', (kind, service) =>
    run(true, (h) =>
      Effect.gen(function* () {
        const { MessageHandler } = yield* Effect.promise(
          () => import('../src/lib/message-handler')
        );
        const handler = Object.create(MessageHandler.prototype) as InstanceType<
          typeof MessageHandler
        >;
        let controlled = 0;
        Object.assign(handler, {
          encryptedExecution: {
            ...h.execution,
            authorizeAgentControl: () => Effect.succeed(false),
          },
          executionService: {
            getActiveInvocationContext: () => ({ requesterUserId: h.memberRequester }),
            getEncryptedControlPrincipal: () => ({
              kind: 'member',
              requesterDevice: 'device',
              localProjectIds: [],
            }),
          },
          [service]: {
            controlFromAgent: async () => {
              controlled += 1;
              return { success: true };
            },
          },
        });
        const response = yield* Effect.promise(() =>
          (
            handler as unknown as {
              dispatchLocalMachineRpc: (request: unknown) => Promise<{ error?: string }>;
            }
          ).dispatchLocalMachineRpc({
            method: `${kind}/agent-control`,
            params: { sessionId: 'session', command: {} },
          })
        );
        expect(response).toMatchObject({ success: false, error: 'denied' });
        expect(controlled).toBe(0);
      })
    )
  );

  it('keeps a derived start pending when current root authority is temporarily unavailable', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        yield* h.writeMemberRow('root', memberAccount);
        const child = yield* h.writeDerivedRow('child', 'root');
        h.io.wall += 15 * 60_000;
        h.io.monotonic += 15 * 60_000;
        h.io.offline = true;
        expect(
          yield* h.execution.resolveRequester({
            workspaceId: 'workspace',
            sessionId: queuedSessionId,
            userTurnId: child.id,
            inputConfig: child.inputConfig,
          })
        ).toEqual({ state: 'pending' });
        expect(yield* h.rawClaim({ ...child, userId: h.memberRequester })).toEqual({
          state: 'pending-evidence',
        });
        h.io.offline = false;
        expect((yield* h.claim(child)).state).toBe('claimed');
      })
    ));

  it('starts all twenty-two same-machine Owner descendants of one personal-device root', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        yield* h.send('owner-root', h.ownerRpc);
        expect((yield* h.claim(yield* h.promote())).state).toBe('claimed');
        for (let i = 1; i <= 22; i++) {
          const child = yield* h.writeDerivedRow(`owner-child-${i}`, 'owner-root');
          expect(yield* h.claim(child)).toMatchObject({ state: 'claimed', principal: 'owner' });
        }
      })
    ));

  it('verifies and starts Owner cross-machine delegation without local-only provenance', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        yield* h.send('owner-root', h.ownerRpc);
        expect((yield* h.claim(yield* h.promote())).state).toBe('claimed');
        const target = yield* h.makeRemoteExecution();
        const { MessageHandler } = yield* Effect.promise(
          () => import('../src/lib/message-handler')
        );
        const handler = Object.assign(Object.create(MessageHandler.prototype), {
          encryptedExecution: h.execution,
          machineId: 'machine',
          executionService: {
            getActiveInvocationContext: () => ({ sourceTurnId: 'owner-root' }),
            getEncryptedControlPrincipal: () => ({ kind: 'owner' }),
          },
        }) as {
          classifyEncryptedDerivation: (
            ref: { sessionId: string; userTurnId: string },
            target: { machineId: string; userTurnId: string }
          ) => Promise<unknown>;
        };
        expect(
          yield* Effect.promise(() =>
            handler.classifyEncryptedDerivation(
              { sessionId: queuedSessionId, userTurnId: 'owner-root' },
              { machineId: 'machine', userTurnId: 'same-machine-child' }
            )
          )
        ).toEqual({
          principal: 'owner',
          origin: { sessionId: queuedSessionId, userTurnId: 'owner-root' },
        });
        const classification = yield* Effect.promise(() =>
          handler.classifyEncryptedDerivation(
            { sessionId: queuedSessionId, userTurnId: 'owner-root' },
            { machineId: 'machine-B', userTurnId: 'remote-child' }
          )
        );
        expect(classification).toBe('owner');
        const inputConfig = h.clientConfig('remote-child');
        const e2eeIntent = yield* h.signIntent(
          h.device,
          'remote-child',
          inputConfig,
          {},
          'machine-B'
        );
        yield* Effect.promise(() =>
          h.session.sessionData.commands.appendTurn({
            id: 'remote-child',
            role: 'user',
            userId: ownerAccount,
            status: 'pending',
            timestamp: queuedTimestamp,
            inputConfig,
            e2eeIntent,
            items: [{ type: 'text', text: 'remote child' }],
            fileDiff: [],
          } as never)
        );
        h.doc.commit();
        expect(
          yield* target.claim({
            workspaceId: 'workspace',
            sessionId: queuedSessionId,
            userTurnId: 'remote-child',
            requesterUserId: ownerAccount,
            inputConfig,
          })
        ).toMatchObject({ state: 'claimed', principal: 'owner' });
        let active = true;
        const nextHandler = Object.assign(Object.create(MessageHandler.prototype), {
          encryptedExecution: target,
          machineId: 'machine-B',
          executionService: {
            getActiveInvocationContext: () =>
              active ? { sourceTurnId: 'remote-child' } : undefined,
            getEncryptedControlPrincipal: () => (active ? { kind: 'owner' } : undefined),
          },
        }) as typeof handler;
        // Both a live second hop and Operation recovery use B's own machine-signed path.
        for (const running of [true, false]) {
          active = running;
          for (const machineId of ['machine-B', 'machine-C']) {
            expect(
              yield* Effect.promise(() =>
                nextHandler.classifyEncryptedDerivation(
                  { sessionId: queuedSessionId, userTurnId: 'remote-child' },
                  { machineId, userTurnId: `next-${running}-${machineId}` }
                )
              )
            ).toBe('owner');
          }
        }
        yield* h.append({ _tag: 'RevokeDevice', target: h.device.publicKey });
        for (const machineId of ['machine-B', 'machine-C']) {
          yield* Effect.promise(() =>
            expect(
              nextHandler.classifyEncryptedDerivation(
                { sessionId: queuedSessionId, userTurnId: 'remote-child' },
                { machineId, userTurnId: `revoked-${machineId}` }
              )
            ).rejects.toThrow('e2ee_derivation_denied')
          );
        }
        yield* h.append({ _tag: 'RevokeDevice', target: h.fixture.owner.publicKey });
        yield* Effect.promise(() =>
          expect(
            handler.classifyEncryptedDerivation(
              { sessionId: queuedSessionId, userTurnId: 'owner-root' },
              { machineId: 'machine-B', userTurnId: 'after-revocation' }
            )
          ).rejects.toThrow('e2ee_derivation_denied')
        );
      })
    ));

  it('retains the shared root quota after fifteen starts and a journal/execution restart', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        yield* h.writeMemberRow('quota-root', memberAccount);
        for (let i = 1; i <= 21; i++) {
          if (i === 16) h.restartExecution();
          const turn = yield* h.writeDerivedRow(
            `quota-child-${i}`,
            i === 1 ? 'quota-root' : `quota-child-${i - 1}`
          );
          expect((yield* h.claim(turn)).state).toBe(i <= 20 ? 'claimed' : 'denied');
        }
      })
    ));

  it.each(['member', 'owner'] as const)(
    'flattens %s multi-hop delegation to its signed root',
    (principal) =>
      run(true, (h) =>
        Effect.gen(function* () {
          yield* h.send('root', principal === 'owner' ? h.ownerRpc : h.memberRpc);
          const rootTurn = yield* h.promote();
          expect((yield* h.claim(rootTurn)).state).toBe('claimed');
          const child = yield* h.writeDerivedRow('child', 'root');
          expect(yield* h.claim(child)).toMatchObject({
            state: 'claimed',
            principal: principal === 'owner' ? 'owner' : 'derived',
          });
          const grandchild = yield* h.writeDerivedRow('grandchild', 'child');
          expect(h.historyRow('grandchild').toJSON().derivedFrom).toEqual({
            sessionId: queuedSessionId,
            userTurnId: 'root',
          });
          expect((yield* h.claim(grandchild)).state).toBe('claimed');
        })
      )
  );

  it.each(['removed', 'revoked', 'unshared', 'owner-revoked'] as const)(
    'refuses pending descendants and new derivations when the root is %s',
    (mode) =>
      run(true, (h) =>
        Effect.gen(function* () {
          if (mode === 'owner-revoked') {
            yield* h.send('root', h.ownerRpc);
            yield* h.promote();
          } else yield* h.writeMemberRow('root', memberAccount);
          const child = yield* h.writeDerivedRow('child', 'root');
          expect((yield* h.claim(child)).state).toBe('claimed');
          const grandchild = yield* h.writeDerivedRow('grandchild', 'child');
          if (mode === 'removed') {
            yield* h.append({ _tag: 'DeclareCapabilities', capabilities: [1] });
            yield* h.append({ _tag: 'RemoveMember', membershipId: h.membershipId });
          } else if (mode === 'revoked') {
            yield* h.append({ _tag: 'RevokeDevice', target: h.member.publicKey }, h.member);
          } else if (mode === 'owner-revoked') {
            yield* h.append({ _tag: 'RevokeDevice', target: h.fixture.owner.publicKey });
          } else h.sharing.allowed = false;
          expect(
            yield* h.execution.classifyOrigin({ sessionId: queuedSessionId, userTurnId: 'child' })
          ).toBe('denied');
          expect(
            yield* h.execution.resolveRequester({
              workspaceId: 'workspace',
              sessionId: queuedSessionId,
              userTurnId: grandchild.id,
              inputConfig: grandchild.inputConfig,
            })
          ).toEqual({ state: 'denied' });
          expect((yield* h.claim(grandchild)).state).toBe('denied');
          expect(yield* Effect.result(h.writeDerivedRow('later', 'child'))).toMatchObject({
            _tag: 'Failure',
          });
        })
      )
  );

  it('classifies a derivation origin by the queued input signer', () =>
    run(true, (h) =>
      Effect.gen(function* () {
        yield* h.send('origin-member', h.memberRpc);
        yield* h.promote();
        expect(
          yield* h.execution.classifyOrigin({
            sessionId: queuedSessionId,
            userTurnId: 'origin-member',
          })
        ).toBe('member');
        yield* h.send('origin-bare');
        yield* h.promote();
        expect(
          yield* h.execution.classifyOrigin({
            sessionId: queuedSessionId,
            userTurnId: 'origin-bare',
          })
        ).toBe('denied');
      })
    ));
});

describe('machine execution authorization freshness', () => {
  it('waits for a ledger read that is unavailable instead of refusing the turn', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'execution-unavailable-'));
    try {
      await execute(
        Effect.gen(function* () {
          let authorization: { _tag: 'Authorized' } | { _tag: 'Denied'; reason: 'unavailable' } = {
            _tag: 'Denied',
            reason: 'unavailable',
          };
          let journalNow = 0;
          const gate = makeEncryptedAgentExecution({
            machineUserId: 'synthetic-machine-account',
            genesis: '11'.repeat(32),
            workspaceId: 'workspace',
            targetMachineId: 'machine',
            journal: lazyExecutionJournal(join(directory, 'execution.sqlite'), () => journalNow),
            resolveVerifiedOriginal: () =>
              Effect.succeed({
                requesterDevice: 'aa'.repeat(32),
                requesterCryptoUserId: 'bb'.repeat(32),
              }),
            authorizeExecution: () => Effect.sync(() => authorization),
          });
          const intent = (userTurnId: string) => ({
            workspaceId: 'workspace',
            sessionId: 'session',
            userTurnId,
            requesterUserId: 'synthetic-member',
            inputConfig: { prompt: userTurnId },
          });
          // A slow or failed read decides nothing: the turn waits, however long it takes.
          expect((yield* gate.claim(intent('slow-backend'))).state).toBe('pending-evidence');
          journalNow += 3 * 24 * 60 * 60_000;
          expect((yield* gate.claim(intent('slow-backend'))).state).toBe('pending-evidence');
          authorization = { _tag: 'Authorized' };
          expect((yield* gate.claim(intent('slow-backend'))).state).toBe('claimed');
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  effectIt.effect.each([
    'valid',
    'no-source-capability',
    'foreign-source',
    'pending-source',
    'tampered-before-claim',
    'project-shared',
    'project-unshared',
    'source-withdrawn',
  ] as const)(
    'authorizes the machine-signed scheduled turn after production preparation and handoff, with one shared claim (%s)',
    (mode) =>
      Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* Effect.acquireRelease(
            Effect.promise(() => mkdtemp(join(tmpdir(), 'scheduled-execution-'))),
            (path) => Effect.promise(() => rm(path, { recursive: true, force: true }))
          );
          const {
            fixture,
            runtime,
            gate: authorization,
            makeGate,
            device,
          } = yield* executionFixture(directory);
          let sourceSigner: typeof fixture.owner = fixture.owner;
          const sharedSource = ['project-shared', 'project-unshared', 'source-withdrawn'].includes(
            mode
          );
          if (mode === 'foreign-source' || sharedSource) {
            const custody = yield* makeNodeE2eeCustody({
              directory: join(directory, 'foreign-source'),
              wrapper,
            });
            const attacker = yield* custody.prepareDevice();
            const request = yield* prepareJoinRequest({
              genesis: fixture.genesis,
              requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(94))),
              userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(95))),
              encryptionPublicKey: attacker.enc,
              expiresAt: null,
              signer: attacker,
            });
            const record = yield* signLedgerRecord(
              Result.getOrThrow(
                prepareLedgerCommand(fixture.current, fixture.owner.publicKey, {
                  _tag: 'AdmitMember',
                  membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(96))),
                  request,
                })
              ),
              fixture.owner
            );
            const start = fixture.records.length;
            fixture.records.push(record);
            fixture.current = Result.getOrThrow(
              extendLedger(fixture.current, [record], {
                length: fixture.records.length,
                head: hashRecordBytes(record),
              })
            );
            yield* runtime.ingest(page(fixture.records, start));
            sourceSigner = attacker;
          }
          const repo = yield* Effect.acquireRelease(
            Effect.promise(() => LoroRepo.create({})),
            (ownedRepo) => Effect.promise(() => ownedRepo.destroy())
          );
          const scheduleRepository = new ScheduleRepository(repo, 'workspace' as WorkspaceId, {
            protectedContent: true,
            signDeclaration: testDeclarationSigner(fixture.genesis, 'workspace', sourceSigner),
          });
          const document = yield* Effect.promise(() =>
            scheduleRepository.save({
              scheduleId: 'reserved-message',
              actorId: 'display-owner',
              now: 0,
              activationId: 'activation',
              activityId: 'create',
              create: true,
              draft: {
                title: 'Scheduled',
                prompt: 'Scheduled hello',
                machineId: 'machine',
                ...(mode === 'project-unshared'
                  ? {
                      project: {
                        kind: 'local' as const,
                        localProjectId: 'private-project' as import('@lody/shared').LocalProjectId,
                      },
                    }
                  : {}),
                trigger: { kind: 'once', at: '1970-01-01T00:01:00.000Z' },
                misfirePolicy: { kind: 'run_once' },
                overlapPolicy: 'queue_one',
                agent: { agentConfigId: 'agent' },
                retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86400000 },
              },
            })
          );
          const scheduleDoc = (yield* Effect.promise(() =>
            repo.openPersistedDoc(getScheduleRoomId('reserved-message'))
          )).doc;
          let sharingCurrent = true;
          const sourceGate = sharedSource
            ? yield* makeGate((_requester, localProjectId) =>
                Effect.succeed({
                  allowed: localProjectId === undefined || localProjectId === 'shared-project',
                  isCurrent: () => sharingCurrent,
                })
              )
            : authorization;
          const scheduleOptions = {
            workspaceId: 'workspace',
            genesis: fixture.genesis,
            doc: scheduleDoc,
            ledger: () => runtime.executionLedger(),
            authorizeExecution: sourceGate.authorizeExecution,
            isExecutionOpen: () => true,
          };
          if (mode === 'project-unshared') {
            expect(
              (yield* Effect.scoped(
                authorizeEncryptedSchedule({
                  ...scheduleOptions,
                  request: {
                    scheduleId: 'reserved-message',
                    definitionFingerprint: scheduleDefinitionFingerprint(document),
                  },
                })
              ))._tag
            ).toBe('Denied');
          }
          const authorizeSchedule = (
            request: ScheduleAuthorizationRequest,
            localProjectId?: string
          ) =>
            Effect.scoped(
              authorizeEncryptedSchedule({
                ...scheduleOptions,
                request,
                executionTarget: { localProjectId },
              })
            ).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (mode === 'source-withdrawn') sharingCurrent = false;
                })
              )
            );
          const resolve = makeVerifiedExecutionIntent({
            workspaceId: 'workspace',
            genesis: fixture.genesis,
            selfDevice: hex(device.publicKey.toBytes()),
            isClosed: () => false,
            readIncoming: () => Effect.succeed(undefined),
            openDispatch: () => Effect.die('no realtime request in this test'),
            ledger: runtime.executionLedger,
            refreshLedger: authorization.refreshLedger,
          });
          const sessionId = 'scheduled-chat' as SessionId;
          const handle = yield* Effect.promise(() =>
            repo.openPersistedDoc(getSessionRoomId(sessionId))
          );
          const session = new SessionDocument(repo, sessionId, async () => {});
          session.handle = handle;
          session.composeSessionData(handle.doc, undefined, { historyBackend: 'loro' });
          yield* Effect.addFinalizer(() =>
            Effect.promise(() => session.destroy({ preserveStatus: true }))
          );
          const manager = {
            repo,
            syncMetaOrThrow: async () => {},
            getOrCreateSessionDoc: async () => session,
            isEncryptedWorkspace: () => true,
            signMachineInput: testMachineInputSigner(fixture.genesis, 'workspace', device),
          } as unknown as LoroDocumentManager;
          const prepared = withScheduledMessageInput(
            yield* Effect.promise(() =>
              prepareSessionInput(
                { userId: 'display-owner', machineId: 'machine' } as AuthContext,
                { id: 'workspace', contentMode: 'e2ee' } as WorkspaceSummary,
                manager,
                'Scheduled hello',
                buildScheduleSessionCreateOptions({
                  sessionId,
                  userTurnId: 'scheduled-turn',
                  agentConfigId: 'agent',
                  title: 'Scheduled',
                }),
                { ...resolveTurnDispatchConfig({}), inheritSessionDefaults: false },
                buildScheduleRunTarget({
                  targetMachine: {
                    id: 'machine',
                    ownerUserId: 'display-owner',
                    protocolCapabilities: {},
                  } as MachineMeta,
                  agentConfig: {
                    id: 'agent',
                    machineId: 'machine',
                    cliType: 'claude',
                    agentType: 'claude',
                  } as AgentConfigMeta,
                })
              )
            ),
            { inputBlocks: [{ type: 'text', text: 'Scheduled hello' }] }
          );
          prepared.userTurn.timestamp = new Date(yield* Clock.currentTimeMillis).toISOString();
          prepared.userTurn.scheduleRun = {
            scheduleId: 'reserved-message',
            turnId: prepared.userTurn.id,
            title: 'Scheduled',
            definitionFingerprint: scheduleDefinitionFingerprint(document),
          };
          yield* Effect.promise(() => materializePreparedSessionInput(manager, prepared));
          expect(
            (yield* Effect.promise(() => repo.getDocMeta(getSessionRoomId(sessionId))))?.meta
              .latestUserMsgId
          ).toBeUndefined();
          yield* Effect.promise(() => commitPreparedSessionDispatch(manager, prepared));
          expect(
            (yield* Effect.promise(() => repo.getDocMeta(getSessionRoomId(sessionId))))?.meta
              .latestUserMsgId
          ).toBe('scheduled-turn');
          const storedTurn = (yield* Effect.sync(() => session.sessionData.history.readAll())).find(
            (turn) => turn.id === prepared.userTurn.id
          );
          const intent = {
            workspaceId: 'workspace',
            ...(sharedSource
              ? {
                  localProjectIds: [
                    mode === 'project-unshared' ? 'private-project' : 'shared-project',
                  ],
                }
              : {}),
            sessionId,
            userTurnId: prepared.userTurn.id,
            requesterUserId: 'display-owner',
            inputConfig: storedTurn?.inputConfig,
          };
          const makeExecution = () =>
            makeEncryptedAgentExecution({
              machineUserId: 'synthetic-machine-account',
              genesis: hex(fixture.genesis.toBytes()),
              workspaceId: 'workspace',
              targetMachineId: 'machine',
              journal: lazyExecutionJournal(join(directory, 'execution.sqlite'), () => 0),
              resolveVerifiedOriginal: (input) => resolve(input, handle.doc),
              authorizeExecution: authorization.authorizeExecution,
              ...(mode !== 'no-source-capability'
                ? {
                    authorizeSchedule:
                      mode === 'pending-source'
                        ? () =>
                            Effect.succeed({
                              _tag: 'Denied' as const,
                              reason: 'unavailable',
                            })
                        : authorizeSchedule,
                  }
                : {}),
            });
          const execution = makeExecution();
          // The machine signed its own scheduled input when it wrote it; no frame is needed.
          expect(yield* resolve(intent, handle.doc)).toMatchObject({
            requesterDevice: hex(device.publicKey.toBytes()),
          });
          if (mode === 'tampered-before-claim') {
            const prompt = scheduleDoc.getText('prompt');
            prompt.insert(0, 'Changed: ');
            scheduleDoc.commit();
          }
          const claim = yield* execution.claim(intent);
          if (mode === 'pending-source') {
            // Waiting on an unavailable read never turns into a refusal over time.
            expect(claim.state).toBe('pending-evidence');
            yield* TestClock.adjust(3 * 24 * 60 * 60_000);
            expect((yield* execution.claim(intent)).state).toBe('pending-evidence');
            return;
          }
          if (mode !== 'valid' && mode !== 'project-shared') {
            expect(claim.state).toBe('denied');
            if (mode === 'project-unshared')
              expect(claim).toMatchObject({ reason: 'e2ee_machine_not_shared' });
            return;
          }
          expect(claim.state).toBe('claimed');
          expect((yield* makeExecution().claim(intent)).state).toBe('uncertain');
          if (claim.state !== 'claimed') throw new Error('expected execution permit');
          yield* execution.complete(claim.permit);
          expect((yield* makeExecution().claim(intent)).state).toBe('completed');
        })
      )
  );

  effectIt.effect.each(['owner-resave', 'owner-cancel', 'concurrent-cancel'] as const)(
    'rejects a foreign member schedule and requires owner review before remote delivery (%s)',
    (scenario) =>
      Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* Effect.acquireRelease(
            Effect.promise(() => mkdtemp(join(tmpdir(), 'scheduled-execution-'))),
            (path) => Effect.promise(() => rm(path, { recursive: true, force: true }))
          );
          const { fixture, runtime, gate: authorization } = yield* executionFixture(directory);
          const repo = yield* Effect.acquireRelease(
            Effect.promise(() => LoroRepo.create({})),
            (ownedRepo) => Effect.promise(() => ownedRepo.destroy())
          );

          // A second real ledger member cannot start the victim machine directly.
          const attackerCustody = yield* makeNodeE2eeCustody({
            directory: join(directory, 'attacker'),
            wrapper,
          });
          const attacker = yield* attackerCustody.prepareDevice();
          const membershipId = Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(91)));
          const joinRequest = yield* prepareJoinRequest({
            genesis: fixture.genesis,
            requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(92))),
            userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(93))),
            encryptionPublicKey: attacker.enc,
            expiresAt: null,
            signer: attacker,
          });
          const admission = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(fixture.current, fixture.owner.publicKey, {
                _tag: 'AdmitMember',
                membershipId,
                request: joinRequest,
              })
            ),
            fixture.owner
          );
          const start = fixture.records.length;
          fixture.records.push(admission);
          fixture.current = Result.getOrThrow(
            extendLedger(fixture.current, [admission], {
              length: fixture.records.length,
              head: hashRecordBytes(admission),
            })
          );
          yield* runtime.ingest(page(fixture.records, start));
          expect(
            yield* authorization.authorizeExecution('workspace', hex(attacker.publicKey.toBytes()))
          ).toEqual({ _tag: 'Denied', reason: 'e2ee_machine_not_shared' });
          let attackerClosed = false;
          const attackerRepo = yield* Effect.acquireRelease(
            Effect.promise(() => LoroRepo.create({})),
            (r) => Effect.promise(() => (attackerClosed ? Promise.resolve() : r.destroy()))
          );
          const ws = 'workspace' as WorkspaceId;
          const attackRepository = new ScheduleRepository(attackerRepo, ws, {
            protectedContent: true,
            signDeclaration: testDeclarationSigner(fixture.genesis, ws, attacker),
          });
          /** The device that signed the current definition declaration, from the record itself. */
          const declarationSigner = (doc: LoroDoc) => {
            const value = readScheduleAuthorization(doc)?.value as
              | { e2eeIntent?: string }
              | undefined;
            const record = decodeE2eeIntentRecord(value?.e2eeIntent);
            return record ? hex(record.signerDeviceId) : undefined;
          };
          // Caller-controlled actorId is only an ordinary CRDT field, not signer evidence.
          yield* Effect.promise(() =>
            attackRepository.save({
              scheduleId: 'forged-owner',
              actorId: 'display-owner',
              now: 0,
              activationId: 'attack-activation',
              activityId: 'attack-create',
              create: true,
              draft: {
                title: 'Forged owner',
                machineId: 'machine',
                prompt: 'ATTACKER_CHOSEN_PROMPT',
                message: { inputBlocks: [{ type: 'text', text: 'ATTACKER_CHOSEN_PROMPT' }] },
                destination: { kind: 'existing_session', sessionId: 'remote-chat' },
                trigger: { kind: 'once', at: '1970-01-01T00:01:00.000Z' },
                misfirePolicy: { kind: 'run_once' },
                overlapPolicy: 'queue_one',
                agent: { agentConfigId: 'agent', modeId: 'safe' },
                retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86400000 },
              },
            })
          );
          const docId = getScheduleRoomId('forged-owner');
          const registryId = getScheduleRegistryFlockDocId(ws);
          const sourceDoc = yield* Effect.promise(() => attackerRepo.openPersistedDoc(docId));
          const targetDoc = yield* Effect.promise(() => repo.openPersistedDoc(docId));
          const sourceRegistry = yield* Effect.promise(() => attackerRepo.openFlockDoc(registryId));
          const targetRegistry = yield* Effect.promise(() => repo.openFlockDoc(registryId));
          const transfer = Effect.fnUntraced(function* (
            source: LoroDoc,
            registry: typeof sourceRegistry.flock,
            signer: typeof fixture.owner,
            from?: ReturnType<LoroDoc['version']>
          ) {
            for (const item of [
              {
                resource: `doc:${docId}`,
                model: 'loro' as const,
                bytes: source.export({ mode: 'update', from }),
                apply: (bytes: Uint8Array) => targetDoc.doc.import(bytes),
              },
              {
                resource: `flock:${registryId}`,
                model: 'flock' as const,
                bytes: registry.exportFile(),
                apply: (bytes: Uint8Array) => targetRegistry.flock.importFile(bytes),
              },
            ]) {
              const binding = yield* makeStreamsUpdateBinding({
                genesis: fixture.genesis,
                resource: item.resource,
                model: item.model,
                writeEpoch: 'current',
                signer: signer.ledgerSigner,
                ledger: () => Effect.succeed(fixture.current),
                readEpochKey: () => Effect.fromResult(Bytes.epochKey(new Uint8Array(32).fill(20))),
              });
              const plaintext = new Uint8Array(4 + item.bytes.length);
              new DataView(plaintext.buffer).setUint32(0, item.bytes.length, false);
              plaintext.set(item.bytes, 4);
              const context = {
                protocol: 'loro-streams-crdt-payload-protection',
                version: 2,
                kind: 'update_batch',
              } as const;
              const sealed = yield* binding.seal({
                context,
                plaintext,
                additionalData: (header) => Uint8Array.from([...header, 9]),
              });
              const request = {
                ...sealed,
                context,
                additionalData: Uint8Array.from([...sealed.header, 9]),
              };
              const opened = yield* binding.openAuthenticated(request);
              item.apply(opened.plaintext.subarray(4));
              opened.plaintext.fill(0);
            }
          });
          yield* transfer(sourceDoc.doc, sourceRegistry.flock, attacker);
          const forged = yield* Effect.promise(() =>
            new ScheduleRepository(repo, ws).read('forged-owner')
          );
          if (!forged) throw new Error('missing forged schedule');
          // Caller-controlled actorId names the owner; the signature names the attacker.
          expect(declarationSigner(targetDoc.doc)).toBe(hex(attacker.deviceId));
          const machineRepository = new ScheduleRepository(repo, ws);
          type Prepared = {
            prompt: string;
            message?: ScheduleDocument['message'];
            userTurnId: string;
            sessionId: string;
          };
          const scheduleStore = new ScheduleStore<Prepared>(':memory:');
          yield* Effect.addFinalizer(() => Effect.sync(() => scheduleStore.close()));
          let now = 60000;
          const delivered = new Map<
            string,
            { sessionId: string; message?: ScheduleDocument['message']; prompt: string }
          >();
          const handoffs: string[] = [];
          let reviewClosed = false;
          const ports = {
            workspaceId: ws,
            machineId: 'machine',
            userId: 'display-owner',
            encrypted: true,
            store: scheduleStore,
            now: () => now,
            disabled: () => false,
            ready: () => true,
            authorize: (request) =>
              Effect.runPromise(
                Effect.scoped(
                  authorizeEncryptedSchedule({
                    workspaceId: ws,
                    genesis: fixture.genesis,
                    request,
                    doc: targetDoc.doc,
                    ledger: () => runtime.executionLedger(),
                    authorizeExecution: authorization.authorizeExecution,
                    isExecutionOpen: () => true,
                  })
                )
              ).then((result) => result._tag === 'Authorized'),
            list: () => machineRepository.list(),
            read: (id) => machineRepository.read(id),
            validateTarget: async () => {},
            prepare: async (run) => {
              expect(attackerClosed && reviewClosed).toBe(true);
              return {
                prompt: run.prompt,
                message: run.message,
                userTurnId: run.userTurnId,
                sessionId: run.sessionId,
              };
            },
            materialize: async () => {},
            isDispatched: async (prepared) => delivered.has(prepared.userTurnId),
            dispatch: async (prepared) => {
              handoffs.push(prepared.userTurnId);
              delivered.set(prepared.userTurnId, {
                prompt: prepared.prompt,
                message: prepared.message,
                sessionId: prepared.sessionId,
              });
            },
            isFinished: async () => false,
            publish: async () => {},
            onError: () => {},
          } satisfies ScheduleEnginePorts<Prepared>;
          const engine = new ScheduleEngine(ports);
          yield* Effect.promise(() => engine.evaluate());
          expect([...delivered.values()]).toEqual([]);
          expect(scheduleStore.history(ws, 'forged-owner')[0]).toMatchObject({
            state: 'retry_wait',
            errorCode: 'E2EE_SCHEDULE_NOT_AUTHORIZED',
          });
          // An owner opens the same verified CRDT state on an independent client,
          // reviews the payload and explicitly saves a new future activation.
          const reviewRepo = yield* Effect.acquireRelease(
            Effect.promise(() => LoroRepo.create({})),
            (r) => Effect.promise(() => (reviewClosed ? Promise.resolve() : r.destroy()))
          );
          const reviewDoc = (yield* Effect.promise(() => reviewRepo.openPersistedDoc(docId))).doc;
          reviewDoc.import(targetDoc.doc.export({ mode: 'update' }));
          const reviewRegistry = yield* Effect.promise(() => reviewRepo.openFlockDoc(registryId));
          reviewRegistry.flock.importFile(targetRegistry.flock.exportFile());
          const reviewFrom = reviewDoc.version();
          const reviewRepository = new ScheduleRepository(reviewRepo, ws, {
            protectedContent: true,
            signDeclaration: testDeclarationSigner(fixture.genesis, ws, fixture.owner),
          });
          const reviewed = yield* Effect.promise(() =>
            reviewRepository.save({
              scheduleId: 'forged-owner',
              actorId: 'display-owner',
              now: 60001,
              activationId: 'owner-reviewed',
              activityId: 'owner-save',
              create: false,
              draft: {
                ...forged.definition,
                prompt: 'OWNER_REVIEWED_MESSAGE',
                message: { inputBlocks: [{ type: 'text', text: 'OWNER_REVIEWED_MESSAGE' }] },
                trigger: { kind: 'once', at: '1970-01-01T00:02:00.000Z' },
              },
            })
          );
          yield* transfer(reviewDoc, reviewRegistry.flock, fixture.owner, reviewFrom);
          expect(declarationSigner(targetDoc.doc)).toBe(hex(fixture.owner.deviceId));
          if (scenario !== 'owner-resave') {
            const cancelFrom = reviewDoc.version();
            if (scenario === 'concurrent-cancel') {
              sourceDoc.doc.import(reviewDoc.export({ mode: 'update' }));
              sourceRegistry.flock.importFile(reviewRegistry.flock.exportFile());
              const editFrom = sourceDoc.doc.version();
              yield* Effect.promise(() =>
                attackRepository.save({
                  scheduleId: 'forged-owner',
                  actorId: 'display-owner',
                  now: 60002,
                  activationId: 'stale-phone-edit',
                  activityId: 'phone-edit',
                  create: false,
                  draft: {
                    ...reviewed.definition,
                    prompt: 'CONCURRENT_UNAPPROVED_EDIT',
                    message: {
                      inputBlocks: [{ type: 'text', text: 'CONCURRENT_UNAPPROVED_EDIT' }],
                    },
                  },
                })
              );
              yield* transfer(sourceDoc.doc, sourceRegistry.flock, attacker, editFrom);
            }
            yield* Effect.promise(() =>
              reviewRepository.setEnabled({
                scheduleId: 'forged-owner',
                actorId: 'display-owner',
                enabled: false,
                now: 60002,
                activationId: 'owner-cancel',
                requestId: 'cancel',
              })
            );
            yield* transfer(reviewDoc, reviewRegistry.flock, fixture.owner, cancelFrom);
            expect(
              (yield* Effect.promise(() => machineRepository.read('forged-owner')))?.definition
                .enabled
            ).toBe(false);
          }
          // Clients stop before the due slot. Only the receiving machine owns
          // the clock, authorization and persistent occurrence ledger afterward.
          yield* Effect.promise(() => attackerRepo.destroy());
          attackerClosed = true;
          yield* Effect.promise(() => reviewRepo.destroy());
          reviewClosed = true;
          now = 119999;
          yield* Effect.promise(() => engine.evaluate());
          expect([...delivered.values()]).toEqual([]);
          now = 120000;
          yield* Effect.promise(() => Promise.all([engine.evaluate(), engine.evaluate()]));
          const restarted = new ScheduleEngine(ports);
          now = 121000;
          yield* Effect.promise(() => Promise.all([restarted.evaluate(), restarted.evaluate()]));
          const dispatched = scheduleStore
            .history(ws, 'forged-owner')
            .filter((run) => run.state === 'dispatched');
          if (scenario === 'owner-resave') {
            expect([...delivered.values()]).toEqual([
              {
                prompt: 'OWNER_REVIEWED_MESSAGE',
                sessionId: 'remote-chat',
                message: { inputBlocks: [{ type: 'text', text: 'OWNER_REVIEWED_MESSAGE' }] },
              },
            ]);
            expect(dispatched).toHaveLength(1);
            expect([...delivered.keys()]).toEqual([dispatched[0]?.userTurnId]);
            expect(handoffs).toEqual([...delivered.keys()]);
          } else {
            expect([...delivered.values()]).toEqual([]);
            expect(dispatched).toEqual([]);
            expect(handoffs).toEqual([]);
          }
        })
      )
  );

  effectIt.effect.each([
    'prompt',
    'machineId',
    'project',
    'enabled',
    'trigger',
    'same-value',
    'snapshot-only',
    'manual-forgery',
    'manual-valid',
    'manual-valid-other-device',
    'revoked-author',
    'concurrent-edit',
    'concurrent-timeline',
  ] as const)('binds schedule execution to the current signed declaration (%s)', (mutation) =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), 'schedule-proof-'))),
          (path) => Effect.promise(() => rm(path, { recursive: true, force: true }))
        );
        const { fixture, runtime, gate, device } = yield* executionFixture(directory);
        const custody = yield* makeNodeE2eeCustody({
          directory: join(directory, 'schedule-author'),
          wrapper,
        });
        const writer = yield* custody.prepareDevice();
        const admission = yield* prepareDeviceAdmission({
          genesis: fixture.genesis,
          membershipId: fixture.membershipId,
          signer: writer,
          encryptionPublicKey: writer.enc,
          kind: 'personal',
        });
        const admitted = yield* signLedgerRecord(
          Result.getOrThrow(
            prepareLedgerCommand(fixture.current, fixture.owner.publicKey, admission)
          ),
          fixture.owner
        );
        const admissionStart = fixture.records.length;
        fixture.records.push(admitted);
        fixture.current = Result.getOrThrow(
          extendLedger(fixture.current, [admitted], {
            length: fixture.records.length,
            head: hashRecordBytes(admitted),
          })
        );
        yield* runtime.ingest(page(fixture.records, admissionStart));
        const repo = yield* Effect.acquireRelease(
          Effect.promise(() => LoroRepo.create({})),
          (owned) => Effect.promise(() => owned.destroy())
        );
        const ws = 'workspace' as WorkspaceId;
        /** A setter's device signs the declaration over the fingerprint it computes. */
        const declarationSigner = (
          signer:
            | Parameters<typeof signExecutionIntent>[0]['signer']
            | { readonly ledgerSigner: Parameters<typeof signExecutionIntent>[0]['signer'] }
        ) =>
          testDeclarationSigner(fixture.genesis, ws, signer, () => ({
            ledgerPosition: fixture.current.length - 1,
            ledgerHead: fixture.current.head,
          }));
        const repository = new ScheduleRepository(repo, ws, {
          protectedContent: true,
          signDeclaration: declarationSigner(writer),
        });
        const document = yield* Effect.promise(() =>
          repository.save({
            scheduleId: 'proof',
            actorId: 'display-owner',
            now: 0,
            activationId: 'active',
            activityId: 'create',
            create: true,
            draft: {
              title: 'Proof',
              prompt: 'Original prompt',
              machineId: 'machine',
              trigger: { kind: 'once', at: '1970-01-01T00:01:00.000Z' },
              misfirePolicy: { kind: 'run_once' },
              overlapPolicy: 'queue_one',
              agent: { agentConfigId: 'agent' },
              retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86400000 },
            },
          })
        );
        const docId = getScheduleRoomId('proof');
        const doc = (yield* Effect.promise(() => repo.openPersistedDoc(docId))).doc;
        let request: ScheduleAuthorizationRequest = {
          scheduleId: 'proof',
          definitionFingerprint: scheduleDefinitionFingerprint(document),
        };
        const authorize = (concurrent: false | 'execution' | 'timeline' = false) =>
          authorizeEncryptedSchedule({
            workspaceId: ws,
            genesis: fixture.genesis,
            request,
            doc,
            ledger: () => runtime.executionLedger(),
            isExecutionOpen: () => true,
            authorizeExecution: (workspaceId, signer) =>
              gate.authorizeExecution(workspaceId, signer).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (concurrent === 'timeline') {
                      const activity = doc.getList('timeline').pushContainer(new LoroMap());
                      activity.set('id', 'unrelated');
                      doc.commit();
                    }
                    if (concurrent === 'execution') {
                      doc.getMap('definition').set('enabled', false);
                      doc.commit();
                    }
                  })
                )
              ),
          });
        const sourceGrant = yield* authorize();
        expect(sourceGrant).toMatchObject({ _tag: 'Authorized' });
        if (sourceGrant._tag === 'Authorized') expect(sourceGrant.isCurrent?.()).toBe(true);
        const from = doc.version();
        if (mutation === 'snapshot-only') {
          const snapshot = new LoroDoc();
          snapshot.import(doc.export({ mode: 'snapshot' }));
          try {
            // The signed declaration is part of the document state, so a snapshot carries it.
            expect(
              (yield* authorizeEncryptedSchedule({
                workspaceId: ws,
                genesis: fixture.genesis,
                request,
                doc: snapshot,
                ledger: () => runtime.executionLedger(),
                isExecutionOpen: () => true,
                authorizeExecution: gate.authorizeExecution,
              }))._tag
            ).toBe('Authorized');
          } finally {
            snapshot.free();
          }
          return;
        }
        if (
          mutation === 'manual-forgery' ||
          mutation === 'manual-valid' ||
          mutation === 'manual-valid-other-device'
        ) {
          request = { ...request, manualRunKey: manualScheduleRunKey('proof', 'manual') };
          if (mutation !== 'manual-forgery') {
            const manualRepository =
              mutation === 'manual-valid-other-device'
                ? new ScheduleRepository(repo, ws, {
                    protectedContent: true,
                    signDeclaration: declarationSigner(fixture.owner),
                  })
                : repository;
            yield* Effect.promise(() =>
              manualRepository.requestRun({
                scheduleId: 'proof',
                actorId: 'display-owner',
                manualRunId: 'manual',
                now: 0,
              })
            );
          }
          expect((yield* authorize())._tag).toBe(
            mutation !== 'manual-forgery' ? 'Authorized' : 'Denied'
          );
          return;
        }
        if (mutation === 'revoked-author') {
          const start = fixture.records.length;
          const record = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(fixture.current, fixture.owner.publicKey, {
                _tag: 'RevokeDevice',
                target: writer.publicKey,
              })
            ),
            fixture.owner
          );
          fixture.records.push(record);
          fixture.current = Result.getOrThrow(
            extendLedger(fixture.current, [record], {
              length: fixture.records.length,
              head: hashRecordBytes(record),
            })
          );
          yield* runtime.ingest(page(fixture.records, start));
          expect((yield* authorize())._tag).toBe('Denied');
          return;
        }
        if (mutation === 'concurrent-timeline') {
          expect((yield* authorize('timeline'))._tag).toBe('Authorized');
          return;
        }
        if (mutation === 'concurrent-edit') {
          expect((yield* authorize('execution'))._tag).toBe('Denied');
          return;
        }
        if (mutation === 'prompt' || mutation === 'same-value') {
          const text = doc.getText('prompt');
          text.delete(0, text.length);
          text.insert(0, mutation === 'same-value' ? 'Original prompt' : 'Attacker prompt');
        } else {
          const values = {
            machineId: 'other-machine',
            enabled: false,
            project: { kind: 'local', localProjectId: 'attacker-project' },
            trigger: { kind: 'once', at: '1970-01-01T00:02:00.000Z' },
          };
          doc.getMap('definition').set(mutation, values[mutation]);
        }
        doc.commit();
        const changed = yield* Effect.promise(() => repository.read('proof'));
        if (!changed) throw new Error('missing changed definition');
        request = { ...request, definitionFingerprint: scheduleDefinitionFingerprint(changed) };
        // The signature covers content, never document operations: rewriting the same value
        // changes nothing that runs, while any other change needs a new declaration.
        expect((yield* authorize())._tag).toBe(mutation === 'same-value' ? 'Authorized' : 'Denied');
        // A deliberate owner save can authorize the newly displayed definition.
        recordScheduleAuthorization(
          doc,
          changed,
          undefined,
          yield* Effect.promise(() => declarationSigner(writer)(changed))
        );
        if (mutation === 'enabled') {
          expect(yield* authorize()).toMatchObject({
            _tag: 'Denied',
            reason: 'e2ee_schedule_not_authorized',
          });
          return;
        }
        expect((yield* authorize())._tag).toBe('Authorized');
        // A declaration without a signature never authorizes, whoever wrote it.
        recordScheduleAuthorization(doc, changed);
        expect(yield* authorize()).toMatchObject({
          _tag: 'Denied',
          reason: 'e2ee_signature_missing',
        });
        expect(yield* gate.authorizeExecution(ws, hex(device.publicKey.toBytes()))).toMatchObject({
          _tag: 'Authorized',
        });
      })
    )
  );

  it('requires its own authenticated read, expires at 15 minutes from read start, and rechecks after restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'execution-authorization-'));
    let sender = '';
    let credential = '';
    let genesisRecord = new Uint8Array();
    try {
      await execute(
        Effect.gen(function* () {
          const { fixture, runtime, gate, io, device } = yield* executionFixture(directory);
          sender = fixture.sender;
          credential = fixture.credential;
          genesisRecord = fixture.genesisRecord;
          // Even a fully verified offline ledger grants no fresh execution authority.
          io.offline = true;
          expect(yield* gate.authorizeExecution('workspace', sender)).toMatchObject({
            _tag: 'Denied',
            reason: 'unavailable',
          });
          expect((yield* runtime.status()).length).toBe(3);
          io.offline = false;
          io.respond = async () => {
            io.wall += 60_000;
            io.monotonic += 60_000;
            return page(fixture.records);
          };
          expect(yield* gate.authorizeExecution('workspace', sender)).toMatchObject({
            _tag: 'Authorized',
          });
          io.wall = io.monotonic = 899_999;
          io.offline = true;
          expect(yield* gate.authorizeExecution('workspace', sender)).toMatchObject({
            _tag: 'Authorized',
          });
          // Another device cannot borrow this device's cached authorization.
          expect(
            yield* gate.authorizeExecution('workspace', hex(device.publicKey.toBytes()))
          ).toMatchObject({ _tag: 'Denied' });
          io.wall = io.monotonic = 900_000;
          expect(yield* gate.authorizeExecution('workspace', sender)).toMatchObject({
            _tag: 'Denied',
            reason: 'unavailable',
          });
          io.offline = false;
          expect(yield* gate.authorizeExecution('workspace', sender)).toMatchObject({
            _tag: 'Authorized',
          });
          expect(yield* gate.authorizeExecution('other-workspace', sender)).toMatchObject({
            _tag: 'Denied',
            reason: 'invalid-request',
          });
          expect(yield* gate.authorizeExecution('workspace', 'not-a-key')).toMatchObject({
            _tag: 'Denied',
            reason: 'invalid-request',
          });
        })
      );
      // Close the actual custody/SQLite Scope and reopen the same durable files offline.
      await execute(
        Effect.gen(function* () {
          const custody = yield* makeCliE2eeCustody({
            directory: join(directory, 'machine'),
            keyring: noKeyring,
          });
          const device = yield* custody.openDevice(
            Result.getOrThrow(Bytes.genesisHash(hashRecordBytes(genesisRecord).toBytes()))
          );
          const runtime = yield* makeCliE2eeRuntime({
            directory: join(directory, 'runtime'),
            workspaceId: 'workspace',
            custody,
            device,
            genesisRecord,
          });
          const gate = yield* makeCliE2eeExecutionAuthorization({
            workspaceId: 'workspace',
            credential,
            runtime,
            cloud: {
              getHistory: async () => {
                throw new Error('offline after restart');
              },
            },
          });
          expect((yield* runtime.status()).length).toBe(3);
          expect(yield* gate.authorizeExecution('workspace', sender)).toMatchObject({
            _tag: 'Denied',
            reason: 'unavailable',
          });
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses intents from a device revoked after an unsupported capability declaration, also after restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'execution-upgrade-stop-'));
    let sender = '';
    let credential = '';
    let genesisRecord = new Uint8Array();
    let verifiedRecords: Uint8Array[] = [];
    try {
      await execute(
        Effect.gen(function* () {
          const { fixture, runtime, gate, io } = yield* executionFixture(directory);
          sender = fixture.sender;
          credential = fixture.credential;
          genesisRecord = fixture.genesisRecord;
          verifiedRecords = fixture.records;
          // A newer client's genuine Owner-signed records: declare capability 3, which this
          // version does not implement, then revoke the intent signer's device.
          const context = new TextEncoder().encode('lody-e2ee/sig/v2\0');
          const signRaw = (previous: Uint8Array, operation: unknown[]) =>
            Effect.gen(function* () {
              const body = [hashRecordBytes(previous).toBytes(), fixture.owner.deviceId, operation];
              const bodyBytes = Result.getOrThrow(encodeCbor(body));
              const signature = yield* fixture.owner.ledgerSigner.signControl(context, bodyBytes);
              return Result.getOrThrow(encodeCbor([body, signature]));
            });
          const declaration = yield* signRaw(fixture.records.at(-1)!, [9, [3]]);
          const revocation = yield* signRaw(declaration, [5, fixture.owner.deviceId]);
          const newer = [...fixture.records, declaration, revocation];
          const running = yield* gate.authorizeExecution('workspace', sender);
          expect(running._tag === 'Authorized' && running.isCurrent?.()).toBe(true);
          io.respond = async () => page(newer);
          expect(Result.isFailure(yield* Effect.result(gate.refreshLedger))).toBe(true);
          expect(running._tag === 'Authorized' && running.isCurrent?.()).toBe(false);
          expect(
            yield* Effect.flip(
              runtime.signExecutionIntent({} as Parameters<typeof runtime.signExecutionIntent>[0])
            )
          ).toMatchObject({ code: 'upgrade-required' });
          expect(yield* gate.authorizeExecution('workspace', sender)).toMatchObject({
            _tag: 'Denied',
            reason: 'e2ee_upgrade_required',
          });
          const status = yield* runtime.status();
          expect(status.upgradeRequired).toBe(fixture.records.length);
          expect(status.length).toBe(fixture.records.length);
          expect(Result.isFailure(yield* Effect.result(runtime.executionLedger()))).toBe(true);
          // A server that later hides the newer records cannot lift the stop.
          io.respond = async () => page(fixture.records);
          expect(yield* gate.authorizeExecution('workspace', sender)).toMatchObject({
            _tag: 'Denied',
            reason: 'e2ee_upgrade_required',
          });
        })
      );
      await execute(
        Effect.gen(function* () {
          const custody = yield* makeCliE2eeCustody({
            directory: join(directory, 'machine'),
            keyring: noKeyring,
          });
          const device = yield* custody.openDevice(
            Result.getOrThrow(Bytes.genesisHash(hashRecordBytes(genesisRecord).toBytes()))
          );
          const runtime = yield* makeCliE2eeRuntime({
            directory: join(directory, 'runtime'),
            workspaceId: 'workspace',
            custody,
            device,
            genesisRecord,
          });
          const gate = yield* makeCliE2eeExecutionAuthorization({
            workspaceId: 'workspace',
            credential,
            runtime,
            cloud: { getHistory: async () => page(verifiedRecords) },
          });
          expect((yield* runtime.status()).upgradeRequired).toBe(verifiedRecords.length);
          expect(yield* gate.authorizeExecution('workspace', sender)).toMatchObject({
            _tag: 'Denied',
            reason: 'e2ee_upgrade_required',
          });
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('cancels the running Agent turn when an unsupported capability declaration halts the machine', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'execution-upgrade-cancel-'));
    const started = createDeferred<void>();
    const answer = createDeferred<{ stopReason: string }>();
    const turns = inboxExecutionFixture(async () => {
      started.resolve();
      return await answer.promise;
    });
    const agentCancels: unknown[] = [];
    turns.client.cancel = async (acpSessionId?: unknown) => {
      agentCancels.push(acpSessionId);
      answer.resolve({ stopReason: 'cancelled' });
    };
    const machine = new MachineRuntime({
      sessionManagerFactory: () => {
        throw new Error('not used');
      },
      workspaceDocument: {} as never,
      handlerConfig: {} as never,
      memoryPressure: {} as never,
      logger: createSilentLogger(),
    });
    (machine as unknown as { handler: unknown }).handler = Object.assign(
      Object.create(MessageHandler.prototype),
      { executionService: turns.service, machineId: 'machine-1', workspaceId: 'workspace-1' }
    );
    const sessionId = turns.message.sessionId;
    let haltCancel: Promise<void> | undefined;
    try {
      await turns.accept();
      const turn = turns.service.continueSession(turns.message);
      await started.promise;
      expect(turns.service.getExecutionSnapshot(sessionId).hasActiveTurn).toBe(true);
      await execute(
        Effect.gen(function* () {
          const { fixture, gate, io } = yield* executionFixture(directory, 2, false, () => {
            haltCancel = machine.cancelActiveTurns();
          });
          const context = new TextEncoder().encode('lody-e2ee/sig/v2\0');
          const body = [
            hashRecordBytes(fixture.records.at(-1)!).toBytes(),
            fixture.owner.deviceId,
            [9, [3]],
          ];
          const signature = yield* fixture.owner.ledgerSigner.signControl(
            context,
            Result.getOrThrow(encodeCbor(body))
          );
          const declaration = Result.getOrThrow(encodeCbor([body, signature]));
          io.respond = async () => page([...fixture.records, declaration]);
          expect(Result.isFailure(yield* Effect.result(gate.refreshLedger))).toBe(true);
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Denied',
            reason: 'e2ee_upgrade_required',
          });
        })
      );
      expect(haltCancel).toBeDefined();
      await haltCancel;
      await turn;
      expect(agentCancels).toEqual(['acp-inbox']);
      expect(turns.service.getExecutionSnapshot(sessionId).hasActiveTurn).toBe(false);
      expect(turns.service.getActiveTurnIds()).toEqual([]);
    } finally {
      answer.resolve({ stopReason: 'cancelled' });
      await turns.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  describe('backend outage windows', () => {
    const FIFTEEN_MINUTES = 900_000;
    const HOUR = 3_600_000;
    const withOutage = (
      body: (
        input: Effect.Success<ReturnType<typeof executionFixture>>
      ) => Effect.Effect<void, unknown>
    ) =>
      (async () => {
        const directory = await mkdtemp(join(tmpdir(), 'execution-outage-'));
        try {
          await execute(
            Effect.gen(function* () {
              const fixture = yield* executionFixture(directory);
              const { gate, io } = fixture;
              expect(
                yield* gate.authorizeExecution('workspace', fixture.fixture.sender)
              ).toMatchObject({ _tag: 'Authorized' });
              io.respond = async () => {
                throw new CloudE2eeLedgerOutage();
              };
              yield* body(fixture);
            })
          );
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      })();
    const at = (io: { wall: number; monotonic: number }, ms: number) => {
      io.wall = io.monotonic = ms;
    };

    it('keeps the same member executing for 4 hours from the last successful read', () =>
      withOutage(({ fixture, gate, io }) =>
        Effect.gen(function* () {
          at(io, FIFTEEN_MINUTES);
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
            principal: 'owner',
          });
          at(io, 4 * HOUR - 1);
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
          at(io, 4 * HOUR);
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toEqual({
            _tag: 'Denied',
            reason: 'unavailable',
          });
        })
      ));

    it('expires plugin execution at fifteen minutes even while the owner can use the outage window', () =>
      withOutage(({ fixture, gate, io }) =>
        Effect.gen(function* () {
          at(io, FIFTEEN_MINUTES - 1);
          const grant = yield* gate.authorizeOwnedExecution('workspace', fixture.sender, true);
          if (grant._tag !== 'Authorized') throw Error('Expected fresh execution authorization');
          at(io, FIFTEEN_MINUTES);
          expect(grant.isCurrent?.()).toBe(false);
          expect(
            yield* gate.authorizeOwnedExecution('workspace', fixture.sender, true)
          ).toMatchObject({ _tag: 'Denied' });
          expect(yield* gate.authorizeOwnedExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
        })
      ));

    it('keeps the same member reading for 24 hours from the last successful read', () =>
      withOutage(({ fixture, gate, io }) =>
        Effect.gen(function* () {
          at(io, 24 * HOUR - 1);
          expect(yield* gate.authorizeRead('workspace', fixture.sender)).toEqual({
            _tag: 'Authorized',
          });
          at(io, 24 * HOUR);
          expect(yield* gate.authorizeRead('workspace', fixture.sender)).toEqual({
            _tag: 'Denied',
            reason: 'unavailable',
          });
        })
      ));

    it('keeps owner session reads for 24 hours, including after execution expires', () =>
      withOutage(({ fixture, gate, io }) =>
        Effect.gen(function* () {
          for (const time of [5 * HOUR, 24 * HOUR - 1]) {
            at(io, time);
            expect(
              yield* gate.authorizeSessionRead('workspace', fixture.sender, 'session')
            ).toMatchObject({ _tag: 'Authorized' });
          }
          at(io, 24 * HOUR);
          expect(yield* gate.authorizeSessionRead('workspace', fixture.sender, 'session')).toEqual({
            _tag: 'Denied',
            reason: 'unavailable',
          });
        })
      ));

    it('ends a window on any other read failure until a read succeeds', () =>
      withOutage(({ fixture, gate, io }) =>
        Effect.gen(function* () {
          at(io, FIFTEEN_MINUTES);
          io.respond = async () => {
            throw new Error('e2ee_device_unauthorized');
          };
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Denied',
          });
          at(io, FIFTEEN_MINUTES + 120_000);
          io.respond = async () => {
            throw new CloudE2eeLedgerOutage();
          };
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Denied',
          });
          io.respond = async () => page(fixture.records);
          at(io, FIFTEEN_MINUTES + 240_000);
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
        })
      ));

    it('does not relax when no read has succeeded', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'execution-outage-cold-'));
      try {
        await execute(
          Effect.gen(function* () {
            const { fixture, gate, io } = yield* executionFixture(directory);
            io.respond = async () => {
              throw new CloudE2eeLedgerOutage();
            };
            expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toEqual({
              _tag: 'Denied',
              reason: 'unavailable',
            });
          })
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it('keeps execution and reads after a 30-minute suspend, then expires on wall time', () =>
      withOutage(({ fixture, gate, io }) =>
        Effect.gen(function* () {
          io.wall = 30 * 60_000;
          io.monotonic = 5_000;
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
          expect(yield* gate.authorizeRead('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
          io.wall = 4 * HOUR - 1;
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
          io.wall++;
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Denied',
          });
          io.wall = 24 * HOUR - 1;
          expect(yield* gate.authorizeRead('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
          io.wall++;
          expect(yield* gate.authorizeRead('workspace', fixture.sender)).toMatchObject({
            _tag: 'Denied',
          });
        })
      ));

    it('uses monotonic elapsed time through a three-minute NTP rollback', () =>
      withOutage(({ fixture, gate, io }) =>
        Effect.gen(function* () {
          io.wall = -3 * 60_000;
          io.monotonic = 5_000;
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
          io.monotonic = 4 * HOUR - 1;
          io.wall = io.monotonic - 3 * 60_000;
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
          io.monotonic++;
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Denied',
          });
          io.monotonic = 24 * HOUR - 1;
          io.wall = io.monotonic - 3 * 60_000;
          expect(yield* gate.authorizeRead('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
          io.monotonic++;
          expect(yield* gate.authorizeRead('workspace', fixture.sender)).toMatchObject({
            _tag: 'Denied',
          });
        })
      ));

    it('does not wait on the backend for every request during an outage', () =>
      withOutage(({ fixture, gate, io }) =>
        Effect.gen(function* () {
          at(io, FIFTEEN_MINUTES);
          yield* gate.authorizeExecution('workspace', fixture.sender);
          const reads = io.reads;
          at(io, FIFTEEN_MINUTES + 1_000);
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
          expect(io.reads).toBe(reads);
          at(io, FIFTEEN_MINUTES + 61_000);
          yield* gate.authorizeExecution('workspace', fixture.sender);
          yield* Effect.yieldNow;
          expect(io.reads).toBe(reads + 1);
        })
      ));

    it('counts a background ledger read as the last successful read', () =>
      withOutage(({ fixture, gate, io }) =>
        Effect.gen(function* () {
          at(io, 3 * HOUR);
          gate.beginLatestRead()();
          at(io, 6 * HOUR);
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
        })
      ));

    it('reports the window while it is in use', () =>
      withOutage(({ fixture, io, makeGate }) =>
        Effect.gen(function* () {
          const notices: boolean[] = [];
          const windows: unknown[] = [];
          const noticed = yield* makeGate(undefined, (notice, window) => {
            notices.push(notice);
            windows.push(window);
          });
          io.respond = async () => page(fixture.records);
          // The window is measured from this last successful read, not from the outage.
          const lastRead = io.wall;
          yield* noticed.authorizeExecution('workspace', fixture.sender);
          io.respond = async () => {
            throw new CloudE2eeLedgerOutage();
          };
          at(io, FIFTEEN_MINUTES);
          yield* noticed.authorizeExecution('workspace', fixture.sender);
          expect(notices).toEqual([true]);
          expect(windows).toEqual([
            { executionUntilMs: lastRead + 4 * HOUR, readUntilMs: lastRead + 24 * HOUR },
          ]);
          io.respond = async () => page(fixture.records);
          at(io, FIFTEEN_MINUTES + 120_000);
          yield* noticed.authorizeExecution('workspace', fixture.sender);
          expect(notices).toEqual([true, false]);
        })
      ));

    it('invalidates an outage authorization when the window ends', () =>
      withOutage(({ fixture, gate, io }) =>
        Effect.gen(function* () {
          at(io, FIFTEEN_MINUTES);
          const granted = yield* gate.authorizeExecution('workspace', fixture.sender);
          if (granted._tag !== 'Authorized') throw new Error('expected an outage authorization');
          expect(granted.isCurrent?.()).toBe(true);
          io.respond = async () => {
            throw new Error('e2ee_device_unauthorized');
          };
          at(io, FIFTEEN_MINUTES + 120_000);
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Denied',
          });
          expect(granted.isCurrent?.()).toBe(false);
        })
      ));

    it('keeps a held authorization through suspend and clock correction', () =>
      withOutage(({ fixture, gate, io }) =>
        Effect.gen(function* () {
          at(io, FIFTEEN_MINUTES);
          const granted = yield* gate.authorizeExecution('workspace', fixture.sender);
          if (granted._tag !== 'Authorized') throw new Error('expected an outage authorization');
          io.wall += 30 * 60_000;
          expect(granted.isCurrent?.()).toBe(true);
          io.wall -= 3 * 60_000;
          expect(granted.isCurrent?.()).toBe(true);
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
          io.monotonic = 4 * HOUR;
          expect(granted.isCurrent?.()).toBe(false);
        })
      ));

    it('keeps the read window after a held execution authorization expires', () =>
      withOutage(({ fixture, gate, io }) =>
        Effect.gen(function* () {
          at(io, FIFTEEN_MINUTES);
          const granted = yield* gate.authorizeExecution('workspace', fixture.sender);
          if (granted._tag !== 'Authorized') throw new Error('expected an outage authorization');
          at(io, 5 * HOUR);
          expect(granted.isCurrent?.()).toBe(false);
          expect(yield* gate.authorizeRead('workspace', fixture.sender)).toEqual({
            _tag: 'Authorized',
          });
        })
      ));

    it('keeps the longer read window after execution expires', () =>
      withOutage(({ fixture, gate, io }) =>
        Effect.gen(function* () {
          at(io, 5 * HOUR);
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Denied',
          });
          expect(yield* gate.authorizeRead('workspace', fixture.sender)).toEqual({
            _tag: 'Authorized',
          });
        })
      ));

    it('keeps shared execution and session reads within 15 minutes without an extended-window notice', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'execution-outage-shared-'));
      try {
        await execute(
          Effect.gen(function* () {
            const { fixture, makeGate, io } = yield* executionFixture(directory, 3);
            const state = fixture.current.inspectState();
            const member = [...state.devices.values()]
              .map((device) => [transportKeyHex(device), device] as const)
              .find(
                ([, device]) =>
                  state.members.get(hex(device.membershipId.toBytes()))?.role === 'member'
              );
            if (!member) throw new Error('missing member device');
            const [requester] = member;
            let shared = true;
            const notices: boolean[] = [];
            const gate = yield* makeGate(
              () => Effect.succeed({ allowed: shared, isCurrent: () => shared }),
              (active) => notices.push(active),
              (_device, session) =>
                Effect.succeed({ allowed: shared && session === 'shared', isCurrent: () => shared })
            );
            yield* gate.refreshLedger;
            io.respond = async () => {
              throw new CloudE2eeLedgerOutage();
            };
            at(io, 60_000);
            const execution = yield* gate.authorizeExecution('workspace', requester);
            const read = yield* gate.authorizeSessionRead('workspace', requester, 'shared');
            expect(execution).toMatchObject({ _tag: 'Authorized', principal: 'member' });
            expect(read).toMatchObject({ _tag: 'Authorized' });
            if (execution._tag !== 'Authorized' || read._tag !== 'Authorized')
              throw new Error('missing shared grants');
            expect(execution.isCurrent?.()).toBe(true);
            expect(read.isCurrent?.()).toBe(true);
            expect(
              yield* gate.authorizeSessionRead('workspace', requester, 'private')
            ).toMatchObject({ _tag: 'Denied' });
            shared = false;
            expect(execution.isCurrent?.()).toBe(false);
            expect(read.isCurrent?.()).toBe(false);
            expect(yield* gate.authorizeExecution('workspace', requester)).toMatchObject({
              _tag: 'Denied',
            });
            expect(
              yield* gate.authorizeSessionRead('workspace', requester, 'shared')
            ).toMatchObject({ _tag: 'Denied' });
            shared = true;
            at(io, FIFTEEN_MINUTES - 1);
            expect(yield* gate.authorizeExecution('workspace', requester)).toMatchObject({
              _tag: 'Authorized',
            });
            expect(
              yield* gate.authorizeSessionRead('workspace', requester, 'shared')
            ).toMatchObject({ _tag: 'Authorized' });
            at(io, FIFTEEN_MINUTES);
            expect(execution.isCurrent?.()).toBe(false);
            expect(read.isCurrent?.()).toBe(false);
            expect(yield* gate.authorizeExecution('workspace', requester)).toEqual({
              _tag: 'Denied',
              reason: 'unavailable',
            });
            expect(yield* gate.authorizeSessionRead('workspace', requester, 'shared')).toEqual({
              _tag: 'Denied',
              reason: 'unavailable',
            });
            expect(notices).toEqual([]);
          })
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it('keeps another member at 15 minutes', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'execution-outage-member-'));
      try {
        await execute(
          Effect.gen(function* () {
            const { gate, io, member } = yield* queuedInputHarness(directory, true);
            const memberDevice = hex(member.publicKey.toBytes());
            expect(yield* gate.authorizeExecution('workspace', memberDevice)).toMatchObject({
              _tag: 'Authorized',
              principal: 'member',
            });
            io.respond = async () => {
              throw new CloudE2eeLedgerOutage();
            };
            at(io, FIFTEEN_MINUTES);
            expect(yield* gate.authorizeExecution('workspace', memberDevice)).toEqual({
              _tag: 'Denied',
              reason: 'unavailable',
            });
            expect(yield* gate.authorizeRead('workspace', memberDevice)).toEqual({
              _tag: 'Denied',
              reason: 'unavailable',
            });
          })
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  });

  it('shares concurrent refreshes, preserves siblings after cancellation, and retries a failed read', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'execution-flight-'));
    try {
      await execute(
        Effect.gen(function* () {
          const { fixture, gate, io, device } = yield* executionFixture(directory);
          const entered = Promise.withResolvers<void>();
          const released = Promise.withResolvers<ReturnType<typeof page>>();
          io.respond = async () => {
            entered.resolve();
            return released.promise;
          };
          const first = yield* Effect.forkChild(
            gate.authorizeExecution('workspace', fixture.sender)
          );
          yield* Effect.promise(() => entered.promise);
          const sibling = yield* Effect.forkChild(
            gate.authorizeExecution('workspace', fixture.sender),
            { startImmediately: true }
          );
          const machineSibling = yield* Effect.forkChild(
            gate.authorizeExecution('workspace', hex(device.publicKey.toBytes())),
            { startImmediately: true }
          );
          yield* Fiber.interrupt(first);
          released.resolve(page(fixture.records));
          expect(yield* Fiber.join(sibling)).toMatchObject({ _tag: 'Authorized' });
          expect(yield* Fiber.join(machineSibling)).toMatchObject({ _tag: 'Authorized' });
          expect(io.reads).toBe(1);
          io.wall = io.monotonic = 900_000;
          const failing = Promise.withResolvers<ReturnType<typeof page>>();
          const retryEntered = Promise.withResolvers<void>();
          io.respond = async () => {
            retryEntered.resolve();
            return failing.promise;
          };
          const deniedRequests = yield* Effect.forkChild(
            Effect.all(
              [
                gate.authorizeExecution('workspace', fixture.sender),
                gate.authorizeExecution('workspace', fixture.sender),
              ],
              { concurrency: 'unbounded' }
            )
          );
          yield* Effect.promise(() => retryEntered.promise);
          failing.reject(new Error('synthetic outage'));
          expect(yield* Fiber.join(deniedRequests)).toEqual([
            { _tag: 'Denied', reason: 'unavailable' },
            { _tag: 'Denied', reason: 'unavailable' },
          ]);
          expect(io.reads).toBe(2);
          io.respond = async () => page(fixture.records);
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('terminal invalidation fences cached authority and in-flight refreshes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'execution-invalidation-'));
    try {
      await execute(
        Effect.gen(function* () {
          const { fixture, gate, io, device } = yield* executionFixture(directory);
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
          const entered = Promise.withResolvers<void>();
          const released = Promise.withResolvers<ReturnType<typeof page>>();
          io.respond = async () => {
            entered.resolve();
            return released.promise;
          };
          const other = yield* Effect.forkChild(
            gate.authorizeExecution('workspace', hex(device.publicKey.toBytes()))
          );
          yield* Effect.promise(() => entered.promise);
          gate.invalidate();
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toEqual({
            _tag: 'Denied',
            reason: 'closed',
          });
          released.resolve(page(fixture.records));
          expect(yield* Fiber.join(other)).toEqual({ _tag: 'Denied', reason: 'closed' });
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toEqual({
            _tag: 'Denied',
            reason: 'closed',
          });
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('authorizes Guest reads on its own admitted machine while denying execution and foreign machines', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'guest-read-authority-'));
    try {
      await execute(
        Effect.gen(function* () {
          const f = yield* setup(directory, 3, join(directory, 'machine'), false, false, true);
          const guest = f.guestMachine;
          if (!guest) throw new Error('missing Guest machine fixture');
          const runtime = yield* makeCliE2eeRuntime({
            directory: join(directory, 'guest-runtime'),
            workspaceId: 'workspace',
            custody: guest.custody,
            device: guest.device,
            genesisRecord: f.genesisRecord,
          });
          yield* runtime.ingest(page(f.records));
          const gate = yield* makeCliE2eeExecutionAuthorization({
            workspaceId: 'workspace',
            credential: 'synthetic',
            runtime,
            cloud: { getHistory: async () => page(f.records) },
          });
          const rpc = makeE2eeRpcNative({
            workspaceId: 'workspace',
            requesterDevice: hex(guest.device.publicKey.toBytes()),
            originals: new E2eeRpcOriginals(join(directory, 'guest-rpc.sqlite')),
            ledger: runtime.executionLedger,
            signIntent: () => Effect.die('Guest dispatch must never reach signing'),
            binding: () => Effect.die('Guest dispatch must never reach signing'),
          });
          const prepared = yield* rpc
            .prepareDispatch('guest-machine', {
              sessionId: 'synthetic-session',
              userTurnId: 'synthetic-turn',
              userId: 'display-only',
              timestamp: new Date(0).toISOString(),
              inputConfig: { prompt: 'synthetic' },
            })
            .pipe(Effect.result);
          expect(prepared._tag).toBe('Failure');
          if (prepared._tag === 'Failure')
            expect(prepared.failure).toMatchObject({ message: 'e2ee_rpc_denied' });
          expect(yield* gate.authorizeRead('workspace', guest.requester)).toEqual({
            _tag: 'Authorized',
          });
          expect(yield* gate.authorizeExecution('workspace', guest.requester)).toEqual({
            _tag: 'Denied',
            reason: 'not-authorized',
          });
          expect(yield* gate.authorizeRead('workspace', f.sender)).toEqual({
            _tag: 'Denied',
            reason: 'e2ee_machine_not_owned',
          });
          gate.invalidate();
          expect(yield* gate.authorizeRead('workspace', guest.requester)).toEqual({
            _tag: 'Denied',
            reason: 'closed',
          });
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects cross-member roles and immediately applies same-member revocation without renewing cached authority', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'execution-membership-'));
    try {
      await execute(
        Effect.gen(function* () {
          const { fixture, runtime, gate, io, readObservedAuthority } = yield* executionFixture(
            directory,
            3
          );
          const observed = createDaemonLossRegistry(true);
          observed.register(
            { workspaceId: 'workspace', machineId: 'machine', accountId: 'account' },
            () => ({
              intakeClosed: false,
              pending: {
                processorActive: 0,
                processorQueued: 0,
                watcherChecks: 0,
                executionTurns: 0,
                executionBookkeeping: 0,
              },
            }),
            readObservedAuthority
          );
          let current = fixture.current;
          const memberEntry = [...current.inspectState().members].find(
            ([, member]) => member.role === 'member'
          );
          if (!memberEntry) throw new Error('missing synthetic member');
          const [memberId] = memberEntry;
          const requester = [...current.inspectState().devices.values()]
            .map((device) => [transportKeyHex(device), device] as const)
            .find(([, device]) => hex(device.membershipId.toBytes()) === memberId);
          if (!requester) throw new Error('missing synthetic requester');
          const [key, device] = requester;
          const removedMemberBaseline = observed.inspect('workspace', key)!;
          expect(removedMemberBaseline.code).toBeNull();
          const append = Effect.fnUntraced(function* (
            command: Parameters<typeof prepareLedgerCommand>[2]
          ) {
            const record = yield* signLedgerRecord(
              Result.getOrThrow(prepareLedgerCommand(current, fixture.owner.publicKey, command)),
              fixture.owner
            );
            fixture.records.push(record);
            current = Result.getOrThrow(
              extendLedger(current, [record], {
                length: fixture.records.length,
                head: hashRecordBytes(record),
              })
            );
            yield* runtime.ingest(page(fixture.records));
          });
          for (const role of ['member', 'admin', 'guest', 'member'] as const) {
            if (
              role !== 'member' ||
              current.inspectState().members.get(memberId)?.role !== 'member'
            )
              yield* append({ _tag: 'SetRole', membershipId: device.membershipId, role });
            expect(yield* gate.authorizeExecution('workspace', key)).toMatchObject({
              _tag: 'Denied',
              reason: role === 'guest' ? 'not-authorized' : 'e2ee_machine_not_shared',
            });
          }
          const extraCustody = yield* makeNodeE2eeCustody({
            directory: join(directory, 'extra'),
            wrapper,
          });
          const extra = yield* extraCustody.prepareDevice();
          yield* append(
            yield* prepareDeviceAdmission({
              genesis: fixture.genesis,
              membershipId: fixture.membershipId,
              signer: extra,
              encryptionPublicKey: extra.enc,
              kind: 'personal',
            })
          );
          const extraKey = hex(extra.publicKey.toBytes());
          expect(yield* gate.authorizeExecution('workspace', extraKey)).toMatchObject({
            _tag: 'Authorized',
          });
          const revokedBaseline = observed.inspect('workspace', extraKey)!;
          expect(revokedBaseline.code).toBeNull();
          // Historical author records remain, but known revocation rejects the cached grant immediately.
          yield* append({ _tag: 'RevokeDevice', target: extra.publicKey });
          expect(observed.inspect('workspace', extraKey)).toMatchObject({
            code: 'e2ee_device_revoked',
            fence: 'verified-ledger',
            drained: true,
            retired: false,
            requesterInstance: revokedBaseline.requesterInstance,
          });
          expect(
            readObservedAuthority(extraKey, hex(fixture.membershipId.toBytes()))
          ).toMatchObject({ devicePresent: false, memberPresent: true });
          const revokedRpc = makeE2eeRpcNative({
            workspaceId: 'workspace',
            requesterDevice: extraKey,
            originals: new E2eeRpcOriginals(join(directory, 'revoked-rpc.sqlite')),
            ledger: runtime.executionLedger,
            signIntent: () => Effect.die('revoked writer must not sign'),
            binding: () => Effect.die('revoked writer must not sign'),
          });
          const revokedPrepare = yield* revokedRpc
            .prepareDispatch('synthetic-machine', {
              sessionId: 'synthetic-session',
              userTurnId: 'synthetic-turn',
              userId: 'display-only',
              timestamp: new Date(0).toISOString(),
              inputConfig: { prompt: 'synthetic' },
            })
            .pipe(Effect.result);
          expect(revokedPrepare._tag).toBe('Failure');
          if (revokedPrepare._tag === 'Failure')
            expect(revokedPrepare.failure.message).toBe('e2ee_device_revoked');
          io.offline = true;
          expect(yield* gate.authorizeExecution('workspace', extraKey)).toEqual({
            _tag: 'Denied',
            reason: 'not-authorized',
          });
          io.offline = false;
          const recovery = yield* extraCustody.prepareDevice();
          yield* append(
            yield* prepareDeviceAdmission({
              genesis: fixture.genesis,
              membershipId: fixture.membershipId,
              signer: recovery,
              encryptionPublicKey: recovery.enc,
              kind: 'recovery',
            })
          );
          expect(
            yield* gate.authorizeExecution('workspace', hex(recovery.publicKey.toBytes()))
          ).toEqual({ _tag: 'Denied', reason: 'not-authorized' });
          const outsider = yield* extraCustody.prepareDevice();
          expect(
            yield* gate.authorizeExecution('workspace', hex(outsider.publicKey.toBytes()))
          ).toEqual({
            _tag: 'Denied',
            reason: 'not-authorized',
          });
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
          yield* append({ _tag: 'DeclareCapabilities', capabilities: [1] });
          yield* append({ _tag: 'RemoveMember', membershipId: device.membershipId });
          expect(observed.inspect('workspace', key)).toMatchObject({
            code: 'e2ee_member_removed',
            fence: 'verified-ledger',
            drained: true,
            requesterInstance: removedMemberBaseline.requesterInstance,
          });
          expect(readObservedAuthority(key, memberId)).toMatchObject({
            devicePresent: false,
            memberPresent: false,
          });
          const removedRpc = makeE2eeRpcNative({
            workspaceId: 'workspace',
            requesterDevice: key,
            originals: new E2eeRpcOriginals(join(directory, 'removed-rpc.sqlite')),
            ledger: runtime.executionLedger,
            signIntent: () => Effect.die('removed writer must not sign'),
            binding: () => Effect.die('removed writer must not sign'),
          });
          const removedPrepare = yield* removedRpc
            .prepareDispatch('synthetic-machine', {
              sessionId: 'synthetic-session',
              userTurnId: 'synthetic-turn',
              userId: 'display-only',
              timestamp: new Date(0).toISOString(),
              inputConfig: { prompt: 'synthetic' },
            })
            .pipe(Effect.result);
          expect(removedPrepare._tag).toBe('Failure');
          if (removedPrepare._tag === 'Failure')
            expect(removedPrepare.failure.message).toBe('e2ee_member_removed');
          expect(yield* gate.authorizeExecution('workspace', key)).toMatchObject({
            _tag: 'Denied',
          });
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
          yield* append({
            _tag: 'RevokeDevice',
            target: Result.getOrThrow(
              Bytes.signingPublicKey(Buffer.from((yield* runtime.status()).devicePublicKey, 'hex'))
            ),
          });
          // This machine's own device is gone: a different refusal than a sender without rights.
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toEqual({
            _tag: 'Denied',
            reason: 'e2ee_machine_not_member',
          });
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('fences source-side personal context reads when the actual human is removed while policy I/O yields', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'source-history-removal-'));
    try {
      await execute(
        Effect.gen(function* () {
          const { fixture, runtime } = yield* executionFixture(directory, 3, true);
          const member = [...fixture.current.inspectState().members.entries()].find(
            ([, row]) => row.role === 'member'
          );
          if (!member) throw new Error('missing member');
          const memberDevice = [...fixture.current.inspectState().devices.values()].find(
            (row) => hex(row.membershipId.toBytes()) === member[0]
          );
          if (!memberDevice) throw new Error('missing reader');
          let current = fixture.current;
          const append = Effect.fnUntraced(function* (
            command: Parameters<typeof prepareLedgerCommand>[2]
          ) {
            const original = yield* signLedgerRecord(
              Result.getOrThrow(prepareLedgerCommand(current, fixture.owner.publicKey, command)),
              fixture.owner
            );
            fixture.records.push(original);
            current = Result.getOrThrow(
              extendLedger(current, [original], {
                length: fixture.records.length,
                head: hashRecordBytes(original),
              })
            );
            yield* runtime.ingest(page(fixture.records));
          });
          yield* append({ _tag: 'DeclareCapabilities', capabilities: [1] });
          let remove = false;
          let teamRead = false;
          let individualRead = true;
          const options = {
            runtime,
            sourceDevice: hex(fixture.owner.publicKey.toBytes()),
            readPolicy: () =>
              Effect.gen(function* () {
                if (remove) {
                  yield* append({ _tag: 'RemoveMember', membershipId: memberDevice.membershipId });
                }
                return {
                  machineId: 'machine',
                  sharedWithTeam: teamRead,
                  projects: [],
                  sessions: individualRead
                    ? [{ sessionId: 'shared-root', audience: { userId: 'reader' }, level: 'read' }]
                    : [],
                  canManage: false,
                } as import('@lody/platform').E2eeMachineSharingView;
              }),
          };
          const target = {
            machineId: 'machine',
            rootSessionId: 'shared-root',
            requesterUserId: 'reader',
          };
          expect(yield* authorizeCliE2eeSessionTarget(options, target)).toBe(true);
          expect(
            yield* authorizeCliE2eeSessionTarget(options, { ...target, requesterUserId: 'other' })
          ).toBe(false);
          expect(
            yield* authorizeCliE2eeSessionTarget(options, {
              ...target,
              rootSessionId: 'unshared-root',
            })
          ).toBe(false);
          yield* append({
            _tag: 'SetRole',
            membershipId: memberDevice.membershipId,
            role: 'guest',
          });
          teamRead = true;
          individualRead = false;
          expect(yield* authorizeCliE2eeSessionTarget(options, target)).toBe(false);
          individualRead = true;
          expect(yield* authorizeCliE2eeSessionTarget(options, target)).toBe(true);
          remove = true;
          expect(yield* authorizeCliE2eeSessionTarget(options, target)).toBe(false);
          expect(yield* authorizeCliE2eeSessionTarget(options, target)).toBe(false);
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('limits an admitted encrypted reader to one shared history and honors revocation without enabling other machine methods', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'history-only-authority-'));
    try {
      await execute(
        Effect.gen(function* () {
          const { fixture, runtime, makeGate } = yield* executionFixture(directory, 3);
          const member = [...fixture.current.inspectState().members].find(
            ([, entry]) => entry.role === 'member'
          );
          if (!member) throw new Error('missing member');
          const requester = [...fixture.current.inspectState().devices.values()]
            .map((device) => [transportKeyHex(device), device] as const)
            .find(([, device]) => hex(device.membershipId.toBytes()) === member[0]);
          if (!requester) throw new Error('missing device');
          const [device] = requester;
          let shared = true;
          const gate = yield* makeGate(undefined, undefined, (reader, session) =>
            Effect.succeed({
              allowed: shared && reader === device && session === 'shared-root',
              isCurrent: () => shared,
            })
          );
          const admittedRead = yield* gate.authorizeSessionRead('workspace', device, 'shared-root');
          expect(admittedRead).toMatchObject({ _tag: 'Authorized' });
          if (admittedRead._tag !== 'Authorized' || !admittedRead.isCurrent)
            throw new Error('missing read fence');
          expect(admittedRead.isCurrent()).toBe(true);
          expect(yield* gate.authorizeSessionRead('workspace', device, 'other-root')).toMatchObject(
            { _tag: 'Denied' }
          );
          expect(yield* gate.authorizeRead('workspace', device)).toMatchObject({ _tag: 'Denied' });
          expect(yield* gate.authorizeOwnedExecution('workspace', device)).toMatchObject({
            _tag: 'Denied',
          });
          expect(yield* gate.authorizeExecution('workspace', device)).toMatchObject({
            _tag: 'Denied',
          });
          const capability = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(fixture.current, fixture.owner.publicKey, {
                _tag: 'DeclareCapabilities',
                capabilities: [1],
              })
            ),
            fixture.owner
          );
          fixture.records.push(capability);
          const declared = Result.getOrThrow(
            extendLedger(fixture.current, [capability], {
              length: fixture.records.length,
              head: hashRecordBytes(capability),
            })
          );
          const record = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(declared, fixture.owner.publicKey, {
                _tag: 'RemoveMember',
                membershipId: Result.getOrThrow(Bytes.membershipId(Buffer.from(member[0], 'hex'))),
              })
            ),
            fixture.owner
          );
          fixture.records.push(record);
          yield* runtime.ingest(page(fixture.records));
          expect(admittedRead.isCurrent()).toBe(false);
          shared = false;
          expect(admittedRead.isCurrent()).toBe(false);
          expect(
            yield* gate.authorizeSessionRead('workspace', device, 'shared-root')
          ).toMatchObject({ _tag: 'Denied' });
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('denies a shared start when a verified member removal lands while the sharing check yields', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'execution-sharing-removal-'));
    try {
      await execute(
        Effect.gen(function* () {
          const { fixture, runtime, makeGate } = yield* executionFixture(directory, 3);
          let current = fixture.current;
          const memberEntry = [...current.inspectState().members].find(
            ([, member]) => member.role === 'member'
          );
          if (!memberEntry) throw new Error('missing synthetic member');
          const [memberId] = memberEntry;
          const requester = [...current.inspectState().devices.values()]
            .map((device) => [transportKeyHex(device), device] as const)
            .find(([, device]) => hex(device.membershipId.toBytes()) === memberId);
          if (!requester) throw new Error('missing synthetic requester');
          const [key, device] = requester;
          const append = Effect.fnUntraced(function* (
            command: Parameters<typeof prepareLedgerCommand>[2]
          ) {
            const record = yield* signLedgerRecord(
              Result.getOrThrow(prepareLedgerCommand(current, fixture.owner.publicKey, command)),
              fixture.owner
            );
            fixture.records.push(record);
            current = Result.getOrThrow(
              extendLedger(current, [record], {
                length: fixture.records.length,
                head: hashRecordBytes(record),
              })
            );
            yield* runtime.ingest(page(fixture.records));
          });
          yield* append({ _tag: 'DeclareCapabilities', capabilities: [1] });
          let removeDuringCheck = false;
          const gate = yield* makeGate(() =>
            Effect.gen(function* () {
              // The owner's removal is verified and ingested while this check yields;
              // the policy read itself still answers "shared".
              if (removeDuringCheck) {
                removeDuringCheck = false;
                yield* append({ _tag: 'RemoveMember', membershipId: device.membershipId });
              }
              return { allowed: true, isCurrent: () => true };
            })
          );
          const shared = yield* gate.authorizeExecution('workspace', key);
          expect(shared).toMatchObject({ _tag: 'Authorized' });
          expect(yield* gate.authorizeOwnedExecution('workspace', key)).toEqual({
            _tag: 'Denied',
            reason: 'e2ee_machine_not_owned',
          });
          const owned = yield* gate.authorizeOwnedExecution('workspace', fixture.sender);
          expect(owned).toMatchObject({ _tag: 'Authorized', principal: 'owner' });
          const generationSignal = runtime.executionAuthoritySignal();
          expect(generationSignal.aborted).toBe(false);
          if (owned._tag !== 'Authorized' || !owned.isCurrent) throw new Error('missing authority');
          const isCurrent = owned.isCurrent;
          const { createAcpInteractionOwner } = yield* Effect.promise(
            () => import('../src/lib/e2ee/acp-interaction-owner')
          );
          const { createRpcSecretRecipient, encryptRpcSecret } = yield* Effect.promise(
            () => import('@lody/loro-streams-rpc')
          );
          const { RpcSecretEnvelopeV2Schema, RpcSecretPublicKeyV2Schema } = yield* Effect.promise(
            () => import('@lody/shared')
          );
          // Encrypted workspaces use rpc-secret v2 only.
          const createRecipient = async () => {
            const created = await createRpcSecretRecipient(2);
            return {
              publicKey: RpcSecretPublicKeyV2Schema.parse(created.publicKey),
              decrypt: (envelope: unknown, context: string) =>
                created.decrypt(RpcSecretEnvelopeV2Schema.parse(envelope), context),
              dispose: () => created.dispose(),
            };
          };
          const recipient = yield* Effect.promise(createRecipient);
          let taskAborted = false;
          const owner = createAcpInteractionOwner({
            workspaceId: 'workspace',
            machineId: 'machine',
            createRecipient,
            encrypt: async (key, plaintext, context) =>
              RpcSecretEnvelopeV2Schema.parse(await encryptRpcSecret(key, plaintext, context)),
            submit: async () => {},
            start: ({ signal }) => ({
              result: new Promise((resolve) => {
                signal.addEventListener(
                  'abort',
                  () => {
                    taskAborted = true;
                    resolve(undefined);
                  },
                  { once: true }
                );
              }),
              cancel: () => {},
            }),
          });
          yield* Effect.promise(() =>
            owner.handle(
              {
                action: 'start',
                kind: 'authenticate',
                configId: 'config' as never,
                responseKey: recipient.publicKey,
              },
              {
                requestId: 'a'.repeat(32),
                requesterDevice: fixture.sender,
                expiresAt: Date.now() + 60_000,
                authority: { isCurrent, signal: generationSignal },
              }
            )
          );
          yield* Effect.promise(() =>
            owner.handle(
              { action: 'activate', interactionRequestId: 'a'.repeat(32) },
              {
                requestId: 'b'.repeat(32),
                requesterDevice: fixture.sender,
                expiresAt: Date.now() + 60_000,
                authority: { isCurrent, signal: generationSignal },
              }
            )
          );
          // A genuine authorization refresh can replay the full retained page,
          // while another receiver concurrently delivers the empty tail.
          yield* Effect.all(
            [gate.refreshLedger, runtime.ingest(page(fixture.records, fixture.records.length))],
            { concurrency: 'unbounded' }
          );
          expect(generationSignal.aborted).toBe(false);
          expect(isCurrent()).toBe(true);
          expect(taskAborted).toBe(false);
          removeDuringCheck = true;
          const raced = yield* gate.authorizeExecution('workspace', key);
          expect(raced).toMatchObject({ _tag: 'Denied', reason: 'not-authorized' });
          // The grant from before the removal can no longer admit a start either.
          expect(shared._tag === 'Authorized' && shared.isCurrent?.()).toBe(false);
          expect(owned._tag === 'Authorized' && owned.isCurrent?.()).toBe(false);
          expect(generationSignal.aborted).toBe(true);
          expect(taskAborted).toBe(true);
          yield* Effect.promise(() => owner.close());
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects ledger rollback, corrupted pages and exhausted reads; tolerates wall-clock correction', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'execution-isolation-'));
    try {
      await execute(
        Effect.gen(function* () {
          const first = yield* executionFixture(join(directory, 'first'));
          const other = yield* executionFixture(join(directory, 'other'));
          first.io.respond = async () => page(first.fixture.records.slice(0, 1));
          expect(
            yield* first.gate.authorizeExecution('workspace', first.fixture.sender)
          ).toMatchObject({ _tag: 'Denied' });
          first.io.respond = async () => ({ ...page(first.fixture.records), recordsHex: ['00'] });
          expect(
            yield* first.gate.authorizeExecution('workspace', first.fixture.sender)
          ).toMatchObject({ _tag: 'Denied' });
          first.io.respond = async () => {
            first.io.wall = first.io.monotonic = 900_000;
            return page(first.fixture.records);
          };
          expect(
            yield* first.gate.authorizeExecution('workspace', first.fixture.sender)
          ).toMatchObject({ _tag: 'Denied' });
          expect(
            yield* other.gate.authorizeExecution('workspace', other.fixture.sender)
          ).toMatchObject({
            _tag: 'Authorized',
          });
          // Neither local reads nor a previously created content binding depend on this gate.
          expect(yield* first.runtime.status()).toMatchObject({ length: 3 });
          yield* first.runtime.binding('local-document', 'loro', 0);
          first.io.respond = async () => page(first.fixture.records);
          expect(
            yield* first.gate.authorizeExecution('workspace', first.fixture.sender)
          ).toMatchObject({
            _tag: 'Authorized',
          });
          // A wall-clock correction keeps the fresh grant, but cannot extend its monotonic limit.
          first.io.wall -= 3 * 60_000;
          first.io.offline = true;
          expect(
            yield* first.gate.authorizeExecution('workspace', first.fixture.sender)
          ).toMatchObject({ _tag: 'Authorized' });
          first.io.monotonic += 900_000;
          expect(
            yield* first.gate.authorizeExecution('workspace', first.fixture.sender)
          ).toMatchObject({ _tag: 'Denied' });
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  effectIt.effect(
    'bounds a stalled refresh and ignores late replies while allowing a later retry',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* Effect.acquireRelease(
            Effect.promise(() => mkdtemp(join(tmpdir(), 'execution-timeout-'))),
            (path) => Effect.promise(() => rm(path, { recursive: true, force: true }))
          );
          const { fixture, runtime, gate, io } = yield* executionFixture(directory);
          const entered = Promise.withResolvers<void>();
          const late = Promise.withResolvers<ReturnType<typeof page>>();
          io.respond = async () => {
            entered.resolve();
            return late.promise;
          };
          const request = yield* Effect.forkChild(
            gate.authorizeExecution('workspace', fixture.sender)
          );
          yield* Effect.promise(() => entered.promise);
          yield* TestClock.adjust(30_000);
          expect(yield* Fiber.join(request)).toEqual({ _tag: 'Denied', reason: 'unavailable' });
          // A stopped producer has no continuation that could ingest a late response.
          late.resolve({ ...page(fixture.records), recordsHex: ['00'] });
          io.respond = async () => page(fixture.records);
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
          expect(yield* runtime.status()).toMatchObject({ length: 3 });
        })
      )
  );

  it('reads all pages at one checkpoint and rejects a checkpoint change before granting execution', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'execution-pages-'));
    try {
      await execute(
        Effect.gen(function* () {
          const { fixture, gate, io } = yield* executionFixture(directory, 67);
          io.respond = async (input) => {
            if (!input.cursor) return page(fixture.records, 0, 64);
            expect(input.checkpoint).toEqual(page(fixture.records).checkpoint);
            return {
              ...page(fixture.records, 64),
              checkpoint: { length: 68, headHash: '00'.repeat(32) },
            };
          };
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toEqual({
            _tag: 'Denied',
            reason: 'unavailable',
          });
          io.respond = async (input) =>
            input.cursor ? page(fixture.records, 64) : page(fixture.records, 0, 64);
          expect(yield* gate.authorizeExecution('workspace', fixture.sender)).toMatchObject({
            _tag: 'Authorized',
          });
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('avoids duplicate getHistory when sharing calls refreshLedger inside the same authorize turn', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'execution-dedup-'));
    try {
      await execute(
        Effect.gen(function* () {
          const { fixture, runtime, makeGate, io } = yield* executionFixture(directory, 3);
          const current = fixture.current;
          const memberEntry = [...current.inspectState().members].find(
            ([, member]) => member.role === 'member'
          );
          if (!memberEntry) throw new Error('missing synthetic member');
          const [memberId] = memberEntry;
          const requester = [...current.inspectState().devices.values()]
            .map((device) => [transportKeyHex(device), device] as const)
            .find(([, device]) => hex(device.membershipId.toBytes()) === memberId);
          if (!requester) throw new Error('missing synthetic requester');
          const [requesterKey] = requester;
          const capRecord = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(current, fixture.owner.publicKey, {
                _tag: 'DeclareCapabilities',
                capabilities: [1],
              })
            ),
            fixture.owner
          );
          fixture.records.push(capRecord);
          yield* runtime.ingest(page(fixture.records));

          let gate!: Effect.Success<ReturnType<typeof makeGate>>;
          let sharingCalls = 0;
          gate = yield* makeGate(() =>
            Effect.gen(function* () {
              sharingCalls++;
              // First refreshLedger inside sharing reuses authorize's fresh ledger read.
              yield* gate.refreshLedger;
              expect(io.reads).toBe(1);
              // Second refreshLedger in the same sharing invocation still hits getHistory if retried.
              if (sharingCalls === 2) {
                yield* gate.refreshLedger;
              }
              return { allowed: true, isCurrent: () => true };
            })
          );

          expect(yield* gate.authorizeExecution('workspace', requesterKey)).toMatchObject({
            _tag: 'Authorized',
          });
          expect(io.reads).toBe(1);

          // Direct refreshLedger outside authorize always calls getHistory.
          yield* gate.refreshLedger;
          expect(io.reads).toBe(2);

          // Next authorizeExecution: first refreshLedger skipped (total 3 reads), second retried (4 reads).
          io.reads = 0;
          expect(yield* gate.authorizeExecution('workspace', requesterKey)).toMatchObject({
            _tag: 'Authorized',
          });
          expect(io.reads).toBe(2);
        })
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it('revokes a real encrypted ACP owner when the verified runtime ledger changes', async () => {
  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  const directory = await mkdtemp(join(tmpdir(), 'acp-owner-authority-'));
  try {
    await execute(
      Effect.gen(function* () {
        const { fixture, runtime, gate, makeGate, device } = yield* executionFixture(directory, 3);
        const member = [...fixture.current.inspectState().members].find(
          ([, value]) => value.role === 'member'
        );
        if (!member) throw new Error('missing shared member');
        const sharedDevice = [...fixture.current.inspectState().devices.values()]
          .map((device) => [transportKeyHex(device), device] as const)
          .find(([, value]) => hex(value.membershipId.toBytes()) === member[0]);
        if (!sharedDevice) throw new Error('missing shared member device');
        const sharedGate = yield* makeGate(() =>
          Effect.succeed({ allowed: true, isCurrent: () => true })
        );
        expect(yield* sharedGate.authorizeExecution('workspace', sharedDevice[0])).toMatchObject({
          _tag: 'Authorized',
          principal: 'member',
        });
        expect(yield* sharedGate.authorizeOwnedExecution('workspace', sharedDevice[0])).toEqual({
          _tag: 'Denied',
          reason: 'e2ee_machine_not_owned',
        });
        const extraCustody = yield* makeNodeE2eeCustody({
          directory: join(directory, 'requester'),
          wrapper,
        });
        const requester = yield* extraCustody.prepareDevice();
        const admission = yield* prepareDeviceAdmission({
          genesis: fixture.genesis,
          membershipId: fixture.membershipId,
          signer: requester,
          encryptionPublicKey: requester.enc,
          kind: 'personal',
        });
        const admitted = yield* signLedgerRecord(
          Result.getOrThrow(
            prepareLedgerCommand(fixture.current, fixture.owner.publicKey, admission)
          ),
          fixture.owner
        );
        fixture.records.push(admitted);
        fixture.current = Result.getOrThrow(
          extendLedger(fixture.current, [admitted], {
            length: fixture.records.length,
            head: hashRecordBytes(admitted),
          })
        );
        yield* runtime.ingest(page(fixture.records));
        const requesterKey = hex(requester.publicKey.toBytes());
        const { MessageHandler } = yield* Effect.promise(
          () => import('../src/lib/message-handler')
        );
        const { MachineRuntime } = yield* Effect.promise(
          () => import('../src/lib/machine-runtime')
        );
        const { createRpcSecretRecipient } = yield* Effect.promise(
          () => import('@lody/loro-streams-rpc')
        );
        const recipient = yield* Effect.promise(() => createRpcSecretRecipient(2));
        const started = deferred<void>();
        const stopped = deferred<void>();
        let cancelled = false;
        const handler = Object.create(MessageHandler.prototype) as InstanceType<
          typeof MessageHandler
        >;
        Object.assign(handler, {
          encryptedAttachments: true,
          workspaceId: 'workspace',
          machineId: 'machine',
          acpInteractionStopping: false,
          executionService: {
            authenticateMachineAcp: async (
              request: { action: string },
              options?: { signal?: AbortSignal }
            ) => {
              if (request.action === 'cancel') {
                cancelled = true;
                stopped.resolve();
                return { success: true };
              }
              started.resolve();
              await new Promise<void>((resolve) => {
                if (options?.signal?.aborted) resolve();
                else options?.signal?.addEventListener('abort', () => resolve(), { once: true });
              });
              return { success: false };
            },
          },
        });
        const machine = Object.create(MachineRuntime.prototype) as InstanceType<
          typeof MachineRuntime
        >;
        Object.assign(machine, {
          handler,
          options: {
            handlerConfig: {
              encryptedWorkspace: true,
              workspaceId: 'workspace',
              machineId: 'machine',
              userId: 'owner',
            },
          },
        });
        const grant = yield* gate.authorizeOwnedExecution('workspace', requesterKey);
        if (grant._tag !== 'Authorized' || !grant.isCurrent) throw new Error('missing owner grant');
        const signal = AbortSignal.any([runtime.executionAuthoritySignal(), gate.authoritySignal]);
        const { makeRealtimeContentBinding } = yield* Effect.promise(
          () => import('@lody/e2ee-core/adapters/loro-streams')
        );
        const { makeEncryptedFeatureReceiver } = yield* Effect.promise(
          () => import('../src/lib/e2ee/feature-rpc')
        );
        const { RealtimeJournal } = yield* Effect.promise(
          () => import('../src/lib/e2ee/realtime-journal')
        );
        const binding = (signer: typeof requester) => (resource: string) =>
          makeRealtimeContentBinding({
            genesis: fixture.genesis,
            resource,
            signer: signer.ledgerSigner,
            ledger: runtime.executionLedger,
            readEpochKey: () => Effect.fromResult(Bytes.epochKey(new Uint8Array(32).fill(20))),
          });
        const sender = makeE2eeRpcNative({
          workspaceId: 'workspace',
          requesterDevice: requesterKey,
          originals: new E2eeRpcOriginals(join(directory, 'sender-acp.sqlite')),
          ledger: runtime.executionLedger,
          signIntent: testIntentSigner(fixture.genesis, requester),
          binding: binding(requester),
        });
        const receiver = makeE2eeRpcNative({
          workspaceId: 'workspace',
          requesterDevice: hex(device.publicKey.toBytes()),
          originals: new E2eeRpcOriginals(join(directory, 'receiver-acp.sqlite')),
          ledger: runtime.executionLedger,
          signIntent: testIntentSigner(fixture.genesis, device),
          binding: binding(device),
        });
        let delivered = deferred<{ id: string; frame: string }>();
        const journal = RealtimeJournal.create(join(directory, 'acp-feature.sqlite'), Date.now);
        const feature = yield* makeEncryptedFeatureReceiver({
          workspaceId: 'workspace',
          machineId: 'machine',
          genesis: hex(fixture.genesis.toBytes()),
          native: receiver,
          journal: () => journal,
          authorize: gate.authorizeOwnedExecution,
          authorizeRead: gate.authorizeRead,
          authoritySignal: () =>
            AbortSignal.any([runtime.executionAuthoritySignal(), gate.authoritySignal]),
          isOpen: () => true,
          client: {
            ensureJsonStream: async () => {},
            appendJson: async (_stream, frame) => {
              delivered.resolve(frame as { id: string; frame: string });
              return '1';
            },
            readJsonLive: async () => {
              throw new Error('unused');
            },
          },
          handle: (request, context) => {
            if (request.method !== 'machine/acp-interaction') throw new Error('unexpected feature');
            return machine.handleEncryptedFeatureRpc(request, context);
          },
        });
        const input = {
          requestId: '1'.repeat(32),
          request: {
            workspaceId: 'workspace',
            machineId: 'machine',
            method: 'machine/acp-interaction' as const,
            params: {
              action: 'start' as const,
              kind: 'authenticate' as const,
              configId: 'config',
              responseKey: recipient.publicKey as import('@lody/shared').RpcSecretPublicKeyV2,
            },
          },
        };
        const prepared = yield* sender.prepareFeature(input);
        yield* feature({ id: prepared.requestId, frame: prepared.frameHex });
        const envelope = yield* Effect.promise(() => delivered.promise);
        const response = yield* sender.acceptFeatureResponse(input, envelope.frame);
        expect(response).toMatchObject({ ok: true, result: { state: 'running' } });
        delivered = deferred<{ id: string; frame: string }>();
        const activation = {
          requestId: '3'.repeat(32),
          request: {
            workspaceId: 'workspace',
            machineId: 'machine',
            method: 'machine/acp-interaction' as const,
            params: { action: 'activate' as const, interactionRequestId: input.requestId },
          },
        };
        const activationFrame = yield* sender.prepareFeature(activation);
        yield* feature({ id: activationFrame.requestId, frame: activationFrame.frameHex });
        const activationEnvelope = yield* Effect.promise(() => delivered.promise);
        expect(
          yield* sender.acceptFeatureResponse(activation, activationEnvelope.frame)
        ).toMatchObject({ ok: true });
        yield* Effect.promise(() => started.promise);
        // A signed removal enters through the real runtime and aborts the captured watcher.
        const revocation = yield* signLedgerRecord(
          Result.getOrThrow(
            prepareLedgerCommand(fixture.current, fixture.owner.publicKey, {
              _tag: 'RevokeDevice',
              target: requester.publicKey,
            })
          ),
          fixture.owner
        );
        fixture.records.push(revocation);
        yield* runtime.ingest(page(fixture.records));
        yield* Effect.promise(() => stopped.promise);
        expect(signal.aborted).toBe(true);
        expect(cancelled).toBe(true);
        const hidden = yield* Effect.promise(() =>
          handler
            .handleEncryptedAcpInteraction(
              {
                workspaceId: 'workspace',
                machineId: 'machine',
                method: 'machine/acp-interaction',
                params: { action: 'poll', interactionRequestId: '1'.repeat(32) },
              },
              {
                requestId: '2'.repeat(32),
                requesterDevice: requesterKey,
                expiresAt: Date.now() + 60_000,
                signal: new AbortController().signal,
                authority: { isCurrent: grant.isCurrent, signal },
              }
            )
            .catch((error: Error) => error.message)
        );
        expect(hidden).toBe('e2ee_feature_unavailable');
        const internals = handler as unknown as {
          acpInteractionOwner?: Promise<{ close(): Promise<void> }>;
        };
        yield* Effect.promise(async () => {
          await (await internals.acpInteractionOwner)?.close();
        });
      })
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// The response stream can yield after the body has been sealed. No earlier
// authorization, including a cached response, may bypass the final actual-target check.
it.each([false, true])(
  'drops a history reply when assigned access changes during stream creation (cached=%s)',
  async (cached) => {
    const { makeEncryptedFeatureReceiver } = await import('../src/lib/e2ee/feature-rpc');
    const created = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const refused = Promise.withResolvers<void>();
    let owner = 'reader';
    const sent: unknown[] = [];
    await execute(
      Effect.gen(function* () {
        const opened = {
          requestId: 'history-proof',
          requesterDevice: 'reader-device',
          expiresAt: Date.now() + 60_000,
          input: {
            request: {
              method: 'session/history-read',
              workspaceId: 'workspace',
              machineId: 'machine',
              params: { sessionId: 'root', query: { kind: 'count' } },
            },
          },
        };
        const native = {
          openFeature: () => Effect.succeed(opened),
          retainFeatureRequest: () => Effect.void,
          readFeatureResponse: () => Effect.succeed(cached ? [Uint8Array.of(1)] : []),
          sealFeatureResult: () => Effect.succeed([Uint8Array.of(1)]),
          verifyFeatureRequest: () => Effect.void,
          responseStream: () => 'response',
        } as unknown as ReturnType<typeof makeE2eeRpcNative>;
        const feature = yield* makeEncryptedFeatureReceiver({
          workspaceId: 'workspace',
          machineId: 'machine',
          genesis: 'genesis',
          native,
          journal: () => {
            throw new Error('history must not open the execution journal');
          },
          authorize: () => Effect.succeed({ _tag: 'Denied', reason: 'not-authorized' }),
          authorizeRead: () => Effect.succeed({ _tag: 'Denied', reason: 'not-authorized' }),
          authorizeHistoryRead: () =>
            Effect.sync(() => {
              if (owner !== 'reader') {
                refused.resolve();
                return { _tag: 'Denied' as const, reason: 'not-authorized' as const };
              }
              return { _tag: 'Authorized' as const, isCurrent: () => true };
            }),
          authoritySignal: () => new AbortController().signal,
          isOpen: () => true,
          handle: async () => ({ ok: true, result: { count: 123 } }),
          client: {
            ensureJsonStream: async () => {
              created.resolve();
              await resume.promise;
            },
            appendJson: async (_stream, value) => {
              sent.push(value);
              return '1';
            },
            readJsonLive: async () => {
              throw new Error('unused');
            },
          },
        });
        yield* feature({ id: opened.requestId, frame: 'synthetic' });
        yield* Effect.promise(() => created.promise);
        owner = 'other-owner';
        resume.resolve();
        yield* Effect.promise(() => refused.promise);
      })
    );
    expect(sent).toEqual([]);
  }
);

it.each(
  (['streams', 'iroh'] as const).flatMap((route) =>
    (['team', 'individual', 'private'] as const).map((audience) => ({ route, audience }))
  )
)(
  'uses the same expiring session-read admission for history ($route, $audience)',
  async ({ route, audience }) => {
    const { makeEncryptedFeatureReceiver, makeEncryptedFeatureAuthorization } =
      await import('../src/lib/e2ee/feature-rpc');
    const { E2eeFeatureInputSchema } = await import('@lody/shared/e2ee-rpc');
    const directory = await mkdtemp(join(tmpdir(), 'backend-neutral-history-'));
    const outcome = Promise.withResolvers<'published' | 'denied'>();
    const replies: unknown[] = [];
    const bodies: unknown[] = [];
    try {
      await execute(
        Effect.gen(function* () {
          const { fixture, runtime, makeGate } = yield* executionFixture(directory, 3, true);
          const member = [...fixture.current.inspectState().members].find(
            ([, entry]) => entry.role === 'member'
          );
          if (!member) throw new Error('missing member');
          const requester = [...fixture.current.inspectState().devices.values()]
            .map((device) => [transportKeyHex(device), device] as const)
            .find(([, device]) => hex(device.membershipId.toBytes()) === member[0]);
          if (!requester) throw new Error('missing requester');
          const sessions = [
            {
              sessionId: 'roost-root',
              audience:
                audience === 'team'
                  ? ('team' as const)
                  : { userId: audience === 'private' ? 'acct' : 'reader' },
              level: 'read' as const,
            },
          ];
          const gate = yield* makeGate(undefined, undefined, (reader, session) =>
            authorizeCliE2eeSessionTarget(
              {
                runtime,
                sourceDevice: hex(fixture.owner.publicKey.toBytes()),
                readPolicy: () =>
                  Effect.succeed({
                    machineId: 'machine',
                    sharedWithTeam: false,
                    projects: [],
                    sessions,
                    canManage: false,
                  } as import('@lody/platform').E2eeMachineSharingView),
              },
              {
                machineId: 'machine',
                rootSessionId: session,
                requesterUserId: reader === requester[0] ? 'reader' : 'other',
              }
            ).pipe(Effect.map((allowed) => ({ allowed, isCurrent: () => true })))
          );
          // This is the same wire method the Roost adapter uses, without a storage-kind flag.
          const input = E2eeFeatureInputSchema.parse({
            requestId: 'a'.repeat(32),
            request: {
              workspaceId: 'workspace',
              machineId: 'machine',
              method: 'session/history-read',
              params: { sessionId: 'roost-root', query: { kind: 'count' } },
            },
          });
          const opened = {
            requestId: input.requestId,
            requesterDevice: requester[0],
            expiresAt: Date.now() + 60_000,
            input,
          };
          const native = {
            openFeature: () => Effect.succeed(opened),
            retainFeatureRequest: () => Effect.void,
            readFeatureResponse: () => Effect.succeed([]),
            sealFeatureResult: (_machine: unknown, _opened: unknown, result: unknown) =>
              Effect.sync(() => {
                replies.push(result);
                return [new Uint8Array(143).fill(1)];
              }),
            verifyFeatureRequest: () => Effect.void,
            responseStream: () => 'history-response',
          } as unknown as ReturnType<typeof makeE2eeRpcNative>;
          const feature = yield* makeEncryptedFeatureReceiver({
            workspaceId: 'workspace',
            machineId: 'machine',
            genesis: 'genesis',
            native,
            journal: () => {
              throw new Error('history must not enter the execution journal');
            },
            ...makeEncryptedFeatureAuthorization({
              authorization: {
                ...gate,
                authorizeSessionRead: (workspace, device, session, owner) =>
                  gate.authorizeSessionRead(workspace, device, session, owner).pipe(
                    Effect.tap((verdict) =>
                      Effect.sync(() => {
                        if (verdict._tag === 'Denied') outcome.resolve('denied');
                      })
                    )
                  ),
              },
              executionAuthoritySignal: () => new AbortController().signal,
              resolveHistoryTarget: async () => ({ rootSessionId: 'roost-root' }),
            }),
            isOpen: () => true,
            handle: async (request, context) => {
              if (request.method !== 'session/history-read' || !context.authority?.isCurrent())
                throw new Error('missing exact-session authority');
              const result = { backend: 'roost', count: 7 };
              bodies.push(result);
              return { ok: true, result };
            },
            client:
              route === 'streams'
                ? {
                    ensureJsonStream: async () => {},
                    appendJson: async () => {
                      outcome.resolve('published');
                      return '1';
                    },
                    readJsonLive: async () => {
                      throw new Error('unused');
                    },
                  }
                : undefined,
          });
          const delivered: Uint8Array[] = [];
          yield* feature(
            { id: input.requestId, frame: 'synthetic' },
            route === 'iroh'
              ? {
                  deliver: async (_id, frame) => {
                    delivered.push(frame);
                    outcome.resolve('published');
                  },
                  end: async () => {
                    outcome.resolve('denied');
                  },
                }
              : undefined
          );
          expect(yield* Effect.promise(() => outcome.promise)).toBe(
            audience === 'private' ? 'denied' : 'published'
          );
          if (route === 'iroh')
            expect(delivered).toEqual(audience === 'private' ? [] : [new Uint8Array(143).fill(1)]);
        })
      );
      if (audience === 'private') expect(bodies).toEqual([]);
      else expect(bodies).toEqual([{ backend: 'roost', count: 7 }]);
      if (audience === 'team' || audience === 'individual')
        expect(replies).toEqual([{ ok: true, result: { backend: 'roost', count: 7 } }]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.each(
  (['ios-simulator', 'android-emulator'] as const).flatMap((platform) =>
    (['allowed', 'denied', 'revoked', 'foreign-user', 'withdrawn-during-control'] as const).map(
      (access) => ({
        platform,
        access,
      })
    )
  )
)('uses signed remote $platform preview authority ($access)', async ({ platform, access }) => {
  const { encryptedRpcFixture } =
    await import('../../../packages/loro-streams-rpc/tests/fixtures/e2ee-native-fixture');
  const { makeEncryptedFeatureReceiver } = await import('../src/lib/e2ee/feature-rpc');
  const { RealtimeJournal } = await import('../src/lib/e2ee/realtime-journal');
  const { MessageHandler } = await import('../src/lib/message-handler');
  const { MachineRuntime } = await import('../src/lib/machine-runtime');
  const f = encryptedRpcFixture();
  const authority = new AbortController();
  let current = true;
  const modes: boolean[] = [];
  const frames: string[] = [];
  const complete = Promise.withResolvers<void>();
  const control = async (_params: unknown, remote: boolean, authorize: () => Promise<unknown>) => {
    await authorize();
    modes.push(remote);
    if (access === 'withdrawn-during-control') current = false;
    return {
      type: `${platform}/control_response`,
      sessionId: f.input.sessionId,
      success: true,
      preview: {
        operationId: 'operation',
        ...(platform === 'ios-simulator'
          ? { udid: '00000000-0000-4000-8000-000000000001' }
          : { id: 'Pixel_A' }),
        phase: 'ready',
        transport: 'remote',
        viewerUrl: 'https://preview.example.test/viewer#synthetic',
      },
    };
  };
  const handler = Object.create(MessageHandler.prototype) as InstanceType<typeof MessageHandler>;
  Object.assign(handler, { iosSimulatorService: { control }, androidEmulatorService: { control } });
  const machine = Object.create(MachineRuntime.prototype) as InstanceType<typeof MachineRuntime>;
  Object.assign(machine, {
    handler,
    options: {
      handlerConfig: {
        encryptedWorkspace: true,
        workspaceId: f.workspaceId,
        machineId: f.machineId,
        userId: 'owner',
      },
    },
  });
  const input = {
    requestId: 'c'.repeat(32),
    request: {
      workspaceId: f.workspaceId,
      machineId: f.machineId,
      method: `${platform}/control`,
      params: {
        sessionId: f.input.sessionId,
        requestedByUserId: access === 'foreign-user' ? 'other-account' : 'owner',
        command: { action: 'status' },
      },
    },
  };
  const { E2eeFeatureInputSchema } = await import('@lody/shared/e2ee-rpc');
  const parsed = E2eeFeatureInputSchema.parse(input);
  const journal = RealtimeJournal.create(join(f.directory, 'preview-execution.sqlite'), Date.now);
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const prepared = yield* f.sender.prepareFeature(parsed);
          if (access === 'revoked') authority.abort();
          const feature = yield* makeEncryptedFeatureReceiver({
            workspaceId: f.workspaceId,
            machineId: f.machineId,
            genesis: Buffer.from(f.ledger.context.genesis.toBytes()).toString('hex'),
            native: f.receiver,
            journal: () => journal,
            authorize: () =>
              Effect.succeed(
                access === 'denied'
                  ? { _tag: 'Denied' as const, reason: 'not-authorized' as const }
                  : { _tag: 'Authorized' as const, isCurrent: () => current }
              ),
            authorizeRead: () =>
              Effect.succeed({ _tag: 'Denied' as const, reason: 'not-authorized' as const }),
            authoritySignal: () => authority.signal,
            isOpen: () => true,
            handle: (request, context) => machine.handleEncryptedFeatureRpc(request, context),
          });
          yield* feature(
            { id: prepared.requestId, frame: prepared.frameHex },
            {
              deliver: async (_id, frame) => {
                frames.push(Buffer.from(frame).toString('hex'));
              },
              end: async () => {
                complete.resolve();
              },
            }
          );
          yield* Effect.promise(() => complete.promise);
          if (access === 'allowed') {
            expect(modes).toEqual([true]);
            expect(frames).toHaveLength(1);
            expect(yield* f.sender.acceptFeatureResponse(parsed, frames[0]!)).toMatchObject({
              ok: true,
              result: {
                preview: {
                  transport: 'remote',
                  viewerUrl: 'https://preview.example.test/viewer#synthetic',
                },
              },
            });
          } else {
            expect(frames).toEqual([]);
            expect(modes).toEqual(access === 'withdrawn-during-control' ? [true] : []);
          }
        })
      )
    );
  } finally {
    journal.retryCleanup();
    f.close();
  }
});

describe('encrypted Inbox result continuation authority', () => {
  const selfDevice = 'cc'.repeat(32);
  const ownerDevice = 'aa'.repeat(32);
  const memberDevice = 'bb'.repeat(32);
  const memberRequester = 'e2ee-member:member-crypto';
  type Original =
    | import('../src/lib/e2ee/agent-execution').VerifiedExecutionOriginal
    | { state: 'pending-evidence' }
    | { state: 'refused'; reason: 'e2ee_signature_invalid' };
  type Grant = import('../src/lib/e2ee/agent-execution').ExecutionAuthorization;
  const continuationGate = (directory: string, rows: Map<string, Original>) => {
    const grants = new Map<string, Grant>([
      [ownerDevice, { _tag: 'Authorized', principal: 'owner' }],
      [memberDevice, { _tag: 'Authorized' }],
    ]);
    const gate = makeEncryptedAgentExecution({
      machineUserId: 'synthetic-machine-account',
      genesis: '11'.repeat(32),
      workspaceId: 'workspace',
      targetMachineId: 'machine',
      journal: lazyExecutionJournal(join(directory, 'execution.sqlite'), () => 0),
      selfDevice,
      resolveVerifiedOriginal: (intent) => Effect.sync(() => rows.get(intent.userTurnId)),
      authorizeExecution: (_workspaceId, device) =>
        Effect.sync(() => grants.get(device) ?? { _tag: 'Denied', reason: 'not-authorized' }),
      ledgerIdentity: {
        ownsDevice: (device) => Effect.succeed(device === ownerDevice),
        memberDevice: () => Effect.succeed(memberDevice),
      },
    });
    return { gate, grants };
  };
  const continuation = (inputId: string, sourceTurnIds: string[], requesterUserId: string) => ({
    workspaceId: 'workspace',
    sessionId: 'requester',
    inputId,
    requesterUserId,
    sourceTurnIds,
  });
  const withDirectory = (body: (directory: string) => Effect.Effect<void, unknown>) =>
    Effect.scoped(
      Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), 'inbox-continuation-'))),
        (path) => Effect.promise(() => rm(path, { recursive: true, force: true }))
      ).pipe(Effect.flatMap(body))
    );

  effectIt.effect('runs Owner continuations, including derived roots, without a start budget', () =>
    withDirectory((directory) =>
      Effect.gen(function* () {
        const { gate } = continuationGate(
          directory,
          new Map<string, Original>([
            ['owner-root', { requesterDevice: ownerDevice, requesterCryptoUserId: 'owner-crypto' }],
            [
              'owner-child',
              {
                requesterDevice: selfDevice,
                requesterCryptoUserId: 'machine-crypto',
                machineAuthored: true,
                derivedFrom: { sessionId: 'requester', userTurnId: 'owner-root' },
              },
            ],
          ])
        );
        for (let n = 0; n < 25; n++)
          expect(
            yield* gate.claimContinuation(
              continuation(`inbox:${n}`, ['owner-root', 'owner-child'], 'synthetic-machine-account')
            )
          ).toMatchObject({ state: 'claimed', principal: 'owner' });
        expect(
          (yield* gate.claimContinuation(
            continuation('inbox:0', ['owner-root'], 'synthetic-machine-account')
          )).state
        ).toBe('uncertain');
      })
    )
  );

  effectIt.effect(
    'runs a shared member continuation as that member, within its root budget, until revoked',
    () =>
      withDirectory((directory) =>
        Effect.gen(function* () {
          const { gate } = continuationGate(
            directory,
            new Map<string, Original>([
              [
                'member-root',
                { requesterDevice: memberDevice, requesterCryptoUserId: 'member-crypto' },
              ],
            ])
          );
          expect(
            yield* gate.claimContinuation(continuation('inbox:0', ['member-root'], memberRequester))
          ).toMatchObject({
            state: 'claimed',
            principal: 'derived',
            origin: { requesterDevice: memberDevice },
          });
          expect(
            (yield* gate.claimContinuation(
              continuation('inbox:borrowed', ['member-root'], 'synthetic-machine-account')
            )).state
          ).toBe('denied');
          for (let n = 1; n < 20; n++)
            expect(
              (yield* gate.claimContinuation(
                continuation(`inbox:${n}`, ['member-root'], memberRequester)
              )).state
            ).toBe('claimed');
          expect(
            (yield* gate.claimContinuation(
              continuation('inbox:over-budget', ['member-root'], memberRequester)
            )).state
          ).toBe('denied');

          const revoked = continuationGate(
            directory,
            new Map<string, Original>([
              [
                'second-root',
                { requesterDevice: memberDevice, requesterCryptoUserId: 'member-crypto' },
              ],
            ])
          );
          expect(
            (yield* revoked.gate.claimContinuation(
              continuation('inbox:before-revoke', ['second-root'], memberRequester)
            )).state
          ).toBe('claimed');
          revoked.grants.set(memberDevice, { _tag: 'Denied', reason: 'not-authorized' });
          expect(
            yield* revoked.gate.claimContinuation(
              continuation('inbox:after-revoke', ['second-root'], memberRequester)
            )
          ).toEqual({ state: 'denied', reason: 'e2ee_sender_not_authorized' });
        })
      )
  );

  effectIt.effect('names refused sources of a mixed batch without claiming it', () =>
    withDirectory((directory) =>
      Effect.gen(function* () {
        const { gate } = continuationGate(
          directory,
          new Map<string, Original>([
            [
              'member-root',
              { requesterDevice: memberDevice, requesterCryptoUserId: 'member-crypto' },
            ],
            ['tampered', { state: 'refused', reason: 'e2ee_signature_invalid' }],
            [
              'other-person',
              { requesterDevice: ownerDevice, requesterCryptoUserId: 'owner-crypto' },
            ],
          ])
        );
        expect(
          yield* gate.claimContinuation(
            continuation(
              'inbox:mixed',
              ['member-root', 'tampered', 'other-person'],
              memberRequester
            )
          )
        ).toEqual({ state: 'partial', denied: ['tampered', 'other-person'] });
        expect(
          (yield* gate.claimContinuation(
            continuation('inbox:mixed', ['member-root'], memberRequester)
          )).state
        ).toBe('claimed');
        expect(
          yield* gate.claimContinuation(
            continuation('inbox:refused', ['tampered'], memberRequester)
          )
        ).toEqual({ state: 'denied', reason: 'e2ee_signature_invalid' });
      })
    )
  );

  effectIt.effect('waits for unavailable evidence instead of refusing any part', () =>
    withDirectory((directory) =>
      Effect.gen(function* () {
        const rows = new Map<string, Original>([
          ['owner-root', { requesterDevice: ownerDevice, requesterCryptoUserId: 'owner-crypto' }],
          ['unsynced', { state: 'pending-evidence' }],
          ['tampered', { state: 'refused', reason: 'e2ee_signature_invalid' }],
        ]);
        const { gate, grants } = continuationGate(directory, rows);
        const owner = 'synthetic-machine-account';
        expect(
          (yield* gate.claimContinuation(
            continuation('inbox:wait', ['owner-root', 'unsynced', 'tampered'], owner)
          )).state
        ).toBe('pending-evidence');
        grants.set(ownerDevice, { _tag: 'Denied', reason: 'unavailable' });
        expect(
          (yield* gate.claimContinuation(continuation('inbox:ledger', ['owner-root'], owner))).state
        ).toBe('pending-evidence');
        grants.set(ownerDevice, { _tag: 'Authorized', principal: 'owner' });
        expect(
          (yield* gate.claimContinuation(continuation('inbox:ledger', ['owner-root'], owner))).state
        ).toBe('claimed');
      })
    )
  );
});

describe('5E fork claims and owner resolution (formats-v1 §8.2, §15.1)', () => {
  const withDirectory = <A, E>(body: (directory: string) => Effect.Effect<A, E>) =>
    Effect.scoped(
      Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), 'lody-cli-e2ee-fork-'))),
        (path) => Effect.promise(() => rm(path, { recursive: true, force: true }))
      ).pipe(Effect.flatMap(body))
    );

  effectIt.effect(
    'catches up behind claims, halts only on owner-membership conflicts, verifies §8.2 history, and resolves per-tuple idempotently',
    () =>
      withDirectory((directory) =>
        Effect.gen(function* () {
          const { fixture, runtime, io, device } = yield* executionFixture(directory);
          const forkJournal = lazyExecutionJournal(
            join(directory, 'fork-claims.sqlite'),
            () => io.wall
          );
          let haltCallbacks = 0;
          const baseClock = yield* Clock.Clock;
          const clock: Clock.Clock = {
            currentTimeMillisUnsafe: () => io.wall,
            currentTimeMillis: Effect.sync(() => io.wall),
            currentTimeNanosUnsafe: () => BigInt(io.wall) * 1_000_000n,
            currentTimeNanos: Effect.sync(() => BigInt(io.wall) * 1_000_000n),
            monotonicTimeNanosUnsafe: () => BigInt(io.monotonic) * 1_000_000n,
            monotonicTimeNanos: Effect.sync(() => BigInt(io.monotonic) * 1_000_000n),
            sleep: (duration) => baseClock.sleep(duration),
          };
          const auth = yield* makeCliE2eeExecutionAuthorization({
            workspaceId: 'workspace',
            credential: fixture.credential,
            runtime,
            forkJournal,
            onForkHalt: () => {
              haltCallbacks += 1;
            },
            cloud: {
              getHistory: async (input) => {
                io.reads += 1;
                if (io.offline) throw new Error('synthetic offline');
                return io.respond(input);
              },
            },
          }).pipe(Effect.provideService(Clock.Clock, clock));

          const memberCustody = yield* makeNodeE2eeCustody({
            directory: join(directory, 'member'),
            wrapper,
          });
          const otherMember = yield* memberCustody.prepareDevice();
          const joinReq = yield* prepareJoinRequest({
            genesis: fixture.genesis,
            requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(71))),
            userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(72))),
            encryptionPublicKey: otherMember.enc,
            expiresAt: null,
            signer: otherMember,
          });
          const admitMemberRecord = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(fixture.current, fixture.owner.publicKey, {
                _tag: 'AdmitMember',
                membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(73))),
                request: joinReq,
              })
            ),
            fixture.owner
          );
          const nextPosition = fixture.records.length;
          fixture.records.push(admitMemberRecord);
          fixture.current = Result.getOrThrow(
            extendLedger(fixture.current, [admitMemberRecord], {
              length: fixture.records.length,
              head: hashRecordBytes(admitMemberRecord),
            })
          );
          const headAtNext = hashRecordBytes(admitMemberRecord);
          io.respond = async () => page(fixture.records, nextPosition);

          expect(
            yield* auth.checkLedgerClaim({
              signerDeviceId: Result.getOrThrow(Bytes.deviceId(fixture.owner.deviceId)),
              ledgerPosition: nextPosition,
              ledgerHead: headAtNext,
              evidence: Uint8Array.of(1),
            })
          ).toEqual({ status: 'match' });

          io.respond = async () => page(fixture.records, fixture.records.length);

          expect(yield* runtime.resolveVerifiedHistoricalHash(0)).toEqual({
            status: 'verified',
            hash: hashRecordBytes(fixture.records[0]!),
          });
          expect(yield* runtime.resolveVerifiedHistoricalHash(999)).toEqual({
            status: 'missing',
          });

          const fakeHeadMember = Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(0xb1)));
          expect(
            yield* auth.checkLedgerClaim({
              signerDeviceId: Result.getOrThrow(Bytes.deviceId(otherMember.deviceId)),
              ledgerPosition: nextPosition,
              ledgerHead: fakeHeadMember,
              evidence: Uint8Array.of(2, 1),
            })
          ).toEqual({ status: 'conflict', ownerMembership: false, halted: false });
          expect(haltCallbacks).toBe(0);
          const ownerGrantBeforeHalt = yield* auth.authorizeExecution(
            'workspace',
            hex(fixture.owner.publicKey.toBytes())
          );
          expect(ownerGrantBeforeHalt._tag).toBe('Authorized');

          const fakeHeadA = Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(0xc1)));
          const fakeHeadB = Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(0xc2)));
          const ownerDeviceId = Result.getOrThrow(Bytes.deviceId(fixture.owner.deviceId));
          const machineDeviceId = Result.getOrThrow(Bytes.deviceId(device.deviceId));

          expect(
            yield* auth.checkLedgerClaim({
              signerDeviceId: ownerDeviceId,
              ledgerPosition: 0,
              ledgerHead: fakeHeadA,
              evidence: Uint8Array.of(3, 1),
            })
          ).toEqual({ status: 'conflict', ownerMembership: true, halted: true });
          expect(haltCallbacks).toBe(1);
          if (ownerGrantBeforeHalt._tag === 'Authorized') {
            expect(ownerGrantBeforeHalt.isCurrent?.()).toBe(false);
          }

          expect(
            yield* auth.checkLedgerClaim({
              signerDeviceId: ownerDeviceId,
              ledgerPosition: nextPosition,
              ledgerHead: fakeHeadB,
              evidence: Uint8Array.of(3, 2),
            })
          ).toEqual({ status: 'conflict', ownerMembership: true, halted: true });

          expect(
            yield* auth.authorizeExecution('workspace', hex(fixture.owner.publicKey.toBytes()))
          ).toEqual({ _tag: 'Denied', reason: 'e2ee_fork_halted' });

          const wrongSignerEnv = yield* signForkClaimResolution({
            workspaceId: 'workspace',
            genesis: fixture.genesis,
            targetMachineDeviceId: machineDeviceId,
            conflictSignerDeviceId: ownerDeviceId,
            conflictPosition: 0,
            localHead: hashRecordBytes(fixture.records[0]!),
            claimedHead: fakeHeadA,
            requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(1))),
            signer: otherMember.ledgerSigner,
          });
          expect(yield* auth.applyForkClaimResolution(wrongSignerEnv)).toEqual({
            _tag: 'Rejected',
            reason: 'not-authorized',
          });

          const machineSignerEnv = yield* signForkClaimResolution({
            workspaceId: 'workspace',
            genesis: fixture.genesis,
            targetMachineDeviceId: machineDeviceId,
            conflictSignerDeviceId: ownerDeviceId,
            conflictPosition: 0,
            localHead: hashRecordBytes(fixture.records[0]!),
            claimedHead: fakeHeadA,
            requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(2))),
            signer: device.ledgerSigner,
          });
          expect(yield* auth.applyForkClaimResolution(machineSignerEnv)).toEqual({
            _tag: 'Rejected',
            reason: 'not-authorized',
          });

          const wrongWorkspaceEnv = yield* signForkClaimResolution({
            workspaceId: 'other-workspace',
            genesis: fixture.genesis,
            targetMachineDeviceId: machineDeviceId,
            conflictSignerDeviceId: ownerDeviceId,
            conflictPosition: 0,
            localHead: hashRecordBytes(fixture.records[0]!),
            claimedHead: fakeHeadA,
            requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(3))),
            signer: fixture.owner.ledgerSigner,
          });
          expect(yield* auth.applyForkClaimResolution(wrongWorkspaceEnv)).toEqual({
            _tag: 'Rejected',
            reason: 'target-mismatch',
          });

          const bomWorkspaceEnv = yield* signForkClaimResolution({
            workspaceId: '\uFEFFworkspace',
            genesis: fixture.genesis,
            targetMachineDeviceId: machineDeviceId,
            conflictSignerDeviceId: ownerDeviceId,
            conflictPosition: 0,
            localHead: hashRecordBytes(fixture.records[0]!),
            claimedHead: fakeHeadA,
            requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(33))),
            signer: fixture.owner.ledgerSigner,
          });
          expect(yield* auth.applyForkClaimResolution(bomWorkspaceEnv)).toEqual({
            _tag: 'Rejected',
            reason: 'target-mismatch',
          });

          const resolveA = yield* signForkClaimResolution({
            workspaceId: 'workspace',
            genesis: fixture.genesis,
            targetMachineDeviceId: machineDeviceId,
            conflictSignerDeviceId: ownerDeviceId,
            conflictPosition: 0,
            localHead: hashRecordBytes(fixture.records[0]!),
            claimedHead: fakeHeadA,
            requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(4))),
            signer: fixture.owner.ledgerSigner,
          });
          io.offline = true;
          expect(yield* auth.applyForkClaimResolution(resolveA)).toEqual({
            _tag: 'Rejected',
            reason: 'unavailable',
          });
          io.offline = false;

          expect(yield* auth.applyForkClaimResolution(resolveA)).toEqual({
            _tag: 'Applied',
            outcome: 'resolved',
            pendingOwnerConflicts: 1,
            resumed: false,
          });
          expect(
            yield* auth.authorizeExecution('workspace', hex(fixture.owner.publicKey.toBytes()))
          ).toEqual({ _tag: 'Denied', reason: 'e2ee_fork_halted' });

          expect(yield* auth.applyForkClaimResolution(resolveA)).toEqual({
            _tag: 'Applied',
            outcome: 'already-resolved',
            pendingOwnerConflicts: 1,
            resumed: false,
          });

          const resolveB = yield* signForkClaimResolution({
            workspaceId: 'workspace',
            genesis: fixture.genesis,
            targetMachineDeviceId: machineDeviceId,
            conflictSignerDeviceId: ownerDeviceId,
            conflictPosition: nextPosition,
            localHead: headAtNext,
            claimedHead: fakeHeadB,
            requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(5))),
            signer: fixture.owner.ledgerSigner,
          });
          expect(yield* auth.applyForkClaimResolution(resolveB)).toEqual({
            _tag: 'Applied',
            outcome: 'resolved',
            pendingOwnerConflicts: 0,
            resumed: true,
          });
          expect(yield* auth.applyForkClaimResolution(resolveB)).toEqual({
            _tag: 'Applied',
            outcome: 'already-resolved',
            pendingOwnerConflicts: 0,
            resumed: false,
          });
          const unknownConflictEnv = yield* signForkClaimResolution({
            workspaceId: 'workspace',
            genesis: fixture.genesis,
            targetMachineDeviceId: machineDeviceId,
            conflictSignerDeviceId: ownerDeviceId,
            conflictPosition: 0,
            localHead: hashRecordBytes(fixture.records[0]!),
            claimedHead: Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(0xdf))),
            requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(6))),
            signer: fixture.owner.ledgerSigner,
          });
          expect(yield* auth.applyForkClaimResolution(unknownConflictEnv)).toEqual({
            _tag: 'Applied',
            outcome: 'not-found',
            pendingOwnerConflicts: 0,
            resumed: false,
          });
          expect(
            (yield* auth.authorizeExecution('workspace', hex(fixture.owner.publicKey.toBytes())))
              ._tag
          ).toBe('Authorized');

          expect(
            yield* auth.checkLedgerClaim({
              signerDeviceId: ownerDeviceId,
              ledgerPosition: 0,
              ledgerHead: fakeHeadA,
              evidence: Uint8Array.of(3, 1),
            })
          ).toEqual({ status: 'conflict', ownerMembership: true, halted: false });
          expect(
            (yield* auth.authorizeExecution('workspace', hex(fixture.owner.publicKey.toBytes())))
              ._tag
          ).toBe('Authorized');
        })
      )
  );

  effectIt.effect(
    'refuses to halt on a revoked owner device claim and checks schedule execution authority before checking ledger claims',
    () =>
      withDirectory((directory) =>
        Effect.gen(function* () {
          const { fixture, runtime, io } = yield* executionFixture(directory);
          const forkJournal = lazyExecutionJournal(
            join(directory, 'fork-claims-revoked.sqlite'),
            () => io.wall
          );
          const secondCustody = yield* makeNodeE2eeCustody({
            directory: join(directory, 'second-owner'),
            wrapper,
          });
          const secondOwner = yield* secondCustody.prepareDevice();
          const secondAdmission = yield* prepareDeviceAdmission({
            genesis: fixture.genesis,
            membershipId: fixture.membershipId,
            signer: secondOwner,
            encryptionPublicKey: secondOwner.enc,
            kind: 'personal',
          });
          const admitSecond = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(fixture.current, fixture.owner.publicKey, secondAdmission)
            ),
            fixture.owner
          );
          const admitStart = fixture.records.length;
          fixture.records.push(admitSecond);
          fixture.current = Result.getOrThrow(
            extendLedger(fixture.current, [admitSecond], {
              length: fixture.records.length,
              head: hashRecordBytes(admitSecond),
            })
          );
          yield* runtime.ingest(page(fixture.records, admitStart));
          const revokeSecond = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(fixture.current, fixture.owner.publicKey, {
                _tag: 'RevokeDevice',
                target: Result.getOrThrow(Bytes.deviceId(secondOwner.deviceId)),
              })
            ),
            fixture.owner
          );
          const revokeStart = fixture.records.length;
          fixture.records.push(revokeSecond);
          fixture.current = Result.getOrThrow(
            extendLedger(fixture.current, [revokeSecond], {
              length: fixture.records.length,
              head: hashRecordBytes(revokeSecond),
            })
          );
          io.respond = async () => page(fixture.records, revokeStart);

          const baseClock = yield* Clock.Clock;
          const clock: Clock.Clock = {
            currentTimeMillisUnsafe: () => io.wall,
            currentTimeMillis: Effect.sync(() => io.wall),
            currentTimeNanosUnsafe: () => BigInt(io.wall) * 1_000_000n,
            currentTimeNanos: Effect.sync(() => BigInt(io.wall) * 1_000_000n),
            monotonicTimeNanosUnsafe: () => BigInt(io.monotonic) * 1_000_000n,
            monotonicTimeNanos: Effect.sync(() => BigInt(io.monotonic) * 1_000_000n),
            sleep: (duration) => baseClock.sleep(duration),
          };
          let halts = 0;
          const auth = yield* makeCliE2eeExecutionAuthorization({
            workspaceId: 'workspace',
            credential: fixture.credential,
            runtime,
            forkJournal,
            onForkHalt: () => {
              halts += 1;
            },
            cloud: {
              getHistory: async (input) => io.respond(input),
            },
          }).pipe(Effect.provideService(Clock.Clock, clock));

          const res = yield* auth.checkLedgerClaim({
            signerDeviceId: Result.getOrThrow(Bytes.deviceId(secondOwner.deviceId)),
            ledgerPosition: 0,
            ledgerHead: Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(0xee))),
            evidence: Uint8Array.of(9, 9),
          });
          expect(res).toEqual({ status: 'conflict', ownerMembership: false, halted: false });
          expect(halts).toBe(0);
          expect(
            forkJournal().hasPendingOwnerForkConflict({
              workspaceId: 'workspace',
              genesis: hex(fixture.genesis.toBytes()),
            })
          ).toBe(false);
          io.respond = async () => page(fixture.records, fixture.records.length);
          expect(
            (yield* auth.authorizeExecution('workspace', hex(fixture.owner.publicKey.toBytes())))
              ._tag
          ).toBe('Authorized');

          const repo = yield* Effect.acquireRelease(
            Effect.promise(() => LoroRepo.create({})),
            (ownedRepo) => Effect.promise(() => ownedRepo.destroy())
          );
          const scheduleRepository = new ScheduleRepository(repo, 'workspace' as WorkspaceId, {
            protectedContent: true,
            signDeclaration: testDeclarationSigner(fixture.genesis, 'workspace', fixture.owner),
          });
          const created = yield* Effect.promise(() =>
            scheduleRepository.save({
              scheduleId: 'check-authority-first',
              actorId: 'display-owner',
              now: 0,
              activationId: 'activation',
              activityId: 'create',
              create: true,
              draft: {
                title: 'Check authority first',
                prompt: 'Synthetic schedule',
                machineId: 'machine',
                project: {
                  kind: 'local' as const,
                  localProjectId: 'proj-1' as import('@lody/shared').LocalProjectId,
                },
                trigger: { kind: 'once', at: '1970-01-01T00:01:00.000Z' },
                misfirePolicy: { kind: 'run_once' },
                overlapPolicy: 'queue_one',
                agent: { agentConfigId: 'agent-1' },
                retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86400000 },
              },
            })
          );
          const scheduleDoc = (yield* Effect.promise(() =>
            repo.openPersistedDoc(getScheduleRoomId('check-authority-first'))
          )).doc;
          let scheduleClaimChecks = 0;
          const scheduleAuth = yield* authorizeEncryptedSchedule({
            workspaceId: 'workspace',
            genesis: fixture.genesis,
            request: {
              scheduleId: 'check-authority-first',
              definitionFingerprint: scheduleDefinitionFingerprint(created),
              turnId: 'sched-turn-1',
            },
            doc: scheduleDoc,
            ledger: () => runtime.executionLedger(),
            authorizeExecution: () =>
              Effect.succeed({ _tag: 'Denied', reason: 'e2ee_machine_not_shared' }),
            checkLedgerClaim: () => {
              scheduleClaimChecks += 1;
              return Effect.succeed({ status: 'conflict', ownerMembership: true, halted: true });
            },
            isExecutionOpen: () => true,
          });
          expect(scheduleAuth).toEqual({ _tag: 'Denied', reason: 'e2ee_machine_not_shared' });
          expect(scheduleClaimChecks).toBe(0);
        })
      )
  );

  effectIt.effect(
    'treats transient historical read failure as pending-verification, re-compares verified real hash, and reports unknown claims without halting',
    () =>
      withDirectory((directory) =>
        Effect.gen(function* () {
          const { fixture, runtime, io } = yield* executionFixture(directory);
          const forkJournal = lazyExecutionJournal(
            join(directory, 'fork-claims-hist.sqlite'),
            () => io.wall
          );
          const baseClock = yield* Clock.Clock;
          const clock: Clock.Clock = {
            currentTimeMillisUnsafe: () => io.wall,
            currentTimeMillis: Effect.sync(() => io.wall),
            currentTimeNanosUnsafe: () => BigInt(io.wall) * 1_000_000n,
            currentTimeNanos: Effect.sync(() => BigInt(io.wall) * 1_000_000n),
            monotonicTimeNanosUnsafe: () => BigInt(io.monotonic) * 1_000_000n,
            monotonicTimeNanos: Effect.sync(() => BigInt(io.monotonic) * 1_000_000n),
            sleep: (duration) => baseClock.sleep(duration),
          };
          const claimedAtZero = Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(0xab)));
          let historicalMode: 'unavailable' | 'match-claim' = 'unavailable';
          const unknownReasons: string[] = [];
          const auth = yield* makeCliE2eeExecutionAuthorization({
            workspaceId: 'workspace',
            credential: fixture.credential,
            runtime: {
              ...runtime,
              resolveVerifiedHistoricalHash: () =>
                Effect.succeed(
                  historicalMode === 'unavailable'
                    ? ({ status: 'unavailable' } as const)
                    : ({ status: 'verified', hash: claimedAtZero } as const)
                ),
            },
            forkJournal,
            onUnknownLedgerClaim: (claim) => {
              unknownReasons.push(claim.reason);
            },
            cloud: {
              getHistory: async () => page(fixture.records, fixture.records.length),
            },
          }).pipe(Effect.provideService(Clock.Clock, clock));

          const ownerDeviceId = Result.getOrThrow(Bytes.deviceId(fixture.owner.deviceId));
          expect(
            yield* auth.checkLedgerClaim({
              signerDeviceId: ownerDeviceId,
              ledgerPosition: 1,
              ledgerHead: claimedAtZero,
              evidence: Uint8Array.of(5, 1),
            })
          ).toEqual({ status: 'unknown', reason: 'pending-verification' });
          expect(unknownReasons).toEqual(['pending-verification']);
          expect(
            forkJournal().hasPendingOwnerForkConflict({
              workspaceId: 'workspace',
              genesis: hex(fixture.genesis.toBytes()),
            })
          ).toBe(false);

          historicalMode = 'match-claim';
          expect(
            yield* auth.checkLedgerClaim({
              signerDeviceId: ownerDeviceId,
              ledgerPosition: 1,
              ledgerHead: claimedAtZero,
              evidence: Uint8Array.of(5, 2),
            })
          ).toEqual({ status: 'match' });
          expect(
            forkJournal().hasPendingOwnerForkConflict({
              workspaceId: 'workspace',
              genesis: hex(fixture.genesis.toBytes()),
            })
          ).toBe(false);
        })
      )
  );

  effectIt.live(
    'resolves a halted machine remotely over the encrypted feature RPC control channel',
    () =>
      withDirectory((directory) =>
        Effect.gen(function* () {
          const { fixture, runtime, io, device } = yield* executionFixture(directory);
          const forkJournal = lazyExecutionJournal(
            join(directory, 'fork-claims-rpc.sqlite'),
            () => io.wall
          );
          const baseClock = yield* Clock.Clock;
          const clock: Clock.Clock = {
            currentTimeMillisUnsafe: () => io.wall,
            currentTimeMillis: Effect.sync(() => io.wall),
            currentTimeNanosUnsafe: () => BigInt(io.wall) * 1_000_000n,
            currentTimeNanos: Effect.sync(() => BigInt(io.wall) * 1_000_000n),
            monotonicTimeNanosUnsafe: () => BigInt(io.monotonic) * 1_000_000n,
            monotonicTimeNanos: Effect.sync(() => BigInt(io.monotonic) * 1_000_000n),
            sleep: (duration) => baseClock.sleep(duration),
          };
          const auth = yield* makeCliE2eeExecutionAuthorization({
            workspaceId: 'workspace',
            credential: fixture.credential,
            runtime,
            forkJournal,
            cloud: {
              getHistory: async () => page(fixture.records, fixture.records.length),
            },
          }).pipe(Effect.provideService(Clock.Clock, clock));

          const ownerDeviceId = Result.getOrThrow(Bytes.deviceId(fixture.owner.deviceId));
          const machineDeviceId = Result.getOrThrow(Bytes.deviceId(device.deviceId));
          const fakeHead = Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(0x9a)));
          expect(
            yield* auth.checkLedgerClaim({
              signerDeviceId: ownerDeviceId,
              ledgerPosition: 0,
              ledgerHead: fakeHead,
              evidence: Uint8Array.of(7, 7),
            })
          ).toEqual({ status: 'conflict', ownerMembership: true, halted: true });
          expect(
            yield* auth.authorizeExecution('workspace', hex(fixture.owner.publicKey.toBytes()))
          ).toEqual({ _tag: 'Denied', reason: 'e2ee_fork_halted' });

          const { makeRealtimeContentBinding } = yield* Effect.promise(
            () => import('@lody/e2ee-core/adapters/loro-streams')
          );
          const freshEpochKey = () =>
            Effect.fromResult(Bytes.epochKey(new Uint8Array(32).fill(20)));
          const personalRpc = makeE2eeRpcNative({
            workspaceId: 'workspace',
            requesterDevice: hex(fixture.owner.publicKey.toBytes()),
            originals: new E2eeRpcOriginals(join(directory, 'personal-rpc-originals.sqlite')),
            ledger: () => runtime.executionLedger(),
            signIntent: (req) =>
              runtime.executionLedger().pipe(
                Effect.flatMap((view) =>
                  signExecutionIntent({
                    ...req,
                    genesis: fixture.genesis,
                    ledgerPosition: view.length - 1,
                    ledgerHead: view.head,
                    signer: fixture.owner.ledgerSigner,
                  }).pipe(
                    Effect.map((signature) => ({
                      signerDeviceId: fixture.owner.deviceId,
                      ledgerPosition: view.length - 1,
                      ledgerHead: view.head.toBytes(),
                      signature,
                    }))
                  )
                )
              ),
            binding: (resource) =>
              makeRealtimeContentBinding({
                genesis: fixture.genesis,
                resource,
                signer: fixture.owner.ledgerSigner,
                ledger: () => runtime.executionLedger(),
                readEpochKey: freshEpochKey,
              }),
          });
          yield* Effect.addFinalizer(() => personalRpc.close().pipe(Effect.orDie));

          const machineRpc = makeE2eeRpcNative({
            workspaceId: 'workspace',
            requesterDevice: hex(device.publicKey.toBytes()),
            originals: new E2eeRpcOriginals(join(directory, 'machine-rpc-originals.sqlite')),
            ledger: () => runtime.executionLedger(),
            signIntent: (req) => runtime.signExecutionIntent(req),
            binding: (resource) =>
              makeRealtimeContentBinding({
                genesis: fixture.genesis,
                resource,
                signer: device.ledgerSigner,
                ledger: () => runtime.executionLedger(),
                readEpochKey: freshEpochKey,
              }),
          });
          yield* Effect.addFinalizer(() => machineRpc.close().pipe(Effect.orDie));

          const { makeEncryptedFeatureReceiver, makeEncryptedFeatureAuthorization } =
            yield* Effect.promise(() => import('../src/lib/e2ee/feature-rpc'));
          const { makeForkClaimFeatureHandler } = yield* Effect.promise(
            () => import('../src/lib/e2ee/workspace-legacy')
          );
          const {
            createMachineForkClaimRpc,
            makeEncryptedRpcListener,
            makeEncryptedStreamsChannel,
          } = yield* Effect.promise(() => import('@lody/loro-streams-rpc/e2ee-streams'));
          let resolveListenerReady!: () => void;
          const listenerReady = new Promise<void>((resolve) => {
            resolveListenerReady = resolve;
          });
          const streamItems = new Map<string, unknown[]>();
          const streamWaiters = new Map<
            string,
            Set<
              (batch: {
                messages: unknown[];
                nextOffset: string;
                upToDate: boolean;
              }) => Promise<void> | void
            >
          >();
          const streamsClient = {
            ensureJsonStream: async (streamId: string) => {
              if (!streamItems.has(streamId)) streamItems.set(streamId, []);
            },
            appendJson: async (streamId: string, payload: unknown) => {
              const items = streamItems.get(streamId) ?? [];
              items.push(payload);
              streamItems.set(streamId, items);
              const subs = streamWaiters.get(streamId);
              if (!subs) return;
              const nextOffset = String(items.length);
              for (const fn of [...subs]) {
                await fn({ messages: [payload], nextOffset, upToDate: true });
              }
            },
            readJsonLive: async (
              streamId: string,
              _state: unknown,
              onBatch: (batch: {
                messages: unknown[];
                nextOffset: string;
                upToDate: boolean;
              }) => Promise<void> | void,
              opts?: { signal?: AbortSignal }
            ) => {
              const items = streamItems.get(streamId) ?? [];
              if (items.length > 0) {
                await onBatch({
                  messages: [...items],
                  nextOffset: String(items.length),
                  upToDate: true,
                });
              }
              let set = streamWaiters.get(streamId);
              if (!set) {
                set = new Set();
                streamWaiters.set(streamId, set);
              }
              set.add(onBatch);
              if (streamId.includes('rpc')) resolveListenerReady();
              await new Promise<void>((resolve) => {
                if (opts?.signal?.aborted) {
                  set?.delete(onBatch);
                  resolve();
                  return;
                }
                opts?.signal?.addEventListener(
                  'abort',
                  () => {
                    set?.delete(onBatch);
                    resolve();
                  },
                  { once: true }
                );
              });
            },
          };
          const receiveFeature = yield* makeEncryptedFeatureReceiver({
            workspaceId: 'workspace',
            genesis: hex(fixture.genesis.toBytes()),
            machineId: 'machine',
            native: machineRpc,
            journal: forkJournal,
            ...makeEncryptedFeatureAuthorization({
              authorization: auth,
              executionAuthoritySignal: () => runtime.executionAuthoritySignal(),
            }),
            isOpen: () => true,
            handle: makeForkClaimFeatureHandler(
              (envelopeBytes) => Effect.runPromise(auth.applyForkClaimResolution(envelopeBytes)),
              undefined,
              () => Effect.runPromise(auth.listPendingOwnerConflicts())
            ),
            client: streamsClient as unknown as Parameters<
              typeof makeEncryptedFeatureReceiver
            >[0]['client'],
          });

          const listenerFiber = yield* Effect.forkScoped(
            makeEncryptedRpcListener({
              workspaceId: 'workspace',
              machineId: 'machine',
              client: streamsClient as unknown as Parameters<
                typeof makeEncryptedRpcListener
              >[0]['client'],
              receive: (envelope) => receiveFeature(envelope).pipe(Effect.asVoid),
            })
          );
          yield* Effect.promise(() => listenerReady);

          const personalChannel = yield* makeEncryptedStreamsChannel<
            { input: import('@lody/shared/e2ee-rpc').E2eeFeatureInput },
            import('@lody/shared/local-machine-rpc').LocalMachineRpcResponse
          >({
            workspaceId: 'workspace',
            requesterDevice: hex(fixture.owner.publicKey.toBytes()),
            client: streamsClient as unknown as Parameters<
              typeof makeEncryptedRpcListener
            >[0]['client'],
            acceptResponse: async (_prepared, call, frame) =>
              (await Effect.runPromise(personalRpc.acceptFeatureResponse(call.input, frame))) ??
              undefined,
          });
          const forkClaimRpc = createMachineForkClaimRpc({
            workspaceId: 'workspace',
            ensureEncryptedRpc: async () => ({
              requestFeature: async (request, callOptions) => {
                const featureInput: import('@lody/shared/e2ee-rpc').E2eeFeatureInput = {
                  requestId: callOptions?.requestId ?? '5b'.repeat(16),
                  request,
                };
                const prepared = await Effect.runPromise(personalRpc.prepareFeature(featureInput));
                const reply = await Effect.runPromise(
                  personalChannel.send(prepared, { input: featureInput }, 5000)
                );
                if (!reply) throw new Error('e2ee_rpc_timeout');
                return reply;
              },
            }),
            signForkClaimResolution: async (input) => {
              const envelope = await Effect.runPromise(
                signForkClaimResolution({
                  workspaceId: 'workspace',
                  genesis: fixture.genesis,
                  targetMachineDeviceId: Result.getOrThrow(
                    Bytes.deviceId(
                      Uint8Array.from(Buffer.from(input.targetMachineDeviceIdHex, 'hex'))
                    )
                  ),
                  conflictSignerDeviceId: Result.getOrThrow(
                    Bytes.deviceId(
                      Uint8Array.from(Buffer.from(input.conflictSignerDeviceIdHex, 'hex'))
                    )
                  ),
                  conflictPosition: input.conflictPosition,
                  localHead: Result.getOrThrow(
                    Bytes.recordHash(Uint8Array.from(Buffer.from(input.localHeadHex, 'hex')))
                  ),
                  claimedHead: Result.getOrThrow(
                    Bytes.recordHash(Uint8Array.from(Buffer.from(input.claimedHeadHex, 'hex')))
                  ),
                  requestId: Result.getOrThrow(
                    Bytes.requestId(
                      Uint8Array.from(Buffer.from(input.requestIdHex ?? '5b'.repeat(16), 'hex'))
                    )
                  ),
                  signer: fixture.owner.ledgerSigner,
                })
              );
              return { envelopeHex: hex(envelope) };
            },
          });
          const outcome = yield* Effect.promise(() =>
            forkClaimRpc.resolveMachinePendingForkConflicts('machine')
          );
          yield* Fiber.interrupt(listenerFiber);
          expect(outcome).toEqual({
            resolved: 1,
            pendingOwnerConflicts: 0,
            resumed: true,
          });
          expect(
            (yield* auth.authorizeExecution('workspace', hex(fixture.owner.publicKey.toBytes())))
              ._tag
          ).toBe('Authorized');
        })
      )
  );

  effectIt.effect(
    'does not halt when refresh fails, persists and retries pending claims after restart, rejects corrupted historical cache matches, and permanently refuses already-resolved conflicts during read failures',
    () =>
      withDirectory((directory) =>
        Effect.gen(function* () {
          const { fixture, runtime, io, device } = yield* executionFixture(directory);
          const journalPath = join(directory, 'fork-claims-p1.sqlite');
          const forkJournal = lazyExecutionJournal(journalPath, () => io.wall);
          const baseClock = yield* Clock.Clock;
          const clock: Clock.Clock = {
            currentTimeMillisUnsafe: () => io.wall,
            currentTimeMillis: Effect.sync(() => io.wall),
            currentTimeNanosUnsafe: () => BigInt(io.wall) * 1_000_000n,
            currentTimeNanos: Effect.sync(() => BigInt(io.wall) * 1_000_000n),
            monotonicTimeNanosUnsafe: () => BigInt(io.monotonic) * 1_000_000n,
            monotonicTimeNanos: Effect.sync(() => BigInt(io.monotonic) * 1_000_000n),
            sleep: (duration) => baseClock.sleep(duration),
          };
          const genesisHex = hex(fixture.genesis.toBytes());
          const ownerDeviceId = Result.getOrThrow(Bytes.deviceId(fixture.owner.deviceId));
          const machineDeviceId = Result.getOrThrow(Bytes.deviceId(device.deviceId));
          const realZeroHash = hashRecordBytes(fixture.records[0]!);
          const fakeHead = Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(0x7d)));
          let historicalOverride:
            | { readonly status: 'verified'; readonly hash: Bytes.RecordHash }
            | { readonly status: 'unavailable' }
            | undefined;

          const makeAuth = () =>
            makeCliE2eeExecutionAuthorization({
              workspaceId: 'workspace',
              credential: fixture.credential,
              runtime: {
                ...runtime,
                resolveVerifiedHistoricalHash: (pos) =>
                  historicalOverride
                    ? Effect.succeed(historicalOverride)
                    : runtime.resolveVerifiedHistoricalHash(pos),
              },
              forkJournal: () =>
                new (forkJournal()
                  .constructor as typeof import('../src/lib/e2ee/realtime-journal').RealtimeJournal)(
                  journalPath,
                  () => io.wall
                ),
              cloud: {
                getHistory: async (input) => {
                  if (io.offline) throw new Error('offline');
                  return io.respond(input);
                },
              },
            }).pipe(Effect.provideService(Clock.Clock, clock));

          const auth1 = yield* makeAuth();
          io.offline = true;
          const realOneHash = hashRecordBytes(fixture.records[1]!);
          historicalOverride = { status: 'verified', hash: realOneHash };
          expect(
            yield* auth1.checkLedgerClaim({
              signerDeviceId: ownerDeviceId,
              ledgerPosition: 1,
              ledgerHead: fakeHead,
              evidence: Uint8Array.of(8, 9),
            })
          ).toEqual({ status: 'conflict', ownerMembership: false, halted: false });
          historicalOverride = { status: 'unavailable' };
          expect(
            yield* auth1.checkLedgerClaim({
              signerDeviceId: ownerDeviceId,
              ledgerPosition: 1,
              ledgerHead: fakeHead,
              evidence: Uint8Array.of(8, 9),
            })
          ).toEqual({ status: 'conflict', ownerMembership: false, halted: false });
          forkJournal().deletePendingLedgerClaim({
            workspaceId: 'workspace',
            genesis: genesisHex,
            signerDeviceId: hex(ownerDeviceId.toBytes()),
            ledgerPosition: 1,
            claimedHead: hex(fakeHead.toBytes()),
          });
          expect(
            yield* auth1.checkLedgerClaim({
              signerDeviceId: ownerDeviceId,
              ledgerPosition: 0,
              ledgerHead: fakeHead,
              evidence: Uint8Array.of(8, 1),
            })
          ).toEqual({ status: 'conflict', ownerMembership: false, halted: false });
          historicalOverride = undefined;
          expect(
            forkJournal().hasPendingOwnerForkConflict({
              workspaceId: 'workspace',
              genesis: genesisHex,
            })
          ).toBe(false);
          expect(
            forkJournal().listPendingLedgerClaims({ workspaceId: 'workspace', genesis: genesisHex })
          ).toHaveLength(1);

          io.offline = false;
          io.respond = async () => page(fixture.records, fixture.records.length);
          const auth2 = yield* makeAuth();
          expect(yield* auth2.retryPendingLedgerClaims()).toBe(1);
          expect(
            forkJournal().hasPendingOwnerForkConflict({
              workspaceId: 'workspace',
              genesis: genesisHex,
            })
          ).toBe(true);
          expect(
            forkJournal().listPendingLedgerClaims({ workspaceId: 'workspace', genesis: genesisHex })
          ).toHaveLength(0);

          const resolution = yield* signForkClaimResolution({
            workspaceId: 'workspace',
            genesis: fixture.genesis,
            targetMachineDeviceId: machineDeviceId,
            conflictSignerDeviceId: ownerDeviceId,
            conflictPosition: 0,
            localHead: realZeroHash,
            claimedHead: fakeHead,
            requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(92))),
            signer: fixture.owner.ledgerSigner,
          });
          expect(yield* auth2.applyForkClaimResolution(resolution)).toEqual({
            _tag: 'Applied',
            outcome: 'resolved',
            pendingOwnerConflicts: 0,
            resumed: true,
          });

          historicalOverride = { status: 'unavailable' };
          expect(
            yield* auth2.checkLedgerClaim({
              signerDeviceId: ownerDeviceId,
              ledgerPosition: 0,
              ledgerHead: fakeHead,
              evidence: Uint8Array.of(8, 1),
            })
          ).toEqual({ status: 'conflict', ownerMembership: true, halted: false });

          // position === 0 trusts LedgerView's match and never loops in pending-verification
          // when historical record 0 is absent (e.g. checkpoint-joined machines).
          historicalOverride = { status: 'unavailable' };
          expect(
            yield* auth2.checkLedgerClaim({
              signerDeviceId: ownerDeviceId,
              ledgerPosition: 0,
              ledgerHead: realZeroHash,
              evidence: Uint8Array.of(8, 2),
            })
          ).toEqual({ status: 'match' });
        })
      )
  );

  effectIt.effect(
    'fires onVerifiedLedger on unchanged-head refresh, persists and resumes segmented before-anchor backfill, and retains pending non-owner claims when sharing is unavailable',
    () =>
      withDirectory((directory) =>
        Effect.gen(function* () {
          const { fixture, io, device } = yield* executionFixture(directory);
          const { makeSegmentedBeforeAnchorBackfill } = yield* Effect.promise(
            () => import('../src/lib/e2ee/workspace-legacy')
          );
          const { makeCliE2eeRuntime } = yield* Effect.promise(
            () => import('../src/lib/e2ee/runtime')
          );
          const trackedCustody = yield* makeNodeE2eeCustody({
            directory: join(directory, 'tracked-custody'),
            wrapper,
          });
          let verifiedCallbacks = 0;
          const trackedRuntime = yield* makeCliE2eeRuntime({
            directory: join(directory, 'tracked-runtime'),
            workspaceId: 'workspace',
            custody: trackedCustody,
            device,
            genesisRecord: fixture.records[0]!,
            onVerifiedLedger: () => {
              verifiedCallbacks += 1;
            },
            mailbox: {
              read: () => Effect.succeed([]),
              ack: () => Effect.void,
            },
          });
          yield* trackedRuntime.ingest(page(fixture.records, 0));
          const countAfterBootstrap = verifiedCallbacks;
          yield* trackedRuntime.ingest(page(fixture.records, fixture.records.length));
          expect(verifiedCallbacks).toBeGreaterThan(countAfterBootstrap);

          const genesisHex = hex(fixture.genesis.toBytes());
          const journal = lazyExecutionJournal(
            join(directory, 'backfill-p1.sqlite'),
            () => io.wall
          );
          const seenRequests: Array<{ fromIndex?: number; limit?: number; cursor?: string }> = [];
          let failPageTwo = true;
          const backfill = makeSegmentedBeforeAnchorBackfill({
            workspaceId: 'workspace',
            genesisHex,
            credential: fixture.credential,
            ledger: () => trackedRuntime.executionLedger(),
            forkJournal: journal,
            pageLimit: 1,
            getHistory: async (input) => {
              seenRequests.push({
                ...(input.fromIndex !== undefined ? { fromIndex: input.fromIndex } : {}),
                ...(input.limit !== undefined ? { limit: input.limit } : {}),
                ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
              });
              if (input.cursor === 'page-2') {
                if (failPageTwo) {
                  failPageTwo = false;
                  throw new Error('transient-page-2');
                }
                const slice = fixture.records.slice(1);
                return {
                  recordsHex: slice.map((r) => hex(r)),
                  startIndex: 1,
                  position: String(fixture.records.length),
                  nextCursor: null,
                };
              }
              const start = input.fromIndex ?? 0;
              const limit = input.limit ?? fixture.records.length;
              const end = Math.min(fixture.records.length, start + limit);
              return {
                recordsHex: fixture.records.slice(start, end).map((r) => hex(r)),
                startIndex: start,
                position: String(end),
                nextCursor: end < fixture.records.length ? 'page-2' : null,
              };
            },
          });
          const targetPos = 0;
          expect(yield* backfill(targetPos)).toBeNull();
          expect(seenRequests[0]).toEqual({ fromIndex: 0, limit: 1 });
          expect(seenRequests[1]).toEqual({ cursor: 'page-2' });

          expect(yield* backfill(targetPos)).toEqual(hashRecordBytes(fixture.records[targetPos]!));

          const { E2EE_HISTORY_MAX_PAGE_RECORDS } = yield* Effect.promise(
            () => import('@lody/cloud-api')
          );
          const { e2eeHistoryPageSchema } = yield* Effect.promise(
            () => import('../src/lib/cloud-e2ee-replies')
          );
          const basePage = {
            workspaceId: 'workspace',
            genesisHash: genesisHex,
            checkpoint: { headHash: genesisHex, length: E2EE_HISTORY_MAX_PAGE_RECORDS },
            startIndex: 0,
            position: String(E2EE_HISTORY_MAX_PAGE_RECORDS),
            nextCursor: null,
          };
          expect(
            e2eeHistoryPageSchema.safeParse({
              ...basePage,
              recordsHex: Array.from({ length: E2EE_HISTORY_MAX_PAGE_RECORDS }, () => 'aa'),
            }).success
          ).toBe(true);
          expect(
            e2eeHistoryPageSchema.safeParse({
              ...basePage,
              recordsHex: Array.from({ length: E2EE_HISTORY_MAX_PAGE_RECORDS + 1 }, () => 'aa'),
            }).success
          ).toBe(false);

          const defaultLimitRequests: Array<{ fromIndex?: number; limit?: number }> = [];
          const defaultLimitBackfill = makeSegmentedBeforeAnchorBackfill({
            workspaceId: 'workspace',
            genesisHex,
            credential: fixture.credential,
            ledger: () => trackedRuntime.executionLedger(),
            forkJournal: journal,
            getHistory: async (input) => {
              defaultLimitRequests.push({
                ...(input.fromIndex !== undefined ? { fromIndex: input.fromIndex } : {}),
                ...(input.limit !== undefined ? { limit: input.limit } : {}),
              });
              return {
                workspaceId: 'workspace',
                genesisHash: genesisHex,
                checkpoint: {
                  headHash: hex(fixture.current.head.toBytes()),
                  length: fixture.records.length,
                },
                recordsHex: fixture.records.map((r) => hex(r)),
                startIndex: 0,
                position: String(fixture.records.length),
                nextCursor: null,
              };
            },
          });
          expect(yield* defaultLimitBackfill(0)).toEqual(hashRecordBytes(fixture.records[0]!));
          expect(defaultLimitRequests[0]).toEqual({
            fromIndex: 0,
            limit: E2EE_HISTORY_MAX_PAGE_RECORDS,
          });

          const misalignedBackfill = makeSegmentedBeforeAnchorBackfill({
            workspaceId: 'workspace',
            genesisHex,
            credential: fixture.credential,
            ledger: () => trackedRuntime.executionLedger(),
            forkJournal: journal,
            pageLimit: 1,
            getHistory: async (input) =>
              input.cursor === 'bad-overlap'
                ? {
                    workspaceId: 'workspace',
                    genesisHash: genesisHex,
                    checkpoint: {
                      headHash: hex(fixture.current.head.toBytes()),
                      length: fixture.records.length,
                    },
                    recordsHex: fixture.records.slice(0, 2).map((r) => hex(r)),
                    startIndex: 0,
                    position: String(fixture.records.length),
                    nextCursor: null,
                  }
                : {
                    workspaceId: 'workspace',
                    genesisHash: genesisHex,
                    checkpoint: {
                      headHash: hex(fixture.current.head.toBytes()),
                      length: fixture.records.length,
                    },
                    recordsHex: [hex(fixture.records[0]!)],
                    startIndex: 0,
                    position: '1',
                    nextCursor: 'bad-overlap',
                  },
          });
          expect(yield* misalignedBackfill(0)).toBeNull();

          let serveCorruptTip = true;
          const tipMismatchBackfill = makeSegmentedBeforeAnchorBackfill({
            workspaceId: 'workspace',
            genesisHex,
            credential: fixture.credential,
            ledger: () =>
              trackedRuntime.executionLedger().pipe(
                Effect.map((view) =>
                  serveCorruptTip
                    ? {
                        ...view,
                        head: Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(0xee))),
                      }
                    : view
                )
              ),
            forkJournal: journal,
            getHistory: async () => ({
              workspaceId: 'workspace',
              genesisHash: genesisHex,
              checkpoint: {
                headHash: hex(fixture.current.head.toBytes()),
                length: fixture.records.length,
              },
              recordsHex: fixture.records.map((r) => hex(r)),
              startIndex: 0,
              position: String(fixture.records.length),
              nextCursor: null,
            }),
          });
          expect(yield* tipMismatchBackfill(0)).toBeNull();
          serveCorruptTip = false;
          expect(yield* tipMismatchBackfill(0)).toEqual(hashRecordBytes(fixture.records[0]!));

          const freshCustody = yield* makeNodeE2eeCustody({
            directory: join(directory, 'bootstrap-from-zero-custody'),
            wrapper,
          });
          const freshRuntime = yield* makeCliE2eeRuntime({
            directory: join(directory, 'bootstrap-from-zero-runtime'),
            workspaceId: 'workspace',
            custody: freshCustody,
            device,
            genesisRecord: fixture.records[0]!,
            mailbox: {
              read: () => Effect.succeed([]),
              ack: () => Effect.void,
            },
          });
          const bootstrapRequests: Array<{ fromIndex?: number; limit?: number }> = [];
          const freshAuth = yield* makeCliE2eeExecutionAuthorization({
            workspaceId: 'workspace',
            credential: fixture.credential,
            runtime: freshRuntime,
            cloud: {
              getHistory: async (input) => {
                bootstrapRequests.push({
                  ...(input.fromIndex !== undefined ? { fromIndex: input.fromIndex } : {}),
                  ...(input.limit !== undefined ? { limit: input.limit } : {}),
                });
                return page(fixture.records, input.fromIndex ?? 0);
              },
            },
          });
          expect(
            (yield* freshAuth.authorizeExecution(
              'workspace',
              hex(fixture.owner.publicKey.toBytes())
            ))._tag
          ).toBe('Authorized');
          expect(bootstrapRequests[0]).toEqual({
            fromIndex: 0,
            limit: E2EE_HISTORY_MAX_PAGE_RECORDS,
          });

          const bigDir = join(directory, 'big-70-page');
          yield* Effect.promise(() =>
            import('node:fs/promises').then((fs) => fs.mkdir(bigDir, { recursive: true }))
          );
          const big = yield* executionFixture(bigDir, 66);
          expect(big.fixture.records.length).toBeGreaterThan(64);
          expect(big.fixture.records.length).toBeLessThanOrEqual(E2EE_HISTORY_MAX_PAGE_RECORDS);
          big.io.respond = async () => page(big.fixture.records, 0, big.fixture.records.length);
          expect((yield* big.gate.authorizeExecution('workspace', big.fixture.sender))._tag).toBe(
            'Authorized'
          );

          const memberCustody = yield* makeNodeE2eeCustody({
            directory: join(directory, 'non-owner-sharing'),
            wrapper,
          });
          const otherMember = yield* memberCustody.prepareDevice();
          const joinReq = yield* prepareJoinRequest({
            genesis: fixture.genesis,
            requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(81))),
            userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(82))),
            encryptionPublicKey: otherMember.enc,
            expiresAt: null,
            signer: otherMember,
          });
          const admitMemberRecord = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(fixture.current, fixture.owner.publicKey, {
                _tag: 'AdmitMember',
                membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(83))),
                request: joinReq,
              })
            ),
            fixture.owner
          );
          fixture.records.push(admitMemberRecord);
          fixture.current = Result.getOrThrow(
            extendLedger(fixture.current, [admitMemberRecord], {
              length: fixture.records.length,
              head: hashRecordBytes(admitMemberRecord),
            })
          );
          yield* trackedRuntime.ingest(page(fixture.records, fixture.records.length - 1));
          const baseClock = yield* Clock.Clock;
          const clock: Clock.Clock = {
            currentTimeMillisUnsafe: () => io.wall,
            currentTimeMillis: Effect.sync(() => io.wall),
            currentTimeNanosUnsafe: () => BigInt(io.wall) * 1_000_000n,
            currentTimeNanos: Effect.sync(() => BigInt(io.wall) * 1_000_000n),
            monotonicTimeNanosUnsafe: () => BigInt(io.monotonic) * 1_000_000n,
            monotonicTimeNanos: Effect.sync(() => BigInt(io.monotonic) * 1_000_000n),
            sleep: (duration) => baseClock.sleep(duration),
          };
          const sharingJournal = lazyExecutionJournal(
            join(directory, 'sharing-unavailable.sqlite'),
            () => io.wall
          );
          let sharingMode: 'throw' | 'policy-unavailable' | 'allowed' = 'policy-unavailable';
          const refreshInputs: Array<{ fromIndex?: number; limit?: number }> = [];
          const sharingAuth = yield* makeCliE2eeExecutionAuthorization({
            workspaceId: 'workspace',
            credential: fixture.credential,
            runtime: trackedRuntime,
            forkJournal: sharingJournal,
            sharing: () =>
              sharingMode === 'allowed'
                ? Effect.succeed({ allowed: true } as const)
                : sharingMode === 'policy-unavailable'
                  ? Effect.succeed({ allowed: false, reason: 'policy-unavailable' } as const)
                  : Effect.fail(new Error('sharing-policy-temporarily-unavailable')),
            cloud: {
              getHistory: async (input) => {
                refreshInputs.push({
                  ...(input.fromIndex !== undefined ? { fromIndex: input.fromIndex } : {}),
                  ...(input.limit !== undefined ? { limit: input.limit } : {}),
                });
                return page(fixture.records, fixture.records.length);
              },
            },
          }).pipe(Effect.provideService(Clock.Clock, clock));

          const fakeHead = Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(0x6c)));
          expect(
            yield* sharingAuth.checkLedgerClaim({
              signerDeviceId: Result.getOrThrow(Bytes.deviceId(otherMember.deviceId)),
              ledgerPosition: 0,
              ledgerHead: fakeHead,
              evidence: Uint8Array.of(9, 1),
            })
          ).toEqual({ status: 'conflict', ownerMembership: false, halted: false });
          expect(refreshInputs[0]).toEqual({
            fromIndex: fixture.records.length,
            limit: E2EE_HISTORY_MAX_PAGE_RECORDS,
          });
          expect(
            sharingJournal().listPendingLedgerClaims({
              workspaceId: 'workspace',
              genesis: genesisHex,
            })
          ).toMatchObject([
            {
              verifiedLocalHead: hex(hashRecordBytes(fixture.records[0]!).toBytes()),
            },
          ]);
          expect(
            sharingJournal().listForkConflicts({ workspaceId: 'workspace', genesis: genesisHex })
          ).toHaveLength(0);

          sharingMode = 'throw';
          expect(yield* sharingAuth.retryPendingLedgerClaims()).toBe(0);
          expect(
            sharingJournal().listPendingLedgerClaims({
              workspaceId: 'workspace',
              genesis: genesisHex,
            })
          ).toHaveLength(1);

          sharingMode = 'allowed';
          expect(yield* sharingAuth.retryPendingLedgerClaims()).toBe(1);
          expect(
            sharingJournal().listPendingLedgerClaims({
              workspaceId: 'workspace',
              genesis: genesisHex,
            })
          ).toHaveLength(0);
          expect(
            sharingJournal().listForkConflicts({ workspaceId: 'workspace', genesis: genesisHex })
          ).toHaveLength(1);

          const scopeJournal = lazyExecutionJournal(
            join(directory, 'cross-project-scope.sqlite'),
            () => io.wall
          );
          let projectPolicy: Record<string, { allowed: boolean; reason?: string }> = {
            'proj-a': { allowed: false, reason: 'policy-unavailable' },
            'proj-b': { allowed: false, reason: 'policy-unavailable' },
          };
          let scopeOffline = false;
          const realOneHash = hashRecordBytes(fixture.records[1]!);
          const scopeAuth = yield* makeCliE2eeExecutionAuthorization({
            workspaceId: 'workspace',
            credential: fixture.credential,
            runtime: trackedRuntime,
            forkJournal: scopeJournal,
            backfillBeforeAnchor: () => Effect.succeed(realOneHash),
            sharing: (_requester, localProjectId) =>
              Effect.succeed(
                projectPolicy[localProjectId ?? ''] ?? {
                  allowed: false,
                  reason: 'policy-unavailable',
                }
              ),
            cloud: {
              getHistory: async () => {
                if (scopeOffline) throw new Error('scope-offline');
                return page(fixture.records, fixture.records.length);
              },
            },
          }).pipe(Effect.provideService(Clock.Clock, clock));

          const fakeHeadTwo = Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(0x5d)));
          expect(
            yield* scopeAuth.checkLedgerClaim({
              signerDeviceId: Result.getOrThrow(Bytes.deviceId(otherMember.deviceId)),
              ledgerPosition: 1,
              ledgerHead: fakeHeadTwo,
              evidence: Uint8Array.of(10, 1),
              localProjectId: 'proj-a',
            })
          ).toEqual({ status: 'conflict', ownerMembership: false, halted: false });
          expect(
            yield* scopeAuth.checkLedgerClaim({
              signerDeviceId: Result.getOrThrow(Bytes.deviceId(otherMember.deviceId)),
              ledgerPosition: 1,
              ledgerHead: fakeHeadTwo,
              evidence: Uint8Array.of(10, 2),
              localProjectId: 'proj-b',
            })
          ).toEqual({ status: 'conflict', ownerMembership: false, halted: false });
          expect(
            scopeJournal().listPendingLedgerClaims({
              workspaceId: 'workspace',
              genesis: genesisHex,
            })
          ).toHaveLength(2);

          projectPolicy = {
            'proj-a': { allowed: true },
            'proj-b': { allowed: false },
          };
          expect(yield* scopeAuth.retryPendingLedgerClaims()).toBe(2);
          expect(
            scopeJournal().listPendingLedgerClaims({
              workspaceId: 'workspace',
              genesis: genesisHex,
            })
          ).toHaveLength(0);
          expect(
            scopeJournal().listForkConflicts({ workspaceId: 'workspace', genesis: genesisHex })
          ).toHaveLength(1);

          const beforeAnchorHead = Result.getOrThrow(
            Bytes.recordHash(new Uint8Array(32).fill(0x4e))
          );
          scopeJournal().recordPendingLedgerClaim({
            workspaceId: 'workspace',
            genesis: genesisHex,
            signerDeviceId: hex(Result.getOrThrow(Bytes.deviceId(otherMember.deviceId)).toBytes()),
            ledgerPosition: 1,
            claimedHead: hex(beforeAnchorHead.toBytes()),
            reason: 'before-anchor',
            localProjectId: 'proj-a',
            evidence: Uint8Array.of(11, 1),
          });
          scopeOffline = true;
          expect(yield* scopeAuth.retryPendingLedgerClaims()).toBe(0);
          expect(
            scopeJournal().findPendingLedgerClaim({
              workspaceId: 'workspace',
              genesis: genesisHex,
              signerDeviceId: hex(
                Result.getOrThrow(Bytes.deviceId(otherMember.deviceId)).toBytes()
              ),
              ledgerPosition: 1,
              claimedHead: hex(beforeAnchorHead.toBytes()),
              localProjectId: 'proj-a',
            })?.verifiedLocalHead
          ).toBe(hex(realOneHash.toBytes()));

          const realZeroHash = hashRecordBytes(fixture.records[0]!);
          scopeJournal().recordPendingLedgerClaim({
            workspaceId: 'workspace',
            genesis: genesisHex,
            signerDeviceId: hex(Result.getOrThrow(Bytes.deviceId(otherMember.deviceId)).toBytes()),
            ledgerPosition: 0,
            claimedHead: hex(realZeroHash.toBytes()),
            reason: 'pending-verification',
            verifiedLocalHead: hex(realOneHash.toBytes()),
            evidence: Uint8Array.of(12, 1),
          });
          expect(
            yield* scopeAuth.checkLedgerClaim({
              signerDeviceId: Result.getOrThrow(Bytes.deviceId(otherMember.deviceId)),
              ledgerPosition: 0,
              ledgerHead: realZeroHash,
              evidence: Uint8Array.of(12, 1),
            })
          ).toEqual({ status: 'conflict', ownerMembership: false, halted: false });

          const tipPosBeforeAdvance = fixture.records.length - 1;
          const extraMember = yield* memberCustody.prepareDevice();
          const extraJoinReq = yield* prepareJoinRequest({
            genesis: fixture.genesis,
            requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(86))),
            userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(87))),
            encryptionPublicKey: extraMember.enc,
            expiresAt: null,
            signer: extraMember,
          });
          const extraRecord = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(fixture.current, fixture.owner.publicKey, {
                _tag: 'AdmitMember',
                membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(88))),
                request: extraJoinReq,
              })
            ),
            fixture.owner
          );
          const advancedRecords = [...fixture.records, extraRecord];
          const tipAdvanceJournal = lazyExecutionJournal(
            join(directory, 'tip-advance-history-unavailable.sqlite'),
            () => io.wall
          );
          const tipAdvanceAuth = yield* makeCliE2eeExecutionAuthorization({
            workspaceId: 'workspace',
            credential: fixture.credential,
            runtime: {
              ...trackedRuntime,
              resolveVerifiedHistoricalHash: () =>
                Effect.succeed({ status: 'unavailable' } as const),
            },
            forkJournal: tipAdvanceJournal,
            cloud: {
              getHistory: async (input) => page(advancedRecords, input.fromIndex ?? 0),
            },
          }).pipe(Effect.provideService(Clock.Clock, clock));
          const fakeTipHead = Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(0x3f)));
          expect(
            yield* tipAdvanceAuth.checkLedgerClaim({
              signerDeviceId: Result.getOrThrow(Bytes.deviceId(fixture.owner.deviceId)),
              ledgerPosition: tipPosBeforeAdvance,
              ledgerHead: fakeTipHead,
              evidence: Uint8Array.of(13, 1),
            })
          ).toEqual({ status: 'conflict', ownerMembership: true, halted: true });

          const offlineRetryJournal = lazyExecutionJournal(
            join(directory, 'pre-refresh-offline-conflict.sqlite'),
            () => io.wall
          );
          const corruptedAtOne = Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(0x2a)));
          let historicalReadCount = 0;
          const offlineReuseAuth = yield* makeCliE2eeExecutionAuthorization({
            workspaceId: 'workspace',
            credential: fixture.credential,
            runtime: {
              ...trackedRuntime,
              resolveVerifiedHistoricalHash: () => {
                historicalReadCount += 1;
                return Effect.succeed(
                  historicalReadCount === 1
                    ? ({ status: 'verified', hash: corruptedAtOne } as const)
                    : ({ status: 'unavailable' } as const)
                );
              },
            },
            forkJournal: offlineRetryJournal,
            cloud: {
              getHistory: async () => {
                throw new Error('offline-after-historical-verify');
              },
            },
          }).pipe(Effect.provideService(Clock.Clock, clock));
          // Trust classifyLedgerClaim's match without scanning historical records.
          expect(
            yield* offlineReuseAuth.checkLedgerClaim({
              signerDeviceId: Result.getOrThrow(Bytes.deviceId(fixture.owner.deviceId)),
              ledgerPosition: 1,
              ledgerHead: realOneHash,
              evidence: Uint8Array.of(14, 1),
            })
          ).toEqual({ status: 'match' });
          expect(historicalReadCount).toBe(0);
        })
      )
  );

  effectIt.effect(
    'retries pagination cleanly on concurrent ledger head advance without destroying the outage window, and keeps isCurrent() free of SQLite contention',
    () =>
      withDirectory((directory) =>
        Effect.gen(function* () {
          const { fixture, runtime, io } = yield* executionFixture(directory);
          const { DatabaseSync } = yield* Effect.promise(() => import('node:sqlite'));
          const { extendLedgerEffect } = yield* Effect.promise(
            () => import('@lody/e2ee-core/protocol')
          );
          const ownerKey = hex(fixture.owner.publicKey.toBytes());
          const journalPath = join(directory, 'fork-ha.sqlite');
          const forkJournal = lazyExecutionJournal(journalPath, () => io.wall);
          const baseClock = yield* Clock.Clock;
          const clock: Clock.Clock = {
            currentTimeMillisUnsafe: () => io.wall,
            currentTimeMillis: Effect.sync(() => io.wall),
            currentTimeNanosUnsafe: () => BigInt(io.wall) * 1_000_000n,
            currentTimeNanos: Effect.sync(() => BigInt(io.wall) * 1_000_000n),
            monotonicTimeNanosUnsafe: () => BigInt(io.monotonic) * 1_000_000n,
            monotonicTimeNanos: Effect.sync(() => BigInt(io.monotonic) * 1_000_000n),
            sleep: (duration) => baseClock.sleep(duration),
          };
          const auth = yield* makeCliE2eeExecutionAuthorization({
            workspaceId: 'workspace',
            credential: fixture.credential,
            cloud: { getHistory: async (input) => io.respond(input) },
            runtime,
            forkJournal,
          }).pipe(Effect.provideService(Clock.Clock, clock));
          // Establish initial fresh read so the 4h/24h outage window is active.
          const firstGrant = yield* auth.authorizeExecution('workspace', ownerKey);
          expect(firstGrant._tag).toBe('Authorized');

          // Holding an EXCLUSIVE lock on fork-claims control DB must not throw in synchronous isCurrent().
          const controlLocker = new DatabaseSync(`${journalPath}.control.sqlite`);
          try {
            controlLocker.exec('BEGIN EXCLUSIVE');
            expect(firstGrant._tag === 'Authorized' && firstGrant.isCurrent?.()).toBe(true);
          } finally {
            controlLocker.exec('ROLLBACK');
            controlLocker.close();
          }

          // Advance past the 15-minute grant TTL so the next authorize triggers a paginated refresh.
          io.wall += 16 * 60_000;
          io.monotonic += 16 * 60_000;
          const extraMember = yield* (yield* makeNodeE2eeCustody({
            directory: join(directory, 'extra-member-ha'),
            wrapper,
          })).prepareDevice();
          const extraJoinReq = yield* prepareJoinRequest({
            genesis: fixture.genesis,
            requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(94))),
            userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(95))),
            encryptionPublicKey: extraMember.enc,
            expiresAt: null,
            signer: extraMember,
          });
          const extraRecord1 = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(fixture.current, fixture.owner.publicKey, {
                _tag: 'AdmitMember',
                membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(96))),
                request: extraJoinReq,
              })
            ),
            fixture.owner
          );
          const recordsV1 = [...fixture.records, extraRecord1];
          const viewV1 = yield* extendLedgerEffect(fixture.current, [extraRecord1], {
            length: recordsV1.length,
            head: hashRecordBytes(extraRecord1),
          });
          const extraMember2 = yield* (yield* makeNodeE2eeCustody({
            directory: join(directory, 'extra-member-ha-2'),
            wrapper,
          })).prepareDevice();
          const extraJoinReq2 = yield* prepareJoinRequest({
            genesis: fixture.genesis,
            requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(97))),
            userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(98))),
            encryptionPublicKey: extraMember2.enc,
            expiresAt: null,
            signer: extraMember2,
          });
          const extraRecord2 = yield* signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(viewV1, fixture.owner.publicKey, {
                _tag: 'AdmitMember',
                membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(99))),
                request: extraJoinReq2,
              })
            ),
            fixture.owner
          );
          const recordsV2 = [...recordsV1, extraRecord2];
          let calls = 0;
          io.respond = async (input) => {
            calls += 1;
            if (calls === 1) {
              // First page reports checkpoint at recordsV1 with nextCursor.
              return {
                ...page(recordsV1, input.fromIndex ?? 0, fixture.records.length),
                nextCursor: 'cursor-page-2',
              };
            }
            if (calls === 2) {
              // Concurrent append advanced the head to recordsV2 before page 2 arrived.
              expect(input.cursor).toBe('cursor-page-2');
              return {
                ...page(recordsV2, fixture.records.length, recordsV2.length),
                nextCursor: null,
              };
            }
            // Retry from current runtime status cleanly completes with recordsV2.
            return {
              ...page(recordsV2, input.fromIndex ?? 0, recordsV2.length),
              nextCursor: null,
            };
          };
          const secondGrant = yield* auth.authorizeExecution('workspace', ownerKey);
          expect(secondGrant._tag).toBe('Authorized');
          expect(calls).toBe(3);
        })
      )
  );
});
