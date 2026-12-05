import { describe, expect, it } from '@effect/vitest';
import {
  buildReplayPromptFromHistory,
  type ACPSessionId,
  type AgentConfigId,
  type AgentSwitchedMeta,
  type MachineId,
  type ReplayPromptResult,
  type SessionHistoryInput,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { asAgentWireSessionId, type SubmissionOutcome } from '@lody/shared/agent-domain';
import type { HistoryQueryRow, SessionTurnRead } from '@lody/shared/session-data';
import { AcpAuthenticationRequiredError } from '@/agent/agent-client';
import {
  AgentPromptRejectedBeforeInsertError,
  AgentPromptTransportAmbiguousError,
} from '@/agent/runtime/session-runtime';
import { Cause, Effect, Exit, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import {
  AgentSwitchCommitError,
  AgentSwitchHistorySyncError,
  AgentSwitchValidationError,
  CONTEXT_FREE_RESTORE_MESSAGE,
  applySwitchLaunchOverlay,
  buildAgentSwitchedHistoryEntry,
  commitTurnHandover,
  completeTurnHandover,
  prepareTurnHandover,
  shouldRetireMountedSessionForAgentIdentity,
  withPromptSubmittedHandoverFence,
  type TurnHandoverCommitPorts,
  type TurnHandoverPlan,
  type TurnHandoverPreparePorts,
} from './session-agent-switch';
import type { AgentConfigLaunchFields } from './session-launch-config-resolver';
import type { SessionConfig } from './types';

const sessionId = 'session-switch-unit' as SessionId;
const machineId = 'machine-1' as MachineId;
const workspaceId = 'ws-1' as WorkspaceId;
const codexConfigId = 'cfg-codex' as AgentConfigId;
const claudeConfigId = 'cfg-claude' as AgentConfigId;

const baseMeta: SessionMeta = {
  id: sessionId,
  machineId,
  userId: 'user-1',
  createdAt: '2026-10-01T00:00:00.000Z',
  agentConfigId: codexConfigId,
  cliType: 'builtin',
  agentType: 'codex',
  acpSessionId: 'acp-codex-1' as ACPSessionId,
};

const sampleReplay: ReplayPromptResult = {
  promptText: 'Prior summary',
  noticeMeta: {
    toCliType: 'builtin',
    toAgentType: 'claude',
    messagesIncluded: 2,
    messagesOmitted: 0,
  },
  stats: {
    messagesIncluded: 2,
    messagesOmitted: 0,
    totalChars: 13,
    truncated: false,
    filesReferenced: [],
    terminalOmitted: false,
    terminalTailApplied: false,
  },
};

const makeTargetConfig = (
  overrides: Partial<AgentConfigLaunchFields> = {}
): AgentConfigLaunchFields => ({
  id: claudeConfigId,
  machineId,
  name: 'Claude Code',
  cliType: 'builtin',
  agentType: 'claude',
  env: { TARGET_ENV: '1' },
  customAcp: undefined,
  runtimeOverrides: undefined,
  magpieGatewayUrl: undefined,
  codexAuth: undefined,
  ...overrides,
});

const makePreparePorts = (options: {
  configs?: Record<string, AgentConfigLaunchFields | null>;
  history?: HistoryQueryRow[];
  preBoundaryHistory?: HistoryQueryRow[];
  readTurn?: (turnId: string) => Promise<SessionTurnRead>;
  replay?: ReplayPromptResult;
}): TurnHandoverPreparePorts => {
  const configs = options.configs ?? {
    [codexConfigId]: {
      id: codexConfigId,
      machineId,
      name: 'Codex',
      cliType: 'builtin',
      agentType: 'codex',
      env: undefined,
      customAcp: undefined,
      runtimeOverrides: undefined,
      magpieGatewayUrl: undefined,
      codexAuth: undefined,
    },
    [claudeConfigId]: makeTargetConfig(),
  };

  return {
    sessionId,
    machineId,
    workspaceId,
    workspaceDocument: {
      repo: {
        async openFlockDoc() {
          throw new Error('unexpected flock open');
        },
      },
      async getAgentConfigById(id) {
        return configs[id] ?? null;
      },
    },
    logger: { debug: () => undefined },
    async getSessionHistoryQuery() {
      return options.history ?? [];
    },
    async readTurn(turnId) {
      if (options.readTurn) return options.readTurn(turnId);
      return { state: 'missing' } as SessionTurnRead;
    },
    async waitForReplayableHistory() {
      return options.preBoundaryHistory ?? options.history ?? [];
    },
    async buildAgentSwitchReplay() {
      return options.replay ?? sampleReplay;
    },
  };
};

describe('session-agent-switch', () => {
  it.each([
    ['missing target config', null],
    ['missing machine binding', makeTargetConfig({ machineId: undefined })],
    ['foreign machine binding', makeTargetConfig({ machineId: 'machine-2' as MachineId })],
    ['incomplete provider identity', makeTargetConfig({ agentType: undefined })],
    ['provider identity mismatch', makeTargetConfig({ agentType: 'gemini' })],
  ])('rejects invalid switch target fail-closed (%s)', async (_label, targetConfig) => {
    const exit = await Effect.runPromiseExit(
      prepareTurnHandover({
        meta: baseMeta,
        acpSessionConfig: {
          agentConfigId: claudeConfigId,
          cliType: 'builtin',
          agentType: 'claude',
        },
        executionUserTurnId: 'u-2',
        ports: makePreparePorts({
          configs: { [claudeConfigId]: targetConfig },
        }),
      })
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.squash(exit.cause);
      expect(failure).toBeInstanceOf(AgentSwitchValidationError);
    }
  });

  it('rejects a context-free switch when prior history is expected but unsynced', async () => {
    const exit = await Effect.runPromiseExit(
      prepareTurnHandover({
        meta: baseMeta,
        acpSessionConfig: {
          agentConfigId: claudeConfigId,
          cliType: 'builtin',
          agentType: 'claude',
        },
        executionUserTurnId: 'u-2',
        ports: makePreparePorts({
          preBoundaryHistory: [{ id: 'u-2', role: 'user', items: [] }],
        }),
      })
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.squash(exit.cause);
      expect(failure).toBeInstanceOf(AgentSwitchHistorySyncError);
      expect((failure as AgentSwitchHistorySyncError).message).toBe(CONTEXT_FREE_RESTORE_MESSAGE);
    }
  });

  it('reads full notice turn on recovery so empty index rows preserve expectedPriorHistory', async () => {
    const noticeMeta: AgentSwitchedMeta = {
      toCliType: 'builtin',
      toAgentType: 'claude',
      toAgentConfigId: claudeConfigId,
      messagesIncluded: 2,
    };
    const pendingMeta: SessionMeta = {
      ...baseMeta,
      agentConfigId: claudeConfigId,
      cliType: 'builtin',
      agentType: 'claude',
      acpSessionId: 'acp-claude-1' as ACPSessionId,
      pendingAgentSwitchHandover: {
        triggerUserTurnId: 'u-2',
        acpSessionId: 'acp-claude-1' as ACPSessionId,
      },
    };

    const ports = makePreparePorts({
      history: [{ id: 'agent-switched:u-2', role: 'system', items: [] }],
      preBoundaryHistory: [{ id: 'u-2', role: 'user', items: [] }],
      readTurn: async (turnId) =>
        ({
          state: 'ready',
          turn: buildAgentSwitchedHistoryEntry(noticeMeta, 1_000, 'u-2') as never,
          turnId,
        }) as SessionTurnRead,
    });

    const syncBlockedExit = await Effect.runPromiseExit(
      prepareTurnHandover({
        meta: pendingMeta,
        acpSessionConfig: {
          agentConfigId: claudeConfigId,
          cliType: 'builtin',
          agentType: 'claude',
        },
        executionUserTurnId: 'u-2',
        ports,
      })
    );

    expect(Exit.isFailure(syncBlockedExit)).toBe(true);
    if (Exit.isFailure(syncBlockedExit)) {
      const failure = Cause.squash(syncBlockedExit.cause);
      expect(failure).toBeInstanceOf(AgentSwitchHistorySyncError);
    }
  });

  it('requests clearing stale handover markers once the trigger turn is consumed or unknown', async () => {
    const pendingMeta: SessionMeta = {
      ...baseMeta,
      agentConfigId: claudeConfigId,
      cliType: 'builtin',
      agentType: 'claude',
      acpSessionId: 'acp-claude-1' as ACPSessionId,
      pendingAgentSwitchHandover: {
        triggerUserTurnId: 'u-2',
        acpSessionId: 'acp-claude-1' as ACPSessionId,
      },
    };

    const plan = await Effect.runPromise(
      prepareTurnHandover({
        meta: pendingMeta,
        acpSessionConfig: {
          agentConfigId: claudeConfigId,
          cliType: 'builtin',
          agentType: 'claude',
        },
        executionUserTurnId: 'u-3',
        ports: makePreparePorts({
          history: [{ id: 'u-2', role: 'user', status: 'delivery_unknown', items: [] }],
        }),
      })
    );

    expect(plan).toEqual({
      kind: 'none',
      clearStaleHandoverMarker: true,
    });
  });

  it.effect(
    'rolls back a newly written notice on interruption or pre-meta failure, but keeps it after meta commits',
    () =>
      Effect.gen(function* () {
        const switchPlan: Extract<TurnHandoverPlan, { readonly kind: 'switch' }> = {
          kind: 'switch',
          triggerUserTurnId: 'u-2',
          targetAgentConfigId: claudeConfigId,
          cliType: 'builtin',
          agentType: 'claude',
          fromMeta: baseMeta,
          toAgentName: 'Claude Code',
          launchOverlay: { agentConfigId: claudeConfigId },
          replay: sampleReplay,
          expectedPriorHistory: true,
        };

        let notifyNoticeStarted!: () => void;
        const noticeStarted = new Promise<void>((resolve) => {
          notifyNoticeStarted = resolve;
        });
        let resolveNoticeWrite!: () => void;
        const noticeWriteDeferred = new Promise<void>((resolve) => {
          resolveNoticeWrite = resolve;
        });
        const writePhaseEvents: string[] = [];
        const noticeWarnings: string[] = [];
        const interruptNoticeFiber = yield* Effect.forkChild(
          commitTurnHandover({
            plan: switchPlan,
            acpSessionId: 'acp-claude-0' as ACPSessionId,
            ports: {
              sessionId,
              now: () => 500,
              async writeNotice() {
                writePhaseEvents.push('writeNotice:start');
                notifyNoticeStarted();
                await noticeWriteDeferred;
                writePhaseEvents.push('writeNotice:resolved');
              },
              async removeNotice(turnId) {
                writePhaseEvents.push(`removeNotice:${turnId}`);
              },
              async commitSwitchedAgentMeta() {
                writePhaseEvents.push('commitSwitchedAgentMeta');
              },
              async persistPendingChanges() {},
              logWarn: (msg) => noticeWarnings.push(msg),
            },
          })
        );
        yield* Effect.promise(() => noticeStarted);
        const noticeInterruptWaiter = yield* Effect.forkChild(
          Fiber.interrupt(interruptNoticeFiber)
        );
        yield* Effect.yieldNow;
        resolveNoticeWrite();
        yield* Fiber.await(noticeInterruptWaiter);
        const interruptedNoticeExit = yield* Fiber.await(interruptNoticeFiber);
        expect(Exit.isFailure(interruptedNoticeExit)).toBe(true);
        if (Exit.isFailure(interruptedNoticeExit)) {
          expect(Cause.hasInterruptsOnly(interruptedNoticeExit.cause)).toBe(true);
        }
        expect(writePhaseEvents).toEqual([
          'writeNotice:start',
          'writeNotice:resolved',
          'removeNotice:agent-switched:u-2',
        ]);
        expect(noticeWarnings).toEqual([]);

        let notifyEnteredMeta!: () => void;
        const enteredMeta = new Promise<void>((resolve) => {
          notifyEnteredMeta = resolve;
        });
        let resolveMetaCommit!: () => void;
        const metaCommitDeferred = new Promise<void>((resolve) => {
          resolveMetaCommit = resolve;
        });
        const metaPhaseEvents: string[] = [];
        const warnings: string[] = [];
        const interruptMetaPorts: TurnHandoverCommitPorts = {
          sessionId,
          now: () => 1_000,
          async writeNotice() {
            metaPhaseEvents.push('writeNotice');
          },
          async removeNotice(turnId) {
            metaPhaseEvents.push(`removeNotice:${turnId}`);
          },
          async commitSwitchedAgentMeta() {
            metaPhaseEvents.push('commitMeta:start');
            notifyEnteredMeta();
            await metaCommitDeferred;
            metaPhaseEvents.push('commitMeta:resolved');
          },
          async persistPendingChanges() {
            metaPhaseEvents.push('persistPendingChanges');
          },
          logWarn: (msg) => warnings.push(msg),
        };

        const interruptedFiber = yield* Effect.forkChild(
          commitTurnHandover({
            plan: switchPlan,
            acpSessionId: 'acp-claude-1' as ACPSessionId,
            ports: interruptMetaPorts,
          })
        );
        yield* Effect.promise(() => enteredMeta);
        const metaInterruptWaiter = yield* Effect.forkChild(Fiber.interrupt(interruptedFiber));
        yield* Effect.yieldNow;
        resolveMetaCommit();
        yield* Fiber.await(metaInterruptWaiter);
        const interruptedExit = yield* Fiber.await(interruptedFiber);
        expect(Exit.isFailure(interruptedExit)).toBe(true);
        if (Exit.isFailure(interruptedExit)) {
          expect(Cause.hasInterruptsOnly(interruptedExit.cause)).toBe(true);
        }
        expect(metaPhaseEvents).toEqual(['writeNotice', 'commitMeta:start', 'commitMeta:resolved']);
        expect(warnings).toEqual([]);

        let committedPayload:
          | Parameters<TurnHandoverCommitPorts['commitSwitchedAgentMeta']>[0]
          | null = null;
        const postCommitRolledBack: string[] = [];
        const postCommitExit = yield* Effect.promise(() =>
          Effect.runPromiseExit(
            commitTurnHandover({
              plan: switchPlan,
              acpSessionId: 'acp-claude-2' as ACPSessionId,
              ports: {
                sessionId,
                now: () => 2_000,
                async writeNotice() {},
                async removeNotice(turnId) {
                  postCommitRolledBack.push(turnId);
                },
                async commitSwitchedAgentMeta(args) {
                  committedPayload = args;
                },
                async persistPendingChanges() {
                  throw new Error('flush failed after meta commit');
                },
                logWarn: (msg) => warnings.push(msg),
              },
            })
          )
        );
        expect(Exit.isFailure(postCommitExit)).toBe(true);
        expect(committedPayload?.pendingAgentSwitchHandover).toEqual({
          triggerUserTurnId: 'u-2',
          acpSessionId: 'acp-claude-2',
          expectedPriorHistory: true,
          stage: 'committed',
        });
        expect(postCommitRolledBack).toEqual([]);

        const timeoutWarnings: string[] = [];
        const timedOutFiber = yield* Effect.forkChild(
          Effect.exit(
            commitTurnHandover({
              plan: switchPlan,
              acpSessionId: 'acp-claude-3' as ACPSessionId,
              ports: {
                sessionId,
                now: () => 3_000,
                async writeNotice() {},
                removeNotice() {
                  return new Promise<void>(() => undefined);
                },
                async commitSwitchedAgentMeta() {
                  throw new Error('meta failed');
                },
                async persistPendingChanges() {},
                logWarn: (msg) => timeoutWarnings.push(msg),
              },
            })
          )
        );
        yield* TestClock.adjust('6 seconds');
        const timedOutExit = yield* Fiber.join(timedOutFiber);
        expect(Exit.isFailure(timedOutExit)).toBe(true);
        if (Exit.isFailure(timedOutExit)) {
          expect(Cause.squash(timedOutExit.cause)).toBeInstanceOf(AgentSwitchCommitError);
        }
        expect(timeoutWarnings).toHaveLength(1);
        expect(timeoutWarnings[0]).toContain('Timed out rolling back agent-switched notice');
      })
  );

  it('retires mounted sessions symmetrically and applies switch launch overlays cleanly', () => {
    expect(
      shouldRetireMountedSessionForAgentIdentity(
        { agentConfigId: claudeConfigId, cliType: 'builtin', agentType: 'codex' },
        { agentConfigId: undefined, cliType: 'builtin', agentType: 'codex' },
        { cliType: 'builtin', agentType: 'codex' }
      )
    ).toBe(true);

    expect(
      shouldRetireMountedSessionForAgentIdentity(
        { agentConfigId: codexConfigId, cliType: 'builtin', agentType: 'codex' },
        {
          ...baseMeta,
          pendingAgentSwitchHandover: {
            triggerUserTurnId: 'u-2',
            acpSessionId: 'acp-claude-1' as ACPSessionId,
          },
        },
        { agentConfigId: codexConfigId, cliType: 'builtin', agentType: 'codex' }
      )
    ).toBe(true);

    const sessionConfig: Pick<
      SessionConfig,
      'agentConfigId' | 'codexAuth' | 'env' | 'customAcp' | 'runtimeOverrides' | 'magpieGatewayUrl'
    > = {
      agentConfigId: codexConfigId,
      env: { OLD: '1' },
    };
    applySwitchLaunchOverlay(
      sessionConfig,
      { agentConfigId: claudeConfigId, env: { NEW: '2' } },
      { customAcp: { command: 'fallback-acp', args: [] } }
    );
    expect(sessionConfig).toEqual({
      agentConfigId: claudeConfigId,
      codexAuth: undefined,
      env: { NEW: '2' },
      customAcp: { command: 'fallback-acp', args: [] },
      runtimeOverrides: undefined,
      magpieGatewayUrl: undefined,
    });
  });

  it('recovers replay when persistPendingChanges fails at committed stage and finalization stamps empty finished assistant', async () => {
    const switchPlan: Extract<TurnHandoverPlan, { readonly kind: 'switch' }> = {
      kind: 'switch',
      triggerUserTurnId: 'u-2',
      targetAgentConfigId: claudeConfigId,
      cliType: 'builtin',
      agentType: 'claude',
      fromMeta: baseMeta,
      toAgentName: 'Claude Code',
      launchOverlay: { agentConfigId: claudeConfigId },
      replay: sampleReplay,
      expectedPriorHistory: true,
    };
    let committedMetaPayload:
      | Parameters<TurnHandoverCommitPorts['commitSwitchedAgentMeta']>[0]
      | undefined;

    const commitExit = await Effect.runPromiseExit(
      commitTurnHandover({
        plan: switchPlan,
        acpSessionId: 'acp-claude-committed' as ACPSessionId,
        ports: {
          sessionId,
          now: () => 5_000,
          async writeNotice() {},
          async removeNotice() {},
          async commitSwitchedAgentMeta(args) {
            committedMetaPayload = args;
          },
          async persistPendingChanges() {
            throw new Error('local persist failed before prompt');
          },
          logWarn: () => {},
        },
      })
    );
    expect(Exit.isFailure(commitExit)).toBe(true);
    expect(committedMetaPayload?.pendingAgentSwitchHandover.stage).toBe('committed');

    const pendingMeta: SessionMeta = {
      ...baseMeta,
      agentConfigId: claudeConfigId,
      cliType: 'builtin',
      agentType: 'claude',
      acpSessionId: 'acp-claude-committed' as ACPSessionId,
      pendingAgentSwitchHandover: committedMetaPayload!.pendingAgentSwitchHandover,
    };

    const recoveryPlan = await Effect.runPromise(
      prepareTurnHandover({
        meta: pendingMeta,
        acpSessionConfig: {
          agentConfigId: claudeConfigId,
          cliType: 'builtin',
          agentType: 'claude',
        },
        executionUserTurnId: 'u-3',
        ports: makePreparePorts({
          history: [
            { id: 'u-1', role: 'user', status: 'handled', items: [] },
            { id: 'agent-switched:u-2', role: 'system', items: [] },
            { id: 'u-2', role: 'user', status: 'failed', items: [] },
            { id: 'assistant:u-2', role: 'assistant', finished: true, items: [] },
          ],
          preBoundaryHistory: [{ id: 'u-1', role: 'user', items: [] }],
        }),
      })
    );

    expect(recoveryPlan).toMatchObject({
      kind: 'recover',
      triggerUserTurnId: 'u-2',
      targetAgentConfigId: claudeConfigId,
      needsNotice: false,
      expectedPriorHistory: true,
      replay: sampleReplay,
    });
  });

  it.effect(
    'withPromptSubmittedHandoverFence reverts stage on pre-start failure/interrupt and preserves prompt_submitted after prompt starts',
    () =>
      Effect.gen(function* () {
        const committedHandover = {
          triggerUserTurnId: 'u-2',
          acpSessionId: 'acp-claude-1' as ACPSessionId,
          expectedPriorHistory: true,
          stage: 'committed' as const,
        };
        let storedHandover = committedHandover as SessionMeta['pendingAgentSwitchHandover'];
        const recordedStages: Array<string | undefined> = [];
        let persistCount = 0;

        let startedBeforeAbort = false;
        const preStartExit = yield* Effect.exit(
          withPromptSubmittedHandoverFence({
            sessionId,
            handover: committedHandover,
            hasPromptStarted: () => startedBeforeAbort,
            updatePendingHandover: async (next) => {
              storedHandover = next;
              recordedStages.push(next.stage);
            },
            persistPendingChanges: async () => {
              persistCount += 1;
            },
            logWarn: () => {},
            runPrompt: Effect.fail(new Error('pre-prompt failure')),
          })
        );
        expect(Exit.isFailure(preStartExit)).toBe(true);
        expect(recordedStages).toEqual(['prompt_submitted', 'committed']);
        expect(storedHandover?.stage).toBe('committed');
        expect(persistCount).toBe(2);

        const preStartRecovery = yield* prepareTurnHandover({
          meta: {
            ...baseMeta,
            agentConfigId: claudeConfigId,
            cliType: 'builtin',
            agentType: 'claude',
            acpSessionId: 'acp-claude-1' as ACPSessionId,
            pendingAgentSwitchHandover: storedHandover,
          },
          acpSessionConfig: {
            agentConfigId: claudeConfigId,
            cliType: 'builtin',
            agentType: 'claude',
          },
          executionUserTurnId: 'u-3',
          ports: makePreparePorts({
            history: [
              { id: 'u-1', role: 'user', status: 'handled', items: [] },
              { id: 'agent-switched:u-2', role: 'system', items: [] },
              { id: 'u-2', role: 'user', status: 'failed', items: [] },
              { id: 'assistant:u-2', role: 'assistant', finished: true, items: [] },
            ],
            preBoundaryHistory: [{ id: 'u-1', role: 'user', items: [] }],
          }),
        });
        expect(preStartRecovery.kind).toBe('recover');

        let resolvePromptEntered!: () => void;
        const promptEntered = new Promise<void>((resolve) => {
          resolvePromptEntered = resolve;
        });
        const interruptStages: Array<string | undefined> = [];
        const interruptedFenceFiber = yield* Effect.forkChild(
          withPromptSubmittedHandoverFence({
            sessionId,
            handover: committedHandover,
            hasPromptStarted: () => false,
            updatePendingHandover: async (next) => {
              storedHandover = next;
              interruptStages.push(next.stage);
            },
            persistPendingChanges: async () => {},
            logWarn: () => {},
            runPrompt: Effect.sync(() => {
              resolvePromptEntered();
            }).pipe(Effect.andThen(Effect.never)),
          })
        );
        yield* Effect.promise(() => promptEntered);
        yield* Fiber.interrupt(interruptedFenceFiber);
        const interruptedFenceExit = yield* Fiber.await(interruptedFenceFiber);
        expect(Exit.isFailure(interruptedFenceExit)).toBe(true);
        if (Exit.isFailure(interruptedFenceExit)) {
          expect(Cause.hasInterruptsOnly(interruptedFenceExit.cause)).toBe(true);
        }
        expect(interruptStages).toEqual(['prompt_submitted', 'committed']);
        expect(storedHandover?.stage).toBe('committed');

        let startedAfterPrompt = false;
        const postStartExit = yield* Effect.exit(
          withPromptSubmittedHandoverFence({
            sessionId,
            handover: committedHandover,
            hasPromptStarted: () => startedAfterPrompt,
            updatePendingHandover: async (next) => {
              storedHandover = next;
            },
            persistPendingChanges: async () => {},
            logWarn: () => {},
            runPrompt: Effect.sync(() => {
              startedAfterPrompt = true;
            }).pipe(Effect.andThen(Effect.fail(new Error('transport disconnected after start')))),
          })
        );
        expect(Exit.isFailure(postStartExit)).toBe(true);
        expect(storedHandover?.stage).toBe('prompt_submitted');

        const postStartRecovery = yield* prepareTurnHandover({
          meta: {
            ...baseMeta,
            agentConfigId: claudeConfigId,
            cliType: 'builtin',
            agentType: 'claude',
            acpSessionId: 'acp-claude-1' as ACPSessionId,
            pendingAgentSwitchHandover: storedHandover,
          },
          acpSessionConfig: {
            agentConfigId: claudeConfigId,
            cliType: 'builtin',
            agentType: 'claude',
          },
          executionUserTurnId: 'u-3',
          ports: makePreparePorts({
            history: [
              { id: 'u-1', role: 'user', status: 'handled', items: [] },
              { id: 'agent-switched:u-2', role: 'system', items: [] },
              { id: 'u-2', role: 'user', status: 'failed', items: [] },
              { id: 'assistant:u-2', role: 'assistant', finished: false, items: [] },
            ],
            preBoundaryHistory: [{ id: 'u-1', role: 'user', items: [] }],
          }),
        });
        expect(postStartRecovery).toEqual({
          kind: 'none',
          clearStaleHandoverMarker: true,
        });

        let persistFailureStored = committedHandover as SessionMeta['pendingAgentSwitchHandover'];
        const persistFailureStages: Array<string | undefined> = [];
        let runPromptCalls = 0;
        const persistFailureExit = yield* Effect.exit(
          withPromptSubmittedHandoverFence({
            sessionId,
            handover: committedHandover,
            hasPromptStarted: () => false,
            updatePendingHandover: async (next) => {
              persistFailureStored = next;
              persistFailureStages.push(next.stage);
            },
            persistPendingChanges: async () => {
              throw new Error('local persist failed before prompt');
            },
            logWarn: () => {},
            runPrompt: Effect.sync(() => {
              runPromptCalls += 1;
            }),
          })
        );
        expect(runPromptCalls).toBe(0);
        expect(Exit.isFailure(persistFailureExit)).toBe(true);
        if (Exit.isFailure(persistFailureExit)) {
          expect(Cause.squash(persistFailureExit.cause)).toBeInstanceOf(AgentSwitchCommitError);
        }
        expect(persistFailureStages).toEqual(['prompt_submitted', 'committed']);
        expect(persistFailureStored?.stage).toBe('committed');

        const afterPersistFailureRecovery = yield* prepareTurnHandover({
          meta: {
            ...baseMeta,
            agentConfigId: claudeConfigId,
            cliType: 'builtin',
            agentType: 'claude',
            acpSessionId: 'acp-claude-1' as ACPSessionId,
            pendingAgentSwitchHandover: persistFailureStored,
          },
          acpSessionConfig: {
            agentConfigId: claudeConfigId,
            cliType: 'builtin',
            agentType: 'claude',
          },
          executionUserTurnId: 'u-3',
          ports: makePreparePorts({
            history: [
              { id: 'u-1', role: 'user', status: 'handled', items: [] },
              { id: 'agent-switched:u-2', role: 'system', items: [] },
              { id: 'u-2', role: 'user', status: 'failed', items: [] },
              { id: 'assistant:u-2', role: 'assistant', finished: true, items: [] },
            ],
            preBoundaryHistory: [{ id: 'u-1', role: 'user', items: [] }],
          }),
        });
        expect(afterPersistFailureRecovery).toMatchObject({
          kind: 'recover',
          triggerUserTurnId: 'u-2',
          targetAgentConfigId: claudeConfigId,
          expectedPriorHistory: true,
          replay: sampleReplay,
        });
      })
  );

  it.effect(
    'withPromptSubmittedHandoverFence reverts committed stage on initial rejected_before_insert and keeps prompt_submitted on inserted or ambiguous outcomes',
    () =>
      Effect.gen(function* () {
        const committedHandover = {
          triggerUserTurnId: 'u-2',
          acpSessionId: 'acp-claude-1' as ACPSessionId,
          expectedPriorHistory: true,
          stage: 'committed' as const,
        };
        const preBoundaryHistory: SessionHistoryInput[] = [
          {
            id: 'u-1',
            role: 'user',
            timestamp: '2026-10-01T00:00:00Z',
            fileDiff: [],
            items: [{ type: 'text', text: 'Inspect auth Header Bearer secret-token-1234567890' }],
          },
          {
            id: 'assistant:u-1',
            role: 'assistant',
            timestamp: '2026-10-01T00:00:05Z',
            fileDiff: [],
            items: [
              {
                type: 'tool_call',
                toolCallId: 'tc-1',
                status: 'completed',
                kind: 'execute',
                title: 'run-check RAW_TOOL_TITLE_SECRET',
                content: [
                  {
                    type: 'terminal_output',
                    output: 'RAW_TERMINAL_OUTPUT_SECRET',
                  },
                ],
              },
              { type: 'text', text: 'Provider A checked auth setup.' },
            ],
          },
        ];

        const revertCases: Array<{
          label: string;
          outcome: SubmissionOutcome | undefined;
          error: unknown;
        }> = [
          {
            label: 'acp auth error with cause and outcome',
            outcome: {
              status: 'rejected_before_insert',
              code: -32000,
              reason: 'Authentication required',
              isAuthRequired: true,
            },
            error: new AcpAuthenticationRequiredError([], {
              cause: new AgentPromptRejectedBeforeInsertError({
                sessionId: asAgentWireSessionId('acp-claude-1'),
                code: -32000,
                reason: 'Authentication required',
                isAuthRequired: true,
              }),
            }),
          },
          {
            label: 'generic error with recorded rejected_before_insert outcome',
            outcome: {
              status: 'rejected_before_insert',
              code: -32602,
              reason: 'Invalid params',
              isAuthRequired: false,
            },
            error: new Error('Agent prompt aborted'),
          },
          {
            label: 'typed error cause without recorded outcome',
            outcome: undefined,
            error: new AgentPromptRejectedBeforeInsertError({
              sessionId: asAgentWireSessionId('acp-claude-1'),
              code: -32000,
              reason: 'Authentication required',
              isAuthRequired: true,
            }),
          },
        ];

        for (const testCase of revertCases) {
          let stored = committedHandover as SessionMeta['pendingAgentSwitchHandover'];
          const stages: Array<string | undefined> = [];
          let persistCount = 0;
          let promptStarted = false;
          let recordedOutcome: SubmissionOutcome | undefined;

          const exit = yield* Effect.exit(
            withPromptSubmittedHandoverFence({
              sessionId,
              handover: committedHandover,
              hasPromptStarted: () => promptStarted,
              getSubmissionOutcome: () => recordedOutcome,
              updatePendingHandover: async (next) => {
                stored = next;
                stages.push(next.stage);
              },
              persistPendingChanges: async () => {
                persistCount += 1;
              },
              logWarn: () => {},
              runPrompt: Effect.sync(() => {
                promptStarted = true;
                recordedOutcome = testCase.outcome;
              }).pipe(Effect.andThen(Effect.fail(testCase.error))),
            })
          );
          expect(Exit.isFailure(exit), testCase.label).toBe(true);
          expect(stages, testCase.label).toEqual(['prompt_submitted', 'committed']);
          expect(stored?.stage, testCase.label).toBe('committed');
          expect(persistCount, testCase.label).toBe(2);

          const recoveryPlan = yield* prepareTurnHandover({
            meta: {
              ...baseMeta,
              agentConfigId: claudeConfigId,
              cliType: 'builtin',
              agentType: 'claude',
              acpSessionId: 'acp-claude-1' as ACPSessionId,
              pendingAgentSwitchHandover: stored,
            },
            acpSessionConfig: {
              agentConfigId: claudeConfigId,
              cliType: 'builtin',
              agentType: 'claude',
            },
            executionUserTurnId: 'u-3',
            ports: {
              ...makePreparePorts({
                history: [
                  ...preBoundaryHistory,
                  { id: 'agent-switched:u-2', role: 'system', items: [] },
                  { id: 'u-2', role: 'user', status: 'failed', items: [] },
                  { id: 'assistant:u-2', role: 'assistant', finished: true, items: [] },
                ],
                preBoundaryHistory,
              }),
              async buildAgentSwitchReplay(excludeTurnId) {
                return buildReplayPromptFromHistory({
                  history: preBoundaryHistory,
                  excludeTurnId,
                  mode: 'agent_switch',
                  sessionId,
                });
              },
            },
          });
          expect(recoveryPlan.kind, testCase.label).toBe('recover');
          if (recoveryPlan.kind === 'recover') {
            expect(recoveryPlan.replay?.promptText, testCase.label).toContain(
              'Provider A checked auth setup.'
            );
            expect(recoveryPlan.replay?.promptText, testCase.label).not.toContain(
              'secret-token-1234567890'
            );
            expect(recoveryPlan.replay?.promptText, testCase.label).not.toContain(
              'RAW_TERMINAL_OUTPUT_SECRET'
            );
          }
        }

        const nonRevertCases: Array<{
          label: string;
          hasPriorPromptAttempt?: boolean;
          outcome: SubmissionOutcome | undefined;
          error: unknown;
        }> = [
          {
            label: 'inserted outcome with downstream failure',
            outcome: { status: 'inserted', messageId: 'msg-1' },
            error: new Error('downstream turn failure after insert'),
          },
          {
            label: 'transport_ambiguous outcome',
            outcome: {
              status: 'transport_ambiguous',
              message: 'stdio EOF before receipt',
            },
            error: new AgentPromptTransportAmbiguousError({
              sessionId: asAgentWireSessionId('acp-claude-1'),
              message: 'stdio EOF before receipt',
            }),
          },
          {
            label: 'stale recovery retry attempt even with rejected_before_insert',
            hasPriorPromptAttempt: true,
            outcome: {
              status: 'rejected_before_insert',
              code: -32000,
              reason: 'Authentication required',
              isAuthRequired: true,
            },
            error: new AgentPromptRejectedBeforeInsertError({
              sessionId: asAgentWireSessionId('acp-claude-1'),
              code: -32000,
              reason: 'Authentication required',
              isAuthRequired: true,
            }),
          },
        ];

        for (const testCase of nonRevertCases) {
          let stored = committedHandover as SessionMeta['pendingAgentSwitchHandover'];
          const stages: Array<string | undefined> = [];
          let persistCount = 0;
          let promptStarted = false;
          let recordedOutcome: SubmissionOutcome | undefined;

          const exit = yield* Effect.exit(
            withPromptSubmittedHandoverFence({
              sessionId,
              handover: committedHandover,
              hasPromptStarted: () => promptStarted,
              getSubmissionOutcome: () => recordedOutcome,
              hasPriorPromptAttempt: () => testCase.hasPriorPromptAttempt === true,
              updatePendingHandover: async (next) => {
                stored = next;
                stages.push(next.stage);
              },
              persistPendingChanges: async () => {
                persistCount += 1;
              },
              logWarn: () => {},
              runPrompt: Effect.sync(() => {
                promptStarted = true;
                recordedOutcome = testCase.outcome;
              }).pipe(Effect.andThen(Effect.fail(testCase.error))),
            })
          );
          expect(Exit.isFailure(exit), testCase.label).toBe(true);
          expect(stages, testCase.label).toEqual(['prompt_submitted']);
          expect(stored?.stage, testCase.label).toBe('prompt_submitted');
          expect(persistCount, testCase.label).toBe(1);

          const postFailurePlan = yield* prepareTurnHandover({
            meta: {
              ...baseMeta,
              agentConfigId: claudeConfigId,
              cliType: 'builtin',
              agentType: 'claude',
              acpSessionId: 'acp-claude-1' as ACPSessionId,
              pendingAgentSwitchHandover: stored,
            },
            acpSessionConfig: {
              agentConfigId: claudeConfigId,
              cliType: 'builtin',
              agentType: 'claude',
            },
            executionUserTurnId: 'u-3',
            ports: makePreparePorts({
              history: [
                ...preBoundaryHistory,
                { id: 'agent-switched:u-2', role: 'system', items: [] },
                { id: 'u-2', role: 'user', status: 'failed', items: [] },
                { id: 'assistant:u-2', role: 'assistant', finished: false, items: [] },
              ],
              preBoundaryHistory,
            }),
          });
          expect(postFailurePlan, testCase.label).toEqual({
            kind: 'none',
            clearStaleHandoverMarker: true,
          });
        }
      })
  );

  it.effect(
    'completeTurnHandover logs and swallows clear failures or timeouts so completed turns settle cleanly without replay',
    () =>
      Effect.gen(function* () {
        const survivingHandover = {
          triggerUserTurnId: 'u-2',
          acpSessionId: 'acp-claude-1' as ACPSessionId,
          expectedPriorHistory: true,
          stage: 'prompt_submitted' as const,
        };
        const warnings: string[] = [];

        const failureExit = yield* Effect.exit(
          completeTurnHandover({
            sessionId,
            shouldClear: true,
            clearPendingHandover: async () => {
              throw new Error('transient meta clear error');
            },
            logWarn: (message) => {
              warnings.push(message);
            },
          })
        );
        expect(Exit.isSuccess(failureExit)).toBe(true);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('Failed to clear pending agent switch handover');

        const recoveryWithSurvivingMarker = yield* prepareTurnHandover({
          meta: {
            ...baseMeta,
            agentConfigId: claudeConfigId,
            cliType: 'builtin',
            agentType: 'claude',
            acpSessionId: 'acp-claude-1' as ACPSessionId,
            pendingAgentSwitchHandover: survivingHandover,
          },
          acpSessionConfig: {
            agentConfigId: claudeConfigId,
            cliType: 'builtin',
            agentType: 'claude',
          },
          executionUserTurnId: 'u-3',
          ports: makePreparePorts({
            history: [
              { id: 'u-1', role: 'user', status: 'handled', items: [] },
              { id: 'agent-switched:u-2', role: 'system', items: [] },
              { id: 'u-2', role: 'user', status: 'handled', items: [] },
              { id: 'assistant:u-2', role: 'assistant', finished: true, items: [] },
            ],
            preBoundaryHistory: [{ id: 'u-1', role: 'user', items: [] }],
          }),
        });
        expect(recoveryWithSurvivingMarker).toEqual({
          kind: 'none',
          clearStaleHandoverMarker: true,
        });

        const timeoutFiber = yield* Effect.forkChild(
          completeTurnHandover({
            sessionId,
            shouldClear: true,
            clearPendingHandover: () => new Promise<void>(() => {}),
            logWarn: (message) => {
              warnings.push(message);
            },
          })
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust('5 seconds');
        const timeoutExit = yield* Fiber.await(timeoutFiber);
        expect(Exit.isSuccess(timeoutExit)).toBe(true);
        expect(warnings).toHaveLength(2);
        expect(warnings[1]).toContain('Timed out clearing pending agent switch handover');
      })
  );

  it.effect(
    'bounds hung handover persistence, interrupts promptly, and aborts stale in-flight writes',
    () =>
      Effect.gen(function* () {
        const committedHandover = {
          triggerUserTurnId: 'u-2',
          acpSessionId: 'acp-claude-1' as ACPSessionId,
          expectedPriorHistory: true,
          stage: 'committed' as const,
        };

        let timeoutStored = committedHandover as SessionMeta['pendingAgentSwitchHandover'];
        let timeoutRunPromptCalls = 0;
        let timeoutPersistCalls = 0;
        let resolvePersistEntered!: () => void;
        const persistEntered = new Promise<void>((resolve) => {
          resolvePersistEntered = resolve;
        });
        const hungPersistFiber = yield* Effect.forkChild(
          Effect.exit(
            withPromptSubmittedHandoverFence({
              sessionId,
              handover: committedHandover,
              hasPromptStarted: () => false,
              updatePendingHandover: async (next) => {
                timeoutStored = next;
              },
              persistPendingChanges: async () => {
                timeoutPersistCalls += 1;
                resolvePersistEntered();
                return await new Promise<void>(() => {});
              },
              logWarn: () => {},
              runPrompt: Effect.sync(() => {
                timeoutRunPromptCalls += 1;
              }),
            })
          )
        );
        yield* Effect.promise(() => persistEntered);
        yield* TestClock.adjust('10 seconds');
        const hungPersistExit = yield* Fiber.join(hungPersistFiber);
        expect(Exit.isFailure(hungPersistExit)).toBe(true);
        if (Exit.isFailure(hungPersistExit)) {
          const failure = Cause.squash(hungPersistExit.cause);
          expect(failure).toBeInstanceOf(AgentSwitchCommitError);
          expect((failure as AgentSwitchCommitError).message).toContain(
            'Timed out persisting prompt_submitted handover stage'
          );
        }
        expect(timeoutRunPromptCalls).toBe(0);
        expect(timeoutPersistCalls).toBe(1);
        expect(timeoutStored?.stage).toBe('committed');

        const recoveryAfterTimeout = yield* prepareTurnHandover({
          meta: {
            ...baseMeta,
            agentConfigId: claudeConfigId,
            cliType: 'builtin',
            agentType: 'claude',
            acpSessionId: 'acp-claude-1' as ACPSessionId,
            pendingAgentSwitchHandover: timeoutStored,
          },
          acpSessionConfig: {
            agentConfigId: claudeConfigId,
            cliType: 'builtin',
            agentType: 'claude',
          },
          executionUserTurnId: 'u-3',
          ports: makePreparePorts({
            history: [
              { id: 'u-1', role: 'user', status: 'handled', items: [] },
              { id: 'agent-switched:u-2', role: 'system', items: [] },
              { id: 'u-2', role: 'user', status: 'failed', items: [] },
              { id: 'assistant:u-2', role: 'assistant', finished: true, items: [] },
            ],
            preBoundaryHistory: [{ id: 'u-1', role: 'user', items: [] }],
          }),
        });
        expect(recoveryAfterTimeout.kind).toBe('recover');

        let interruptStored = committedHandover as SessionMeta['pendingAgentSwitchHandover'];
        let interruptRunPromptCalls = 0;
        let interruptPersistCalls = 0;
        let resolveInterruptPersistEntered!: () => void;
        const interruptPersistEntered = new Promise<void>((resolve) => {
          resolveInterruptPersistEntered = resolve;
        });
        const interruptedPersistFiber = yield* Effect.forkChild(
          withPromptSubmittedHandoverFence({
            sessionId,
            handover: committedHandover,
            hasPromptStarted: () => false,
            updatePendingHandover: async (next) => {
              interruptStored = next;
            },
            persistPendingChanges: async () => {
              interruptPersistCalls += 1;
              resolveInterruptPersistEntered();
              return await new Promise<void>(() => {});
            },
            logWarn: () => {},
            runPrompt: Effect.sync(() => {
              interruptRunPromptCalls += 1;
            }),
          })
        );
        yield* Effect.promise(() => interruptPersistEntered);
        yield* Fiber.interrupt(interruptedPersistFiber);
        const interruptedPersistExit = yield* Fiber.await(interruptedPersistFiber);
        expect(Exit.isFailure(interruptedPersistExit)).toBe(true);
        if (Exit.isFailure(interruptedPersistExit)) {
          expect(Cause.hasInterruptsOnly(interruptedPersistExit.cause)).toBe(true);
        }
        expect(interruptRunPromptCalls).toBe(0);
        expect(interruptPersistCalls).toBe(1);
        expect(interruptStored?.stage).toBe('committed');

        let activeHandover: SessionMeta['pendingAgentSwitchHandover'] = committedHandover;
        let resolveStaleUpdate!: () => void;
        let notifyStaleEntered!: () => void;
        const staleEntered = new Promise<void>((resolve) => {
          notifyStaleEntered = resolve;
        });
        let staleAborted = false;
        let firstCall = true;
        const hungUpdateFiber = yield* Effect.forkChild(
          Effect.exit(
            withPromptSubmittedHandoverFence({
              sessionId,
              handover: committedHandover,
              hasPromptStarted: () => false,
              updatePendingHandover: async (next, signal) => {
                if (firstCall) {
                  firstCall = false;
                  notifyStaleEntered();
                  await new Promise<void>((resolve) => {
                    resolveStaleUpdate = resolve;
                    signal?.addEventListener('abort', () => {
                      staleAborted = true;
                    });
                  });
                  if (signal?.aborted) return;
                }
                if (signal?.aborted) return;
                activeHandover = next;
              },
              persistPendingChanges: async () => {},
              logWarn: () => {},
              runPrompt: Effect.void,
            })
          )
        );
        yield* Effect.promise(() => staleEntered);
        yield* TestClock.adjust('10 seconds');
        const hungUpdateExit = yield* Fiber.join(hungUpdateFiber);
        expect(Exit.isFailure(hungUpdateExit)).toBe(true);
        expect(staleAborted).toBe(true);

        const newerHandover = {
          triggerUserTurnId: 'u-3',
          acpSessionId: 'acp-claude-2' as ACPSessionId,
          expectedPriorHistory: true,
          stage: 'committed' as const,
        };
        activeHandover = newerHandover;
        resolveStaleUpdate();
        yield* Effect.yieldNow;
        expect(activeHandover).toEqual(newerHandover);

        const removedNotices: string[] = [];
        const commitPersistTimeoutFiber = yield* Effect.forkChild(
          Effect.exit(
            commitTurnHandover({
              plan: {
                kind: 'switch',
                triggerUserTurnId: 'u-2',
                targetAgentConfigId: claudeConfigId,
                cliType: 'builtin',
                agentType: 'claude',
                fromMeta: baseMeta,
                fromAgentName: 'Codex',
                toAgentName: 'Claude Code',
                launchOverlay: { agentConfigId: claudeConfigId },
                replay: sampleReplay,
                expectedPriorHistory: true,
              },
              acpSessionId: 'acp-claude-1' as ACPSessionId,
              ports: {
                sessionId,
                now: () => 4_000,
                async writeNotice() {},
                async removeNotice(turnId) {
                  removedNotices.push(turnId);
                },
                async commitSwitchedAgentMeta() {},
                persistPendingChanges: () => new Promise<void>(() => {}),
                logWarn: () => {},
              },
            })
          )
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust('10 seconds');
        const commitPersistTimeoutExit = yield* Fiber.join(commitPersistTimeoutFiber);
        expect(Exit.isFailure(commitPersistTimeoutExit)).toBe(true);
        if (Exit.isFailure(commitPersistTimeoutExit)) {
          const failure = Cause.squash(commitPersistTimeoutExit.cause);
          expect(failure).toBeInstanceOf(AgentSwitchCommitError);
          expect((failure as AgentSwitchCommitError).message).toContain(
            'Timed out persisting pending agent switch changes'
          );
        }
        expect(removedNotices).toEqual([]);
      })
  );
});
