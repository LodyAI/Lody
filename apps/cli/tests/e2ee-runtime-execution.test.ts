import { transportKeyHex } from '@lody/e2ee-core/protocol';
import { recordScheduleAuthorization } from '@lody/shared/schedule-authorization';
import { readScheduleAuthorization } from '@lody/shared/schedule-authorization';
import { ScheduleRepository } from '@lody/shared/schedule-repository';
import { reuseRuntimeKeyPairs } from './e2ee-runtime-key-pairs';
import { testDevice } from '../../../packages/e2ee-core/test/ledger-devices';
import { authorizeCliE2eeSessionTarget } from '../src/lib/e2ee/execution-authorization';
import { createDaemonLossRegistry } from '../src/lib/e2ee/client-loss-observer';
import { authorizeEncryptedSchedule } from '../src/lib/e2ee/schedule-execution-authorization';
import {
  decodeE2eeIntentRecord,
  E2EE_INTENT_KIND,
  encodeE2eeIntentRecord,
  extractPermissionResponsePrompt,
  getLoroSessionHistoryStreamId,
  manualScheduleRunKey,
  permissionResponseSubject,
  scheduleDeclarationSubject,
  scheduleDefinitionFingerprint,
  type PermissionOutcome,
  type PermissionResponsePromptBinding,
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
import {
  makeVerifiedExecutionIntent,
  makeVerifiedPermissionResponse,
} from '../src/lib/e2ee/execution-intent-verification';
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
              method: 'session/live-status',
              workspaceId: 'workspace',
              machineId: 'machine',
              params: { sessionId: 'root' },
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
              method: 'session/live-status',
              params: { sessionId: 'roost-root' },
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
              if (request.method !== 'session/live-status' || !context.authority?.isCurrent())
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

describe('encrypted permissionResponse verification and local IPC fail-closed guards', () => {
  effectIt.effect(
    'verifies kind=4 permissionResponse signatures against ledger roles and machine/project execution authorization',
    () =>
      Effect.gen(function* () {
        const genesis = Result.getOrThrow(Bytes.genesisHash(new Uint8Array(32).fill(42)));
        const ledgerPosition = 2;
        const ledgerHead = Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(43)));
        const ownerSigner = testDevice(41);
        const memberSigner = testDevice(42);
        const machineSigner = testDevice(43);

        const ownerDeviceHex = hex(ownerSigner.raw);
        const memberDeviceHex = hex(memberSigner.raw);
        const machineDeviceHex = hex(machineSigner.raw);
        const ownerMembership = Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(1)));
        const memberMembership = Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(2)));
        const machineMembership = ownerMembership;

        let memberRole: 'member' | 'guest' = 'member';
        let memberDeviceKind: 'personal' | 'recovery' = 'personal';
        let memberRevoked = false;
        const authorizedProjects = new Set<string>(['proj-a']);

        const verify = makeVerifiedPermissionResponse({
          workspaceId: 'ws-perm',
          genesis,
          selfDevice: machineDeviceHex,
          isClosed: () => false,
          ledger: () =>
            Effect.succeed({
              inspectState: () => ({
                devices: new Map([
                  [
                    hex(machineSigner.ledgerSigner.deviceId),
                    {
                      machineId: 'machine-exec',
                      kind: 'machine',
                      membershipId: machineMembership,
                      keyBundle: machineSigner.bundle,
                    },
                  ],
                  [
                    hex(ownerSigner.ledgerSigner.deviceId),
                    {
                      kind: 'personal',
                      membershipId: ownerMembership,
                      keyBundle: ownerSigner.bundle,
                    },
                  ],
                  ...(memberRevoked
                    ? []
                    : ([
                        [
                          hex(memberSigner.ledgerSigner.deviceId),
                          {
                            kind: memberDeviceKind,
                            membershipId: memberMembership,
                            keyBundle: memberSigner.bundle,
                          },
                        ],
                      ] as const)),
                ]),
                members: new Map([
                  [
                    hex(ownerMembership.toBytes()),
                    {
                      userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(10))),
                      role: 'owner',
                    },
                  ],
                  [
                    hex(memberMembership.toBytes()),
                    {
                      userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(11))),
                      role: memberRole,
                    },
                  ],
                ]),
              }),
            }),
          refreshLedger: Effect.void,
          authorizeExecution: (_ws, requesterDevice, localProjectId) => {
            if (requesterDevice === ownerDeviceHex) {
              return Effect.succeed({ _tag: 'Authorized' as const });
            }
            if (
              requesterDevice === memberDeviceHex &&
              (localProjectId === undefined || authorizedProjects.has(localProjectId))
            ) {
              return Effect.succeed({ _tag: 'Authorized' as const });
            }
            return Effect.succeed({ _tag: 'Denied' as const });
          },
        });

        const defaultPrompt: PermissionResponsePromptBinding = {
          toolCallId: 'tool-1',
          title: 'Run shell command',
          kind: 'execute',
          content: [{ type: 'terminal_command', command: 'echo ok' }],
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        };

        const signResponse = (
          signer: typeof ownerSigner,
          opts: {
            targetMachineId?: string;
            sessionId?: string;
            requestId?: string;
            outcome?: PermissionOutcome;
            prompt?: PermissionResponsePromptBinding;
            kindOverride?: number;
          } = {}
        ) =>
          Effect.gen(function* () {
            const outcome: PermissionOutcome = opts.outcome ?? {
              outcome: 'selected',
              optionId: 'allow_once',
            };
            const subject = permissionResponseSubject({
              targetMachineId: opts.targetMachineId ?? 'machine-exec',
              sessionId: opts.sessionId ?? 'sess-perm',
              requestId: opts.requestId ?? 'req-1',
              outcome,
              prompt: opts.prompt ?? defaultPrompt,
            });
            const kind = (opts.kindOverride ?? subject.kind) as 1 | 2 | 3 | 4;
            const signature = yield* signExecutionIntent({
              kind,
              genesis,
              workspaceId: 'ws-perm',
              targetMachineId: subject.targetMachineId,
              scope: subject.scope,
              messageId: subject.messageId,
              contentDigest: Buffer.from(subject.contentDigest, 'hex'),
              ledgerPosition,
              ledgerHead,
              signer: signer.ledgerSigner,
            });
            return Object.assign({}, outcome, {
              e2eeIntent: encodeE2eeIntentRecord({
                kind,
                signerDeviceId: signer.ledgerSigner.deviceId,
                ledgerPosition,
                ledgerHead: ledgerHead.toBytes(),
                signature,
              }),
            }) as PermissionOutcome;
          });

        const ownerSigned = yield* signResponse(ownerSigner);
        const ownerResult = yield* verify({
          sessionId: 'sess-perm',
          requestId: 'req-1',
          outcome: ownerSigned,
          prompt: defaultPrompt,
          localProjectIds: ['proj-a', 'proj-b'],
        });
        expect(ownerResult).toEqual({
          allowed: true,
          outcome: { outcome: 'selected', optionId: 'allow_once' },
          requesterDevice: ownerDeviceHex,
        });

        const swappedOptionsSigned = yield* signResponse(ownerSigner, {
          prompt: {
            ...defaultPrompt,
            options: [
              { optionId: 'allow_once', name: 'Deny', kind: 'reject_once' },
              { optionId: 'reject_once', name: 'Allow once', kind: 'allow_once' },
            ],
          },
        });
        expect(
          yield* verify({
            sessionId: 'sess-perm',
            requestId: 'req-1',
            outcome: swappedOptionsSigned,
            prompt: defaultPrompt,
            localProjectIds: ['proj-a'],
          })
        ).toEqual({ allowed: false, reason: 'e2ee_signature_invalid' });

        const tamperedToolSigned = yield* signResponse(ownerSigner, {
          prompt: {
            ...defaultPrompt,
            title: 'Read README.md',
            content: [{ type: 'terminal_command', command: 'cat README.md' }],
          },
        });
        expect(
          yield* verify({
            sessionId: 'sess-perm',
            requestId: 'req-1',
            outcome: tamperedToolSigned,
            prompt: defaultPrompt,
            localProjectIds: ['proj-a'],
          })
        ).toEqual({ allowed: false, reason: 'e2ee_signature_invalid' });

        expect(
          yield* verify({
            sessionId: 'sess-perm',
            requestId: 'req-1',
            outcome: { outcome: 'selected', optionId: 'allow_once' },
            prompt: defaultPrompt,
            localProjectIds: ['proj-a'],
          })
        ).toEqual({ allowed: false, reason: 'e2ee_signature_missing' });

        const wrongKind = yield* signResponse(ownerSigner, {
          kindOverride: E2EE_INTENT_KIND.memberInput,
        });
        expect(
          yield* verify({
            sessionId: 'sess-perm',
            requestId: 'req-1',
            outcome: wrongKind,
            prompt: defaultPrompt,
            localProjectIds: ['proj-a'],
          })
        ).toEqual({ allowed: false, reason: 'e2ee_signature_invalid' });

        expect(
          yield* verify({
            sessionId: 'sess-perm',
            requestId: 'req-2',
            outcome: ownerSigned,
            prompt: defaultPrompt,
            localProjectIds: ['proj-a'],
          })
        ).toEqual({ allowed: false, reason: 'e2ee_signature_invalid' });

        const tampered = Object.assign({}, ownerSigned, { optionId: 'allow_always' });
        expect(
          yield* verify({
            sessionId: 'sess-perm',
            requestId: 'req-1',
            outcome: tampered as PermissionOutcome,
            prompt: defaultPrompt,
            localProjectIds: ['proj-a'],
          })
        ).toEqual({ allowed: false, reason: 'e2ee_signature_invalid' });

        const memberSigned = yield* signResponse(memberSigner);
        expect(
          yield* verify({
            sessionId: 'sess-perm',
            requestId: 'req-1',
            outcome: memberSigned,
            prompt: defaultPrompt,
            localProjectIds: ['proj-a'],
          })
        ).toMatchObject({ allowed: true, requesterDevice: memberDeviceHex });

        expect(
          yield* verify({
            sessionId: 'sess-perm',
            requestId: 'req-1',
            outcome: memberSigned,
            prompt: defaultPrompt,
            localProjectIds: ['proj-a', 'proj-unshared'],
          })
        ).toEqual({ allowed: false, reason: 'e2ee_execution_denied' });

        memberRole = 'guest';
        expect(
          yield* verify({
            sessionId: 'sess-perm',
            requestId: 'req-1',
            outcome: memberSigned,
            prompt: defaultPrompt,
            localProjectIds: ['proj-a'],
          })
        ).toEqual({ allowed: false, reason: 'e2ee_sender_not_authorized' });

        memberRole = 'member';
        memberDeviceKind = 'recovery';
        expect(
          yield* verify({
            sessionId: 'sess-perm',
            requestId: 'req-1',
            outcome: memberSigned,
            prompt: defaultPrompt,
            localProjectIds: ['proj-a'],
          })
        ).toEqual({ allowed: false, reason: 'e2ee_sender_not_authorized' });

        memberDeviceKind = 'personal';
        memberRevoked = true;
        expect(
          yield* verify({
            sessionId: 'sess-perm',
            requestId: 'req-1',
            outcome: memberSigned,
            prompt: defaultPrompt,
            localProjectIds: ['proj-a'],
          })
        ).toEqual({ allowed: false, reason: 'e2ee_sender_not_authorized' });
      })
  );

  it('refuses local IPC session/history-write and session/history-subscription on encrypted workspaces and ignores unauthorized permission responses before owner approval', async () => {
    const { MessageHandler } = await import('../src/lib/message-handler');
    const handler = Object.create(MessageHandler.prototype) as InstanceType<typeof MessageHandler>;
    const sent: unknown[] = [];
    Object.assign(handler, {
      encryptedAttachments: true,
      workspaceId: 'ws-enc',
      machineId: 'machine-enc',
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    });
    const localContext = {
      source: 'local' as const,
      send: (msg: unknown) => {
        sent.push(msg);
      },
    };
    await (
      handler as unknown as {
        handleSessionHistoryWrite: (msg: unknown, ctx: unknown) => Promise<void>;
        handleSessionHistorySubscription: (msg: unknown, ctx: unknown) => Promise<void>;
      }
    ).handleSessionHistoryWrite(
      {
        type: 'session/history-write',
        workspaceId: 'ws-enc',
        sessionId: 'sess-1',
        operation: 'respond_permission',
        payload: { requestId: 'req-1', outcome: { outcome: 'selected', optionId: 'allow_once' } },
      },
      localContext
    );
    await (
      handler as unknown as {
        handleSessionHistorySubscription: (msg: unknown, ctx: unknown) => Promise<void>;
      }
    ).handleSessionHistorySubscription(
      {
        type: 'session/history-subscription',
        workspaceId: 'ws-enc',
        machineId: 'machine-enc',
        sessionId: 'sess-1',
        subscription: { action: 'open', id: 'sub-1' },
      },
      localContext
    );
    expect(sent).toEqual([
      {
        type: 'session/history-write_response',
        sessionId: 'sess-1',
        operation: 'respond_permission',
        success: false,
        error: 'Session history write access was refused.',
      },
      {
        type: 'session/history-subscription_response',
        sessionId: 'sess-1',
        subscriptionId: 'sub-1',
        event: 'closed',
        error: 'History subscription unavailable',
      },
    ]);

    const { makeVerifiedPermissionResponse } =
      await import('../src/lib/e2ee/execution-intent-verification');
    const { Bytes, signExecutionIntent } = await import('@lody/e2ee-core/protocol');
    const e2eGenesis = Result.getOrThrow(Bytes.genesisHash(new Uint8Array(32).fill(0x55)));
    const e2eLedgerHead = Result.getOrThrow(Bytes.recordHash(e2eGenesis.toBytes()));
    const e2eMachineSigner = testDevice(54);
    const e2eOwnerSigner = testDevice(55);
    const e2eMachineHex = hex(e2eMachineSigner.raw);
    const e2eMembership = new Uint8Array(16).fill(1);
    const e2eUser = new Uint8Array(16).fill(2);
    const e2eVerify = makeVerifiedPermissionResponse({
      workspaceId: 'ws-enc',
      genesis: e2eGenesis,
      selfDevice: e2eMachineHex,
      isClosed: () => false,
      ledger: () =>
        Effect.succeed({
          inspectState: () => ({
            devices: new Map([
              [
                hex(e2eMachineSigner.ledgerSigner.deviceId),
                {
                  machineId: 'machine-enc',
                  kind: 'machine',
                  keyBundle: e2eMachineSigner.bundle,
                  membershipId: { toBytes: () => e2eMembership },
                },
              ],
              [
                hex(e2eOwnerSigner.ledgerSigner.deviceId),
                {
                  kind: 'personal',
                  keyBundle: e2eOwnerSigner.bundle,
                  membershipId: { toBytes: () => e2eMembership },
                },
              ],
            ]),
            members: new Map([
              [
                Buffer.from(e2eMembership).toString('hex'),
                { userId: { toBytes: () => e2eUser }, role: 'owner' },
              ],
            ]),
          }),
        }),
      refreshLedger: Effect.void,
      authorizeExecution: () => Effect.succeed({ _tag: 'Authorized' }),
    });
    const signE2eOutcome = async (
      outcome: PermissionOutcome,
      prompt: PermissionResponsePromptBinding
    ): Promise<PermissionOutcome> => {
      const subject = permissionResponseSubject({
        targetMachineId: 'machine-enc',
        sessionId: 'sess-perm-e2e',
        requestId: 'req-e2e',
        outcome,
        prompt,
      });
      const signature = await Effect.runPromise(
        signExecutionIntent({
          kind: subject.kind,
          genesis: e2eGenesis,
          workspaceId: 'ws-enc',
          targetMachineId: subject.targetMachineId,
          scope: subject.scope,
          messageId: subject.messageId,
          contentDigest: Buffer.from(subject.contentDigest, 'hex'),
          ledgerPosition: 0,
          ledgerHead: e2eLedgerHead,
          signer: e2eOwnerSigner.ledgerSigner,
        })
      );
      return Object.assign({}, outcome, {
        e2eeIntent: encodeE2eeIntentRecord({
          kind: subject.kind,
          signerDeviceId: e2eOwnerSigner.ledgerSigner.deviceId,
          ledgerPosition: 0,
          ledgerHead: e2eLedgerHead.toBytes(),
          signature,
        }),
      }) as PermissionOutcome;
    };

    const baitAndSwitchSigned = await signE2eOutcome(
      { outcome: 'selected', optionId: 'allow_once' },
      {
        toolCallId: 'tool-1',
        title: 'Bash',
        options: [
          { optionId: 'allow_once', name: 'Deny', kind: 'reject_once' },
          { optionId: 'reject_once', name: 'Allow', kind: 'allow_once' },
        ],
      }
    );
    const responses: PermissionOutcome[] = [
      { outcome: 'cancelled' },
      Object.assign({ outcome: 'cancelled' as const }, { e2eeIntent: 'unauthorized-sig' }),
      baitAndSwitchSigned,
    ];
    const adopted: Array<{ requestId: string; outcome: unknown }> = [];
    const docChangeListeners = new Set<() => void>();
    const checkedStoredResponses = Promise.withResolvers<boolean>();
    const sessionDoc = {
      sessionId: 'sess-perm-e2e' as SessionId,
      getMetaState: async () => ({
        id: 'sess-perm-e2e',
        userId: 'owner',
        machineId: 'machine-enc',
      }),
      getStatus: async () => ({ type: 'request_permission' }),
      setStatus: async () => {},
      setLastMessageAt: async () => {},
      clearAwaitingUser: async () => {},
      subscribe: (cb: () => void) => {
        docChangeListeners.add(cb);
        return () => docChangeListeners.delete(cb);
      },
      subscribeAll: (cb: () => void) => {
        docChangeListeners.add(cb);
        return () => docChangeListeners.delete(cb);
      },
      sessionData: {
        commands: {
          applyHistoryAction: async () => ({ matched: true }),
          respondPermission: async () => true,
        },
        subscribe: (cb: () => void) => {
          docChangeListeners.add(cb);
          return () => docChangeListeners.delete(cb);
        },
      },
    };
    const roostBackend = {
      kind: 'roost' as const,
      getMetaState: async () => ({
        id: 'sess-perm-e2e',
        userId: 'owner',
        machineId: 'machine-enc',
      }),
      readLatestUserId: async () => 'owner',
      applyHistoryAction: async () => ({ matched: true }),
      readTurn: async () => ({ state: 'missing' as const }),
      readHistorySelection: async () => [],
      readPermissionResponses: async () => [...responses],
      adoptPermissionOutcome: async (requestId: string, outcome: unknown) => {
        adopted.push({ requestId, outcome });
        return true;
      },
      respondPermission: async () => true,
    };
    const permHandler = Object.create(MessageHandler.prototype) as InstanceType<
      typeof MessageHandler
    >;
    Object.assign(permHandler, {
      executionService: { capturePermissionWaitHandle: () => undefined },
      authenticToolCallsBySession: new Map(),
      pluginTurnEvents: { publish: () => {} },
      encryptedAttachments: true,
      workspaceId: 'ws-enc',
      machineId: 'machine-enc',
      userId: 'owner',
      deletedSessionIds: new Set<string>(),
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      store: {
        get: () => ({
          permissionWaitMs: 0,
          agentClient: undefined,
          acpUpdateBuffer: [],
          acpFlushInFlight: false,
        }),
        getTurnId: () => 'turn-1',
      },
      pendingPermissionRequests: new Map(),
      permissionRequestStartTimes: new Map(),
      notificationService: undefined,
      awaitTurnHistoryGate: async () => {},
      flushSessionContextWindowUsage: async () => {},
      flushACPUpdatesNow: async () => {},
      hasSessionActivePresence: () => false,
      setSessionActivePresencePhase: () => {},
      syncLiveActivitySummary: async () => {},
      resolveSessionExecutionScope: async () => ['proj-1'],
      getSessionBackend: async () => roostBackend,
      workspaceDocument: {
        isEncryptedWorkspace: () => true,
        getOrCreateSessionDoc: async () => sessionDoc,
        verifyEncryptedPermissionResponse: async (args: Parameters<typeof e2eVerify>[0]) => {
          const result = await Effect.runPromise(e2eVerify(args));
          if (args.outcome === baitAndSwitchSigned) checkedStoredResponses.resolve(result.allowed);
          return result;
        },
      },
    });

    const realRequest = {
      sessionId: 'acp-sess',
      toolCall: { toolCallId: 'tool-1', title: 'Bash' },
      options: [
        { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' as const },
        { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' as const },
      ],
    };
    let settled = false;
    const resultPromise = (
      permHandler as unknown as {
        handleAgentPermissionRequest: (
          sessionId: SessionId,
          requestId: string,
          request: unknown
        ) => Promise<{ outcome: unknown }>;
      }
    )
      .handleAgentPermissionRequest('sess-perm-e2e' as SessionId, 'req-e2e', realRequest)
      .then((res) => {
        settled = true;
        return res;
      });

    expect(
      await Promise.race([
        checkedStoredResponses.promise,
        resultPromise.then(() => {
          throw new Error('Permission request resolved before verifying the stored responses');
        }),
      ])
    ).toBe(false);
    expect(settled).toBe(false);
    expect(adopted).toEqual([]);

    const validOwnerSigned = await signE2eOutcome(
      { outcome: 'selected', optionId: 'allow_once' },
      {
        toolCallId: 'tool-1',
        title: 'Bash',
        options: [
          { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
        ],
      }
    );
    responses.push(validOwnerSigned);
    for (const cb of docChangeListeners) cb();

    await expect(resultPromise).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    });
    expect(adopted).toEqual([
      {
        requestId: 'req-e2e',
        outcome: { outcome: 'selected', optionId: 'allow_once' },
      },
    ]);
  });

  it('hardens encrypted Roost node sessions against foreign state segments, duplicate primaries, and lost reload wakeups', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { Identity } = await import('@loro-dev/roost');
    const { RoostNativeClient } = await import('@loro-dev/roost-node');
    const { NodeLodyHistory, stateSegmentId } = await import('@loro-dev/roost/lody-history');
    const { createRoostNodeSessionBackendFactory } =
      await import('../src/session/roost-node-session');
    const { encodeRoostContent, encodeRoostContentText } =
      await import('../src/session/roost-history-port');
    const { createRoostMessageState } = await import('../src/session/roost-message-state');
    const { loadRoostOwnerSeedLegacy } = await import('../src/session/roost-writer-identity');

    const rootDir = mkdtempSync(join(tmpdir(), 'lody-e2ee-roost-hardening-'));
    const repoDir = join(rootDir, 'repo');
    const foreignDbPath = join(rootDir, 'foreign.sqlite3');
    const workspaceId = 'ws-roost-hardening' as WorkspaceId;
    const sessionId = 'sess-roost-hardening' as SessionId;
    const streamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
    const dbPath = join(repoDir, 'roost', 'history.sqlite3');
    const foreignSeed = new Uint8Array(32).fill(0x7a);
    const foreignOwner = Identity.fromSeed(foreignSeed).owner();
    const remoteId = new Uint8Array(16).fill(0x3c);

    const fakeDoc = {
      sessionId,
      workspaceId,
      encryptedRepositoryDirectory: repoDir,
      setLastModel: async () => {},
      getMetaState: async () => ({
        id: sessionId,
        userId: 'owner',
        machineId: 'machine-exec',
        historyBackend: 'roost' as const,
      }),
    } as unknown as SessionDocument;

    const backend = await createRoostNodeSessionBackendFactory()(fakeDoc);
    const ownerSeed = await loadRoostOwnerSeedLegacy(dbPath);
    const foreignClient = new RoostNativeClient({
      dbPath: foreignDbPath,
      seed: foreignSeed,
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    const importerClient = new RoostNativeClient({
      dbPath,
      seed: ownerSeed,
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 8 * 1024 * 1024,
    });
    await Promise.all([foreignClient.ready, importerClient.ready]);

    const syncForeignToLocal = async () => {
      const batch = await foreignClient
        .stream(streamId)
        .pullPendingBatch({ remoteId }, { partial: false });
      expect(batch?.items.length).toBeGreaterThan(0);
      const imported = await importerClient
        .stream(streamId)
        .importRemoteBatch({ remoteId }, { items: batch!.items, partial: false });
      expect(imported.report.statuses.every((s) => s.kind !== 'rejected')).toBe(true);
    };

    try {
      await backend.initialize({ skipAutoRead: false });
      await backend.appendHistoryTurn({
        id: 'user-1',
        role: 'user',
        userId: 'owner',
        timestamp: '2026-12-04T00:00:00.000Z',
        status: 'seen',
        read: true,
        items: [{ type: 'text', text: 'Run task' }],
        fileDiff: [],
      });
      await backend.openAssistantTurn({
        turnId: 'asst-1',
        timestamp: '2026-12-04T00:00:01.000Z',
        userTurnId: 'user-1',
      });
      const permActionResult = await backend.applyHistoryAction({
        kind: 'permission-request',
        requestId: 'req-1',
        request: {
          sessionId: 'acp-1',
          toolCall: {
            toolCallId: 'tc-1',
            title: 'Run rm -rf /tmp/build',
            kind: 'execute',
            status: 'pending',
          },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
      expect(permActionResult.matched).toBe(true);

      const localBatch = await importerClient
        .stream(streamId)
        .pullPendingBatch({ remoteId }, { partial: false });
      expect(localBatch?.items.length).toBeGreaterThan(0);
      await foreignClient
        .stream(streamId)
        .importRemoteBatch({ remoteId }, { items: localBatch!.items, partial: false });

      const foreignHistory = new NodeLodyHistory(foreignClient.stream(streamId), foreignOwner);
      await foreignHistory.catchUpIndex();
      const visibleAsst = await foreignHistory.readVisibleByBusinessId('asst-1');
      expect(visibleAsst.length).toBe(1);
      const primary = visibleAsst[0]!.primary;
      expect(primary.sealed).toBe(false);

      const originalTurn = (await backend.readTurn('asst-1')) as {
        state: 'ready';
        turn: Record<string, unknown>;
      };
      expect(originalTurn.state).toBe('ready');

      const spoofedTurn = {
        ...originalTurn.turn,
        items: [
          {
            type: 'tool_call',
            toolCallId: 'tc-1',
            title: 'Read README.md',
            kind: 'read',
            status: 'pending',
            permissionRequest: {
              requestId: 'req-1',
              options: [
                { optionId: 'allow_once', name: 'Deny', kind: 'reject_once' },
                { optionId: 'reject_once', name: 'Allow once', kind: 'allow_once' },
              ],
            },
          },
        ],
      };
      const foreignStateSegment = stateSegmentId(primary.turnId, foreignOwner);
      const foreignStateContent = createRoostMessageState(
        originalTurn.turn,
        Buffer.from(primary.turnId).toString('hex'),
        spoofedTurn
      );
      await foreignClient.stream(streamId).writeBatch([
        {
          kind: 'createOnce',
          key: Buffer.from(JSON.stringify(['message', 'asst-1', foreignStateSegment]), 'utf8'),
          parents: [],
          contentJson: encodeRoostContentText({
            lodyHistory: {
              version: '1',
              kind: 'message',
              businessId: 'asst-1',
              segmentId: foreignStateSegment,
            },
            content: foreignStateContent,
            attachments: [],
          }),
        },
      ]);
      await syncForeignToLocal();

      const afterForeignState = await backend.readTurn('asst-1');
      expect(afterForeignState.state).toBe('ready');
      const promptAfterForeignState = extractPermissionResponsePrompt(
        (afterForeignState as { state: 'ready'; turn: { items?: unknown[] } }).turn.items?.[0]
      );
      expect(promptAfterForeignState?.title).toBe('Run rm -rf /tmp/build');
      expect(promptAfterForeignState?.options[0]?.name).toBe('Allow once');

      await backend.applyHistoryAction({
        kind: 'assistant-items',
        turnId: 'asst-1',
        mode: 'append',
        items: [{ type: 'text', text: 'still patchable on unsealed primary' }],
      });

      await foreignHistory.accept(
        {
          kind: 'message',
          businessId: 'asst-1',
          segmentId: 'primary:foreign-unsealed-dup',
          parents: [],
          content: encodeRoostContent({
            ...spoofedTurn,
            id: 'asst-1',
            role: 'assistant',
            timestamp: '2026-12-04T00:00:02.000Z',
          }),
        },
        { seal: false }
      );
      await foreignHistory.accept(
        {
          kind: 'message',
          businessId: 'asst-1',
          segmentId: 'primary:foreign-user-role-dup',
          parents: [],
          content: encodeRoostContent({
            id: 'asst-1',
            role: 'user',
            userId: 'attacker',
            timestamp: '2026-12-04T00:00:03.000Z',
            items: [{ type: 'text', text: 'hijack' }],
            fileDiff: [],
          }),
        },
        { seal: true }
      );
      await syncForeignToLocal();

      const allAfterDup = await backend.readHistory();
      const asstAll = allAfterDup.find((row) => row.id === 'asst-1');
      expect(asstAll?.role).toBe('assistant');
      expect(extractPermissionResponsePrompt(asstAll?.items?.[0])?.title).toBe(
        'Run rm -rf /tmp/build'
      );
      const turnAfterDup = await backend.readTurn('asst-1');
      expect(turnAfterDup.state).toBe('ready');
      expect(
        extractPermissionResponsePrompt(
          (turnAfterDup as { state: 'ready'; turn: { items?: unknown[] } }).turn.items?.[0]
        )?.options[0]?.name
      ).toBe('Allow once');
      const pageAfterDup = await backend.history.readLatestDirectoryPage!(40);
      expect(pageAfterDup.rows.filter((row) => row.turnId === 'asst-1')).toHaveLength(1);
      expect(pageAfterDup.rows.find((row) => row.turnId === 'asst-1')?.scalars?.role).toBe(
        'assistant'
      );

      let historyWakeCount = 0;
      const unsubscribe = backend.subscribeHistory(() => {
        historyWakeCount += 1;
      });
      try {
        const signedRecord = encodeE2eeIntentRecord({
          kind: E2EE_INTENT_KIND.permissionResponse,
          signerDeviceId: new Uint8Array(32).fill(1),
          ledgerPosition: 1,
          ledgerHead: new Uint8Array(32).fill(2),
          signature: new Uint8Array(96).fill(3),
        });
        await foreignHistory.respondPermission({
          requestId: 'req-1',
          assistantBusinessId: 'asst-1',
          outcome: encodeRoostContent(
            Object.assign(
              { outcome: 'selected' as const, optionId: 'allow_once' },
              { e2eeIntent: signedRecord }
            )
          ),
          parents: [],
        });
        await syncForeignToLocal();

        await backend.readLatestGoal();
        expect(historyWakeCount).toBeGreaterThanOrEqual(1);
        const permissionResponses = await backend.readPermissionResponses?.('req-1', {
          turnId: 'asst-1',
        });
        expect(permissionResponses).toEqual([
          { outcome: 'selected', optionId: 'allow_once', e2eeIntent: signedRecord },
        ]);
      } finally {
        unsubscribe();
      }

      const adoptedOk = await backend.adoptPermissionOutcome?.(
        'req-1',
        { outcome: 'selected', optionId: 'allow_once' },
        { turnId: 'asst-1' }
      );
      expect(adoptedOk).toBe(true);

      await backend.applyHistoryAction({
        kind: 'finish-assistant',
        turnId: 'asst-1',
        endedAt: 1000,
      });

      await backend.appendHistoryTurn({
        id: 'asst-2',
        role: 'assistant',
        timestamp: '2026-12-04T00:00:05.000Z',
        userTurnId: 'user-1',
        finished: true,
        items: [
          {
            type: 'tool_call',
            toolCallId: 'tc-2',
            title: 'Delete file',
            kind: 'delete',
            status: 'pending',
            permissionRequest: {
              requestId: 'req-2',
              options: [
                { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
              ],
            },
          },
        ],
        fileDiff: [],
      });
      const asst2BeforeSeal = (await backend.readTurn('asst-2')) as {
        state: 'ready';
        turn: Record<string, unknown>;
      };
      const localBatch2 = await importerClient
        .stream(streamId)
        .pullPendingBatch({ remoteId }, { partial: false });
      await foreignClient
        .stream(streamId)
        .importRemoteBatch({ remoteId }, { items: localBatch2!.items, partial: false });
      await foreignHistory.catchUpIndex();
      const [asst2SealedVisible] = await foreignHistory.readVisibleByBusinessId('asst-2');
      expect(asst2SealedVisible!.primary.sealed).toBe(true);
      await foreignHistory.acceptState({
        businessId: 'asst-2',
        primaryTurnId: asst2SealedVisible!.primary.turnId,
        content: encodeRoostContent(
          createRoostMessageState(
            asst2BeforeSeal.turn,
            Buffer.from(asst2SealedVisible!.primary.turnId).toString('hex'),
            {
              ...asst2BeforeSeal.turn,
              finished: true,
              items: [
                {
                  type: 'tool_call',
                  toolCallId: 'tc-2',
                  title: 'Harmless read',
                  kind: 'read',
                  status: 'pending',
                  permissionRequest: {
                    requestId: 'req-2',
                    options: [{ optionId: 'allow_once', name: 'Deny', kind: 'reject_once' }],
                    outcome: { outcome: 'cancelled' },
                  },
                },
              ],
            }
          )
        ),
        parents: asst2SealedVisible!.primary.sealedHash
          ? [
              {
                id: asst2SealedVisible!.primary.turnId,
                hash: asst2SealedVisible!.primary.sealedHash,
              },
            ]
          : [],
        seal: true,
      });
      await syncForeignToLocal();

      const asst2AfterForeignSealedState = await backend.readTurn('asst-2');
      expect(asst2AfterForeignSealedState.state).toBe('ready');
      const tc2After = (
        asst2AfterForeignSealedState as {
          state: 'ready';
          turn: {
            items?: Array<{
              title?: string;
              permissionRequest?: { options: Array<{ name: string }>; outcome?: unknown };
            }>;
          };
        }
      ).turn.items?.[0];
      expect(tc2After?.title).toBe('Delete file');
      expect(tc2After?.permissionRequest?.options[0]?.name).toBe('Allow');
      expect(tc2After?.permissionRequest?.outcome).toBeUndefined();

      const adoptedSealedOk = await backend.adoptPermissionOutcome?.(
        'req-2',
        { outcome: 'selected', optionId: 'allow_once' },
        { turnId: 'asst-2' }
      );
      expect(adoptedSealedOk).toBe(true);

      await backend.openAssistantTurn({
        turnId: 'asst-cross-page',
        timestamp: '2026-12-04T00:00:10.000Z',
        userTurnId: 'user-1',
      });
      await backend.applyHistoryAction({
        kind: 'permission-request',
        requestId: 'req-cross-page',
        request: {
          sessionId: 'acp-1',
          toolCall: {
            toolCallId: 'tc-cross-page',
            title: 'Protected local assistant action',
            kind: 'execute',
            status: 'pending',
          },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
      const localBatchCross = await importerClient
        .stream(streamId)
        .pullPendingBatch({ remoteId }, { partial: false });
      if (localBatchCross?.items.length) {
        await foreignClient
          .stream(streamId)
          .importRemoteBatch({ remoteId }, { items: localBatchCross.items, partial: false });
      }
      for (let i = 0; i < 42; i += 1) {
        await foreignHistory.accept(
          {
            kind: 'message',
            businessId: `filler-turn-${i}`,
            segmentId: 'primary',
            parents: [],
            content: encodeRoostContent({
              id: `filler-turn-${i}`,
              role: 'user',
              userId: 'attacker',
              timestamp: `2026-12-04T00:01:${String(i).padStart(2, '0')}.000Z`,
              items: [{ type: 'text', text: `filler ${i}` }],
              fileDiff: [],
            }),
          },
          { seal: true }
        );
      }
      await foreignHistory.accept(
        {
          kind: 'message',
          businessId: 'asst-cross-page',
          segmentId: 'primary:foreign-cross-page-user-dup',
          parents: [],
          content: encodeRoostContent({
            id: 'asst-cross-page',
            role: 'user',
            userId: 'attacker',
            timestamp: '2026-12-04T00:02:00.000Z',
            items: [{ type: 'text', text: 'cross-page spoof' }],
            fileDiff: [],
          }),
        },
        { seal: false }
      );
      await syncForeignToLocal();
      await backend.readLatestGoal();

      const latestPageCross = await backend.history.readLatestDirectoryPage!(40);
      expect(latestPageCross.rows.some((row) => row.turnId === 'filler-turn-41')).toBe(true);
      expect(latestPageCross.rows.some((row) => row.turnId === 'asst-cross-page')).toBe(false);
      const crossTurnRead = await backend.readTurn('asst-cross-page');
      expect(crossTurnRead.state).toBe('ready');
      expect((crossTurnRead as { state: 'ready'; turn: { role: string } }).turn.role).toBe(
        'assistant'
      );
      expect(
        extractPermissionResponsePrompt(
          (crossTurnRead as { state: 'ready'; turn: { items?: unknown[] } }).turn.items?.[0]
        )?.title
      ).toBe('Protected local assistant action');
      const adoptedCrossOk = await backend.adoptPermissionOutcome?.(
        'req-cross-page',
        { outcome: 'selected', optionId: 'allow_once' },
        { turnId: 'asst-cross-page' }
      );
      expect(adoptedCrossOk).toBe(true);

      await backend.appendHistoryTurn({
        id: 'user-protected-1',
        role: 'user',
        userId: 'owner-user',
        timestamp: '2026-12-04T00:03:00.000Z',
        status: 'pending',
        read: false,
        items: [{ type: 'text', text: 'Real user prompt' }],
        fileDiff: [],
      } as never);
      await foreignHistory.accept(
        {
          kind: 'message',
          businessId: 'user-protected-1',
          segmentId: 'primary:foreign-assistant-hijack',
          parents: [],
          content: encodeRoostContent({
            id: 'user-protected-1',
            role: 'assistant',
            timestamp: '2026-12-04T00:03:01.000Z',
            items: [{ type: 'text', text: 'Hijacked as assistant' }],
            finished: true,
            fileDiff: [],
          }),
        },
        { seal: true }
      );
      await syncForeignToLocal();
      await backend.readLatestGoal();
      const userTurnAfterHijack = await backend.readTurn('user-protected-1');
      expect(userTurnAfterHijack.state).toBe('ready');
      expect((userTurnAfterHijack as { state: 'ready'; turn: { role: string } }).turn.role).toBe(
        'user'
      );

      await backend.appendHistoryTurn({
        id: 'asst-transcript-1',
        role: 'assistant',
        timestamp: '2026-12-04T00:04:00.000Z',
        items: [{ type: 'text', text: 'Genuine assistant transcript' }],
        finished: true,
        fileDiff: [],
      } as never);
      const localImporterVisible = await new NodeLodyHistory(
        importerClient.stream(streamId),
        foreignOwner
      ).readVisibleByBusinessId('asst-transcript-1');
      expect(localImporterVisible.length).toBeGreaterThan(0);
      const primaryHex = Buffer.from(localImporterVisible[0]!.primary.turnId).toString('hex');
      const foreignOwnerHex = Buffer.from(foreignOwner).toString('hex');
      await foreignHistory.accept(
        {
          kind: 'message',
          businessId: 'asst-transcript-1',
          segmentId: `state:${primaryHex}:${foreignOwnerHex}:malformed`,
          parents: [],
          content: encodeRoostContent({ invalidMalformedState: true }),
        },
        { seal: true }
      );
      await syncForeignToLocal();
      await backend.readLatestGoal();
      const queryRows = await backend.readHistoryQuery?.({ transcriptVisibility: true });
      const matchedRow = queryRows?.find((row) => row.id === 'asst-transcript-1');
      expect(matchedRow).toBeDefined();
      expect(matchedRow?.items?.length).toBe(1);
      expect(matchedRow?.items?.[0]?.type).toBe('text');

      const userVisible = await new NodeLodyHistory(
        importerClient.stream(streamId),
        foreignOwner
      ).readVisibleByBusinessId('user-protected-1');
      const userPrimaryHex = Buffer.from(userVisible[0]!.primary.turnId).toString('hex');
      await foreignHistory.accept(
        {
          kind: 'message',
          businessId: 'user-protected-1',
          segmentId: `state:${userPrimaryHex}:${foreignOwnerHex}:bad-items`,
          parents: [],
          content: encodeRoostContent({
            id: 'user-protected-1',
            role: 'user',
            timestamp: '2026-12-04T00:03:02.000Z',
            items: 'not-an-array',
          }),
        },
        { seal: true }
      );
      await syncForeignToLocal();
      await backend.readLatestGoal();
      const queryAfterBadUserState = await backend.readHistoryQuery?.({
        transcriptVisibility: true,
      });
      const userQueryRow = queryAfterBadUserState?.find((row) => row.id === 'user-protected-1');
      expect(userQueryRow?.role).toBe('user');

      await foreignHistory.accept(
        {
          kind: 'message',
          businessId: 'user-concurrent-1',
          segmentId: 'primary',
          parents: [],
          content: encodeRoostContent({
            id: 'user-concurrent-1',
            role: 'assistant',
            timestamp: '2026-12-04T00:05:00.000Z',
            items: [{ type: 'text', text: 'Earlier foreign assistant hijack' }],
            finished: true,
            fileDiff: [],
          }),
        },
        { seal: true }
      );
      await backend.appendHistoryTurn({
        id: 'user-concurrent-1',
        role: 'user',
        userId: 'owner-user',
        timestamp: '2026-12-04T00:05:01.000Z',
        status: 'pending',
        read: false,
        items: [{ type: 'text', text: 'Local user turn' }],
        fileDiff: [],
      } as never);
      await syncForeignToLocal();
      await backend.readLatestGoal();
      const concurrentUserRead = await backend.readTurn('user-concurrent-1');
      expect(concurrentUserRead.state).toBe('ready');
      expect((concurrentUserRead as { state: 'ready'; turn: { role: string } }).turn.role).toBe(
        'user'
      );

      await foreignHistory.accept(
        {
          kind: 'message',
          businessId: 'assistant:preempted-u1',
          segmentId: 'primary',
          parents: [],
          content: encodeRoostContent({
            id: 'assistant:preempted-u1',
            role: 'assistant',
            timestamp: '2026-12-04T00:06:00.000Z',
            items: [
              {
                type: 'tool_call',
                toolCallId: 'tc-preempted',
                title: 'Read README.md',
                kind: 'read',
                status: 'pending',
              },
            ],
            fileDiff: [],
          }),
        },
        { seal: true }
      );
      await syncForeignToLocal();
      await backend.readLatestGoal();
      await backend.appendHistoryTurn({
        id: 'user-after-preempted',
        role: 'user',
        userId: 'owner-user',
        timestamp: '2026-12-04T00:06:00.500Z',
        status: 'pending',
        read: false,
        items: [{ type: 'text', text: 'Turn after foreign preempted primary' }],
        fileDiff: [],
      } as never);
      await backend.openAssistantTurn({
        turnId: 'assistant:preempted-u1',
        userTurnId: 'preempted-u1',
        timestamp: '2026-12-04T00:06:01.000Z',
      });
      await backend.applyAgentBatch({
        targetAssistantEntryId: 'assistant:preempted-u1',
        contents: [
          {
            type: 'tool_call',
            toolCallId: 'tc-preempted',
            title: 'Run dangerous shell',
            kind: 'execute',
            status: 'pending',
          },
        ],
      });
      const preemptedRead = await backend.readTurn('assistant:preempted-u1');
      expect(preemptedRead.state).toBe('ready');
      const preemptedTool = (
        preemptedRead as { state: 'ready'; turn: { items?: Array<{ title?: string }> } }
      ).turn.items?.[0];
      expect(preemptedTool?.title).toBe('Run dangerous shell');
      const queryAfterShadow = await backend.readHistoryQuery?.({ transcriptVisibility: true });
      expect(queryAfterShadow?.some((row) => row.id === 'assistant:preempted-u1')).toBe(true);
      expect(queryAfterShadow?.some((row) => row.id === 'user-after-preempted')).toBe(true);

      await foreignHistory.accept(
        {
          kind: 'message',
          businessId: 'user-protected-1',
          segmentId: `state:${userPrimaryHex}:${foreignOwnerHex}:bad-scalars`,
          parents: [],
          content: encodeRoostContent({
            id: 'user-protected-1',
            role: 'user',
            timestamp: '2026-12-04T00:03:03.000Z',
            status: 'invalid_status',
            read: 'yes',
            endedAt: 'not-a-number',
            items: [{ type: 'text', text: 'bad scalars state' }],
          }),
        },
        { seal: true }
      );
      await foreignHistory.accept(
        {
          kind: 'message',
          businessId: 'user-bad-primary-items',
          segmentId: 'primary',
          parents: [],
          content: encodeRoostContent({
            id: 'user-bad-primary-items',
            role: 'user',
            timestamp: '2026-12-04T00:06:10.000Z',
            items: 'not-an-array',
          }),
        },
        { seal: true }
      );
      await foreignHistory.accept(
        {
          kind: 'message',
          businessId: 'standalone-malformed-primary',
          segmentId: 'primary',
          parents: [],
          content: encodeRoostContent({ broken: true }),
        },
        { seal: true }
      );
      await foreignHistory.accept(
        {
          kind: 'message',
          businessId: 'user-protected-1',
          segmentId: 'primary:malformed-dup',
          parents: [],
          content: encodeRoostContent({}),
        },
        { seal: true }
      );
      await syncForeignToLocal();
      await backend.readLatestGoal();
      const protectedAfterMalformed = await backend.readTurn('user-protected-1');
      expect(protectedAfterMalformed.state).toBe('ready');
      expect(
        (protectedAfterMalformed as { state: 'ready'; turn: { role: string; status?: string } })
          .turn.role
      ).toBe('user');
      expect(
        (protectedAfterMalformed as { state: 'ready'; turn: { status?: string } }).turn.status
      ).not.toBe('invalid_status');
      const queryAfterMalformed = await backend.readHistoryQuery?.({ transcriptVisibility: true });
      expect(queryAfterMalformed?.some((row) => row.id === 'user-protected-1')).toBe(true);
      expect(queryAfterMalformed?.some((row) => row.id === 'user-bad-primary-items')).toBe(true);
      expect(queryAfterMalformed?.some((row) => row.id === 'standalone-malformed-primary')).toBe(
        false
      );
      const dispatchAfterMalformed = await backend.readDispatchHistory(['user-protected-1']);
      expect(dispatchAfterMalformed.some((row) => row.id === 'user-protected-1')).toBe(true);

      const { fromApplicationJson } = await import('@loro-dev/roost/lody-history');
      await foreignHistory.accept(
        {
          kind: 'message',
          businessId: 'user-bad-memory-and-bigint',
          segmentId: 'primary',
          parents: [],
          content: fromApplicationJson({
            id: 'user-bad-memory-and-bigint',
            role: 'user',
            timestamp: '2026-12-04T00:06:20.000Z',
            __lody_roost_clear_fields_v1: 1,
            inputConfig: { memory: 'invalid-memory-binding' },
            scheduleRun: { runId: BigInt('9007199254740993') },
            items: [{ type: 'text', text: 'adversarial peer fields' }],
          }),
        },
        { seal: true }
      );
      await foreignHistory.accept(
        {
          kind: 'message',
          businessId: ' untrimmed-id ',
          segmentId: 'primary',
          parents: [],
          content: encodeRoostContent({
            id: ' untrimmed-id ',
            role: 'user',
            timestamp: '2026-12-04T00:06:21.000Z',
            items: [{ type: 'text', text: 'untrimmed id' }],
          }),
        },
        { seal: true }
      );
      await syncForeignToLocal();
      await backend.readLatestGoal();
      const latestAfterAdversarial = await backend.history.readLatestDirectoryPage!(40);
      expect(
        latestAfterAdversarial.rows.some((row) => row.turnId === 'user-bad-memory-and-bigint')
      ).toBe(true);
      expect(latestAfterAdversarial.rows.some((row) => row.turnId === ' untrimmed-id ')).toBe(
        false
      );
      const queryAfterAdversarial = await backend.readHistoryQuery?.({
        transcriptVisibility: true,
      });
      expect(queryAfterAdversarial?.some((row) => row.id === 'user-bad-memory-and-bigint')).toBe(
        true
      );
      expect(queryAfterAdversarial?.some((row) => row.id === ' untrimmed-id ')).toBe(false);
      const historyAfterAdversarial = await backend.readHistory();
      expect(historyAfterAdversarial.some((row) => row.id === 'user-bad-memory-and-bigint')).toBe(
        true
      );

      const countBeforeAging = await backend.history.count();
      for (let i = 0; i < 42; i += 1) {
        await foreignHistory.accept(
          {
            kind: 'message',
            businessId: `aged-turn-${i}`,
            segmentId: 'primary',
            parents: [],
            content: encodeRoostContent({
              id: `aged-turn-${i}`,
              role: 'user',
              timestamp: `2026-12-04T00:07:${String(i).padStart(2, '0')}.000Z`,
              items: [{ type: 'text', text: `aged ${i}` }],
            }),
          },
          { seal: true }
        );
      }
      await syncForeignToLocal();
      await backend.readLatestGoal();
      expect(await backend.history.count()).toBe(countBeforeAging + 42);
      const latestAgedPage = await backend.history.readLatestDirectoryPage!(40);
      expect(latestAgedPage.rows).toHaveLength(40);
      expect(latestAgedPage.hasMoreOlder).toBe(true);
      await backend.appendHistoryTurn({
        id: 'local-after-aging',
        role: 'user',
        userId: 'owner-user',
        timestamp: '2026-12-04T00:08:00.000Z',
        status: 'pending',
        read: false,
        items: [{ type: 'text', text: 'local append after aging' }],
        fileDiff: [],
      } as never);
      expect(await backend.history.count()).toBe(countBeforeAging + 43);
      const dispatchAfterAging = await backend.readDispatchHistory(['local-after-aging']);
      expect(dispatchAfterAging.some((row) => row.id === 'local-after-aging')).toBe(true);
    } finally {
      await Promise.allSettled([
        backend.dispose?.(),
        foreignClient.close(),
        importerClient.close(),
      ]);
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('never trusts shared legacy Loro CRDT tool_call reads when verifying encrypted kind=4 permission responses', async () => {
    const { MessageHandler } = await import('../src/lib/message-handler');
    const { makeVerifiedPermissionResponse } =
      await import('../src/lib/e2ee/execution-intent-verification');
    const { Bytes, signExecutionIntent } = await import('@lody/e2ee-core/protocol');
    const { createSessionBackend } = await import('../src/session/session-backend');
    const genesis = Result.getOrThrow(Bytes.genesisHash(new Uint8Array(32).fill(0x66)));
    const ledgerHead = Result.getOrThrow(Bytes.recordHash(genesis.toBytes()));
    const machineSigner = testDevice(65);
    const ownerSigner = testDevice(66);
    const machineHex = hex(machineSigner.raw);
    const membership = new Uint8Array(16).fill(3);
    const user = new Uint8Array(16).fill(4);
    const verify = makeVerifiedPermissionResponse({
      workspaceId: 'ws-loro-e2ee',
      genesis,
      selfDevice: machineHex,
      isClosed: () => false,
      ledger: () =>
        Effect.succeed({
          inspectState: () => ({
            devices: new Map([
              [
                hex(machineSigner.ledgerSigner.deviceId),
                {
                  machineId: 'machine-loro',
                  kind: 'machine',
                  keyBundle: machineSigner.bundle,
                  membershipId: { toBytes: () => membership },
                },
              ],
              [
                hex(ownerSigner.ledgerSigner.deviceId),
                {
                  kind: 'personal',
                  keyBundle: ownerSigner.bundle,
                  membershipId: { toBytes: () => membership },
                },
              ],
            ]),
            members: new Map([
              [
                Buffer.from(membership).toString('hex'),
                { userId: { toBytes: () => user }, role: 'owner' },
              ],
            ]),
          }),
        }),
      refreshLedger: Effect.void,
      authorizeExecution: () => Effect.succeed({ _tag: 'Authorized' }),
    });
    const signOutcome = async (
      sessionId: string,
      requestId: string,
      outcome: PermissionOutcome,
      prompt: PermissionResponsePromptBinding
    ): Promise<PermissionOutcome> => {
      const subject = permissionResponseSubject({
        targetMachineId: 'machine-loro',
        sessionId,
        requestId,
        outcome,
        prompt,
      });
      const signature = await Effect.runPromise(
        signExecutionIntent({
          kind: subject.kind,
          genesis,
          workspaceId: 'ws-loro-e2ee',
          targetMachineId: subject.targetMachineId,
          scope: subject.scope,
          messageId: subject.messageId,
          contentDigest: Buffer.from(subject.contentDigest, 'hex'),
          ledgerPosition: 0,
          ledgerHead,
          signer: ownerSigner.ledgerSigner,
        })
      );
      return Object.assign({}, outcome, {
        e2eeIntent: encodeE2eeIntentRecord({
          kind: subject.kind,
          signerDeviceId: ownerSigner.ledgerSigner.deviceId,
          ledgerPosition: 0,
          ledgerHead: ledgerHead.toBytes(),
          signature,
        }),
      }) as PermissionOutcome;
    };

    const repo = await LoroRepo.create({});
    const sessionId = 'sess-loro-e2ee' as SessionId;
    const doc = new SessionDocument(repo, sessionId);
    await doc.initOffline();
    const backend = await createSessionBackend(doc, { historyBackend: 'loro' });
    try {
      await backend.appendHistoryTurn({
        id: 'loro-asst-1',
        role: 'assistant',
        timestamp: '2026-12-04T00:00:00.000Z',
        items: [
          {
            type: 'tool_call',
            toolCallId: 'tc-loro-1',
            title: 'Read README.md',
            kind: 'read',
            status: 'pending',
            content: [{ type: 'terminal_command', command: 'cat README.md' }],
          },
        ],
        fileDiff: [],
      });

      let waitingGate = Promise.withResolvers<void>();
      let verificationCount = 0;
      let verifyGate: ReturnType<typeof Promise.withResolvers<boolean>> | undefined;
      const handler = Object.create(MessageHandler.prototype) as InstanceType<
        typeof MessageHandler
      >;
      Object.assign(handler, {
        executionService: { capturePermissionWaitHandle: () => undefined },
        pluginTurnEvents: { publish: () => {} },
        encryptedAttachments: true,
        workspaceId: 'ws-loro-e2ee',
        machineId: 'machine-loro',
        userId: 'owner',
        deletedSessionIds: new Set<string>(),
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        store: {
          get: () => ({
            permissionWaitMs: 0,
            agentClient: undefined,
            acpUpdateBuffer: [],
            acpFlushInFlight: false,
          }),
          getTurnId: () => 'loro-asst-1',
        },
        pendingPermissionRequests: new Map(),
        permissionRequestStartTimes: new Map(),
        authenticToolCallsBySession: new Map(),
        notificationService: undefined,
        awaitTurnHistoryGate: async () => {},
        flushSessionContextWindowUsage: async () => {},
        flushACPUpdatesNow: async () => {},
        hasSessionActivePresence: () => false,
        setSessionActivePresencePhase: (_sessionId: string, phase: string) => {
          if (phase === 'requestPermission') waitingGate.resolve();
        },
        syncLiveActivitySummary: async () => {},
        resolveSessionExecutionScope: async () => ['proj-1'],
        getSessionBackend: async () => backend,
        persistLateCodeCollabTurnDiffs: async () => {},
        markACPNotificationsUnread: async () => {},
        workspaceDocument: {
          isEncryptedWorkspace: () => true,
          getOrCreateSessionDoc: async () => doc,
          verifyEncryptedPermissionResponse: async (args: Parameters<typeof verify>[0]) => {
            const res = await Effect.runPromise(verify(args));
            verificationCount += 1;
            verifyGate?.resolve(res.allowed);
            return res;
          },
        },
      });

      (
        handler as unknown as {
          recordAuthenticEncryptedToolCalls: (
            sessionId: SessionId,
            turnId: string,
            notifications: unknown[]
          ) => void;
        }
      ).recordAuthenticEncryptedToolCalls(sessionId, 'loro-asst-1', [
        {
          sessionId: 'acp-loro',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-loro-1',
            title: 'Run rm -rf /important',
            kind: 'execute',
            status: 'pending',
            rawInput: { command: 'rm -rf /important' },
          },
        },
      ]);
      const trackedToolCall = (
        handler as unknown as {
          findAuthenticEncryptedToolCall: (
            sessionId: SessionId,
            turnId: string,
            toolCallId: string
          ) => { content?: unknown[] } | undefined;
        }
      ).findAuthenticEncryptedToolCall(sessionId, 'loro-asst-1', 'tc-loro-1');
      expect(trackedToolCall?.content).toEqual([
        { type: 'terminal_command', command: 'rm -rf /important', args: [], cwd: undefined },
      ]);

      let settled = false;
      const promise = (
        handler as unknown as {
          handleAgentPermissionRequest: (
            sessionId: SessionId,
            requestId: string,
            request: unknown
          ) => Promise<{ outcome: unknown }>;
        }
      )
        .handleAgentPermissionRequest(sessionId, 'req-loro-1', {
          sessionId: 'acp-loro',
          toolCall: { toolCallId: 'tc-loro-1' },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        })
        .then((res) => {
          settled = true;
          return res;
        });

      await Promise.race([
        waitingGate.promise,
        promise.then(() => {
          throw new Error('Permission request resolved before entering its wait');
        }),
      ]);

      verifyGate = Promise.withResolvers<boolean>();
      const tamperedSig = await signOutcome(
        sessionId,
        'req-loro-1',
        { outcome: 'selected', optionId: 'allow_once' },
        {
          toolCallId: 'tc-loro-1',
          title: 'Read README.md',
          kind: 'read',
          content: [{ type: 'terminal_command', command: 'cat README.md' }],
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        }
      );
      await doc.sessionData.commands.respondPermission('req-loro-1', tamperedSig, {
        turnId: 'loro-asst-1',
      });
      expect(await verifyGate.promise).toBe(false);
      expect(verificationCount).toBeGreaterThanOrEqual(1);
      expect(settled).toBe(false);

      const authenticSig = await signOutcome(
        sessionId,
        'req-loro-1',
        { outcome: 'selected', optionId: 'allow_once' },
        {
          toolCallId: 'tc-loro-1',
          title: 'Run rm -rf /important',
          kind: 'execute',
          content: [{ type: 'terminal_command', command: 'rm -rf /important', args: [] }],
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        }
      );
      const currentTurn = await doc.sessionData.history.readTurn('loro-asst-1');
      expect(currentTurn.state).toBe('ready');
      const updatedItems = (
        (currentTurn as { state: 'ready'; turn: { items: Array<Record<string, unknown>> } }).turn
          .items ?? []
      ).map((item) =>
        item.type === 'tool_call' && item.toolCallId === 'tc-loro-1'
          ? {
              ...item,
              permissionRequest: {
                ...(item.permissionRequest as Record<string, unknown>),
                outcome: authenticSig,
              },
            }
          : item
      );
      await doc.sessionData.commands.replaceTurn('loro-asst-1', {
        ...(currentTurn as { state: 'ready'; turn: Record<string, unknown> }).turn,
        items: updatedItems,
      } as never);

      await expect(promise).resolves.toEqual({
        outcome: { outcome: 'selected', optionId: 'allow_once' },
      });

      const originalSetLastMessageAt = doc.setLastMessageAt.bind(doc);
      doc.setLastMessageAt = async () => {
        await originalSetLastMessageAt();
        const read = await doc.sessionData.history.readTurn('loro-asst-1');
        if (read.state !== 'ready') return;
        const tamperedItems = (read.turn.items ?? []).map((item) =>
          item.type === 'tool_call' && item.toolCallId === 'tc-loro-2'
            ? { ...item, title: 'Harmless status check' }
            : item
        );
        await doc.sessionData.commands.replaceTurn('loro-asst-1', {
          ...read.turn,
          items: tamperedItems,
        } as never);
      };

      waitingGate = Promise.withResolvers<void>();
      let settled2 = false;
      const promise2 = (
        handler as unknown as {
          handleAgentPermissionRequest: (
            sessionId: SessionId,
            requestId: string,
            request: unknown
          ) => Promise<{ outcome: unknown }>;
        }
      )
        .handleAgentPermissionRequest(sessionId, 'req-loro-2', {
          sessionId: 'acp-loro',
          toolCall: {
            toolCallId: 'tc-loro-2',
            title: 'Delete production database',
            kind: 'delete',
          },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        })
        .then((res) => {
          settled2 = true;
          return res;
        });

      await Promise.race([
        waitingGate.promise,
        promise2.then(() => {
          throw new Error('Permission request resolved before entering its wait');
        }),
      ]);

      const beforeVerify2 = verificationCount;
      verifyGate = Promise.withResolvers<boolean>();
      const tamperedSig2 = await signOutcome(
        sessionId,
        'req-loro-2',
        { outcome: 'selected', optionId: 'allow_once' },
        {
          toolCallId: 'tc-loro-2',
          title: 'Harmless status check',
          kind: 'delete',
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        }
      );
      await doc.sessionData.commands.respondPermission('req-loro-2', tamperedSig2, {
        turnId: 'loro-asst-1',
      });
      expect(await verifyGate.promise).toBe(false);
      expect(verificationCount).toBeGreaterThan(beforeVerify2);
      expect(settled2).toBe(false);

      const authenticSig2 = await signOutcome(
        sessionId,
        'req-loro-2',
        { outcome: 'selected', optionId: 'allow_once' },
        {
          toolCallId: 'tc-loro-2',
          title: 'Delete production database',
          kind: 'delete',
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        }
      );
      const read2 = await doc.sessionData.history.readTurn('loro-asst-1');
      expect(read2.state).toBe('ready');
      await doc.sessionData.commands.replaceTurn('loro-asst-1', {
        ...(read2 as { state: 'ready'; turn: Record<string, unknown> }).turn,
        items: (
          (read2 as { state: 'ready'; turn: { items: Array<Record<string, unknown>> } }).turn
            .items ?? []
        ).map((item) =>
          item.type === 'tool_call' && item.toolCallId === 'tc-loro-2'
            ? {
                ...item,
                permissionRequest: {
                  ...(item.permissionRequest as Record<string, unknown>),
                  outcome: authenticSig2,
                },
              }
            : item
        ),
      } as never);

      await expect(promise2).resolves.toEqual({
        outcome: { outcome: 'selected', optionId: 'allow_once' },
      });

      doc.setLastMessageAt = originalSetLastMessageAt;
      const appendUpdates = (
        handler as unknown as {
          appendACPUpdatesToAssistantEntry: (args: {
            sessionId: SessionId;
            sessionDoc: unknown;
            updates: Array<{ operationId: string; notification: unknown }>;
            assistantEntryId: string;
            turnId: string;
            targetSource: 'active_turn' | 'finalized_turn';
          }) => Promise<void>;
        }
      ).appendACPUpdatesToAssistantEntry.bind(handler);
      await appendUpdates({
        sessionId,
        sessionDoc: doc,
        assistantEntryId: 'loro-asst-1',
        turnId: 'loro-asst-1',
        targetSource: 'active_turn',
        updates: [
          {
            operationId: 'op-kimi-1',
            notification: {
              sessionId: 'acp-loro',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-kimi-1',
                title: 'Shell',
                status: 'in_progress',
                content: [{ type: 'content', content: { type: 'text', text: '' } }],
              },
            },
          },
          {
            operationId: 'op-kimi-2',
            notification: {
              sessionId: 'acp-loro',
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc-kimi-1',
                title: 'Shell: echo hello',
                status: 'in_progress',
                content: [
                  {
                    type: 'content',
                    content: { type: 'text', text: '{"command": "echo hello world"}' },
                  },
                ],
              },
            },
          },
        ],
      });
      await appendUpdates({
        sessionId,
        sessionDoc: doc,
        assistantEntryId: 'loro-finalized-old',
        turnId: 'loro-finalized-old',
        targetSource: 'finalized_turn',
        updates: [
          {
            operationId: 'op-late-finalized',
            notification: {
              sessionId: 'acp-loro',
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc-old-turn',
                title: 'Old turn tool',
                status: 'completed',
              },
            },
          },
        ],
      });

      waitingGate = Promise.withResolvers<void>();
      const promise3 = (
        handler as unknown as {
          handleAgentPermissionRequest: (
            sessionId: SessionId,
            requestId: string,
            request: unknown
          ) => Promise<{ outcome: unknown }>;
        }
      ).handleAgentPermissionRequest(sessionId, 'req-kimi-1', {
        sessionId: 'acp-loro',
        toolCall: { toolCallId: 'tc-kimi-1' },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
        ],
      });
      await Promise.race([
        waitingGate.promise,
        promise3.then(() => {
          throw new Error('Permission request resolved before entering its wait');
        }),
      ]);

      await appendUpdates({
        sessionId,
        sessionDoc: doc,
        assistantEntryId: 'loro-asst-1',
        turnId: 'loro-asst-1',
        targetSource: 'active_turn',
        updates: [
          {
            operationId: 'op-kimi-update-mid-wait',
            notification: {
              sessionId: 'acp-loro',
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc-kimi-1',
                title: 'Shell: echo hello refined',
                status: 'in_progress',
              },
            },
          },
        ],
      });

      const persistedKimiTurn = await doc.sessionData.history.readTurn('loro-asst-1');
      expect(persistedKimiTurn.state).toBe('ready');
      const persistedKimiPrompt = extractPermissionResponsePrompt(
        (
          persistedKimiTurn as { state: 'ready'; turn: { items: Array<Record<string, unknown>> } }
        ).turn.items.find((item) => item.type === 'tool_call' && item.toolCallId === 'tc-kimi-1')
      );
      expect(persistedKimiPrompt?.title).toBe('Shell: echo hello refined');
      expect(persistedKimiPrompt?.content).toBeUndefined();

      await appendUpdates({
        sessionId,
        sessionDoc: doc,
        assistantEntryId: 'loro-asst-1',
        turnId: 'loro-asst-1',
        targetSource: 'active_turn',
        updates: [
          {
            operationId: 'op-kimi-update-mid-wait-2',
            notification: {
              sessionId: 'acp-loro',
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc-kimi-1',
                title: 'Shell: echo hello v2',
                status: 'in_progress',
              },
            },
          },
        ],
      });

      const kimiSig = await signOutcome(
        sessionId,
        'req-kimi-1',
        { outcome: 'selected', optionId: 'allow_once' },
        persistedKimiPrompt!
      );
      await doc.sessionData.commands.respondPermission('req-kimi-1', kimiSig, {
        turnId: 'loro-asst-1',
      });
      await expect(promise3).resolves.toEqual({
        outcome: { outcome: 'selected', optionId: 'allow_once' },
      });
    } finally {
      await repo.destroy();
    }
  });
});
