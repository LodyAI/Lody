import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { LoroRepo, type StorageAdapter, type StorageSavePayload } from 'loro-repo';
import { SessionDocument } from '@/lib/loro/doc';
import { createCliSqliteRepoStore } from '@/lib/loro/sqlite-repo-store';
import { getLogger } from '@/utils/logger';
import {
  appendNotSubmittedAcpSessionIdToNoticeTurn,
  buildAgentSwitchedHistoryEntry,
  buildReplayPromptFromHistory,
  getSessionRoomId,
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
import {
  AgentPromptDisconnectedBeforeSendError,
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
  classifyPendingHandoverRecovery,
  makeHandoverWriteFence,
  prepareTurnHandover,
  runPromptWithHandover,
  shouldRetireMountedSessionForAgentIdentity,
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

const makeSwitchPlan = (
  overrides: Partial<Extract<TurnHandoverPlan, { readonly kind: 'switch' }>> = {}
): Extract<TurnHandoverPlan, { readonly kind: 'switch' }> => ({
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
    [codexConfigId]: makeTargetConfig({
      id: codexConfigId,
      name: 'Codex',
      agentType: 'codex',
      env: undefined,
    }),
    [claudeConfigId]: makeTargetConfig(),
  };

  return {
    sessionId,
    machineId,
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

function makeCommitHarness(overrides: Partial<TurnHandoverCommitPorts> = {}) {
  const notices = new Map<string, SessionHistoryInput>();
  const events: string[] = [];
  const handoverStages: Array<SessionMeta['pendingAgentSwitchHandover'] | 'cleared'> = [];
  const warnings: string[] = [];
  let currentHandover: SessionMeta['pendingAgentSwitchHandover'];
  let committedMeta: Parameters<TurnHandoverCommitPorts['commitSwitchedAgentMeta']>[0] | undefined;
  let clearRuntimeConfigCalls = 0;
  let persistCalls = 0;
  const persistScopes: Array<'meta' | 'doc' | 'all' | undefined> = [];

  const ports: TurnHandoverCommitPorts = {
    sessionId,
    now: () => 5_000,
    async readTurn(turnId) {
      const turn = notices.get(turnId);
      return turn
        ? ({ state: 'ready', turn } as SessionTurnRead)
        : ({ state: 'missing' } as SessionTurnRead);
    },
    async upsertNoticeTurn(entry) {
      events.push('upsertNotice');
      notices.set(entry.id, entry);
    },
    async commitSwitchedAgentMeta(args) {
      events.push('commitMeta');
      committedMeta = args;
      currentHandover = args.pendingAgentSwitchHandover;
      handoverStages.push(args.pendingAgentSwitchHandover);
    },
    async updatePendingHandover(handover) {
      events.push(`updatePendingHandover(${handover.stage ?? 'unknown'})`);
      currentHandover = handover;
      handoverStages.push(handover);
    },
    async clearPendingHandover() {
      events.push('clearPendingHandover');
      currentHandover = undefined;
      handoverStages.push('cleared');
    },
    async clearRuntimeConfig() {
      events.push('clearRuntimeConfig');
      clearRuntimeConfigCalls += 1;
    },
    async persistPendingChanges(_signal, scope) {
      events.push(`persist(${scope ?? 'default'})`);
      persistScopes.push(scope);
      persistCalls += 1;
    },
    logWarn(message) {
      warnings.push(message);
    },
    ...overrides,
  };

  return {
    ports,
    notices,
    events,
    handoverStages,
    persistScopes,
    warnings,
    get currentHandover() {
      return currentHandover;
    },
    get committedMeta() {
      return committedMeta;
    },
    get clearRuntimeConfigCalls() {
      return clearRuntimeConfigCalls;
    },
    get persistCalls() {
      return persistCalls;
    },
  };
}

describe('session-agent-switch', () => {
  it.each([
    ['missing target config', null, 'u-2'],
    ['missing machine binding', makeTargetConfig({ machineId: undefined }), 'u-2'],
    ['foreign machine binding', makeTargetConfig({ machineId: 'machine-2' as MachineId }), 'u-2'],
    ['incomplete provider identity', makeTargetConfig({ agentType: undefined }), 'u-2'],
    ['provider identity mismatch', makeTargetConfig({ agentType: 'gemini' }), 'u-2'],
    ['missing concrete trigger turn id', makeTargetConfig(), undefined],
  ] as const)(
    'rejects invalid switch target fail-closed (%s)',
    async (_label, targetConfig, triggerUserTurnId) => {
      const exit = await Effect.runPromiseExit(
        prepareTurnHandover({
          meta: baseMeta,
          acpSessionConfig: {
            agentConfigId: claudeConfigId,
            cliType: 'builtin',
            agentType: 'claude',
          },
          executionUserTurnId: triggerUserTurnId,
          ports: makePreparePorts({ configs: { [claudeConfigId]: targetConfig } }),
        })
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toBeInstanceOf(AgentSwitchValidationError);
      }
    }
  );

  it('rejects a context-free switch when prior history is expected but unsynced', async () => {
    const exit = await Effect.runPromiseExit(
      prepareTurnHandover({
        meta: { ...baseMeta, lastHandledUserMsgId: 'u-1' },
        acpSessionConfig: {
          agentConfigId: claudeConfigId,
          cliType: 'builtin',
          agentType: 'claude',
        },
        executionUserTurnId: 'u-2',
        ports: makePreparePorts({ preBoundaryHistory: [] }),
      })
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.squash(exit.cause);
      expect(failure).toBeInstanceOf(AgentSwitchHistorySyncError);
      expect((failure as AgentSwitchHistorySyncError).message).toBe(CONTEXT_FREE_RESTORE_MESSAGE);
    }
  });

  it('classifies recovery from full notice metadata, non-submission proofs, and empty failed assistants', async () => {
    const committedMeta: SessionMeta = {
      ...baseMeta,
      agentConfigId: claudeConfigId,
      cliType: 'builtin',
      agentType: 'claude',
      acpSessionId: 'acp-claude-committed' as ACPSessionId,
      pendingAgentSwitchHandover: {
        triggerUserTurnId: 'u-2',
        acpSessionId: 'acp-claude-committed' as ACPSessionId,
        stage: 'committed',
      },
    };
    const indexedOnlyNotice: HistoryQueryRow = {
      id: 'agent-switched:u-2',
      role: 'system',
      items: [],
    };
    const fullNoticeTurn = buildAgentSwitchedHistoryEntry(
      { toCliType: 'builtin', toAgentType: 'claude', messagesIncluded: 2 },
      1_000,
      'u-2'
    );

    const committedRecovery = await Effect.runPromise(
      prepareTurnHandover({
        meta: committedMeta,
        acpSessionConfig: {
          agentConfigId: claudeConfigId,
          cliType: 'builtin',
          agentType: 'claude',
        },
        executionUserTurnId: 'u-3',
        ports: makePreparePorts({
          history: [
            { id: 'u-1', role: 'user', status: 'handled', items: [] },
            indexedOnlyNotice,
            { id: 'u-2', role: 'user', status: 'failed', items: [] },
            { id: 'assistant:u-2', role: 'assistant', finished: true, items: [] },
          ],
          preBoundaryHistory: [{ id: 'u-1', role: 'user', items: [] }],
          readTurn: async () => ({
            state: 'ready',
            turn: fullNoticeTurn as SessionTurnRead['turn'],
          }),
        }),
      })
    );
    expect(committedRecovery).toMatchObject({
      kind: 'recover',
      triggerUserTurnId: 'u-2',
      needsNotice: false,
      expectedPriorHistory: true,
    });

    const consumedPlan = await Effect.runPromise(
      prepareTurnHandover({
        meta: {
          ...committedMeta,
          pendingAgentSwitchHandover: {
            triggerUserTurnId: 'u-2',
            acpSessionId: 'acp-claude-committed' as ACPSessionId,
            stage: 'prompt_submitted',
          },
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
            { id: 'u-2', role: 'user', status: 'handled', items: [] },
          ],
        }),
      })
    );
    expect(consumedPlan).toEqual({ kind: 'clear_stale_marker' });

    expect(
      classifyPendingHandoverRecovery({
        pendingHandover: {
          triggerUserTurnId: 'u-2',
          acpSessionId: 'acp-claude-1' as ACPSessionId,
          stage: 'prompt_submitted',
        },
        history: [{ id: 'agent-switched:u-2', role: 'system', items: [] }],
        fullNoticeTurn: {
          state: 'ready',
          turn: appendNotSubmittedAcpSessionIdToNoticeTurn(
            fullNoticeTurn,
            'acp-claude-1' as ACPSessionId
          )! as SessionTurnRead['turn'],
        },
      })
    ).toMatchObject({ status: 'needs_replay', needsNotice: false, expectedPriorHistory: true });
  });

  it('caps recorded notSubmittedAcpSessionIds at 32 entries and deduplicates IDs', () => {
    let notice = buildAgentSwitchedHistoryEntry(
      { toCliType: 'builtin', toAgentType: 'claude' },
      1_000,
      'u-2'
    );
    for (let i = 0; i < 40; i += 1) {
      notice = appendNotSubmittedAcpSessionIdToNoticeTurn(notice, `acp-${i}`) ?? notice;
    }
    notice = appendNotSubmittedAcpSessionIdToNoticeTurn(notice, 'acp-39') ?? notice;
    const ids = (notice.items[0]?.meta as AgentSwitchedMeta).notSubmittedAcpSessionIds ?? [];
    expect(ids).toHaveLength(32);
    expect(ids[0]).toBe('acp-8');
    expect(ids.at(-1)).toBe('acp-39');
  });

  it('retires mounted sessions symmetrically and applies switch launch overlays cleanly', () => {
    expect(
      shouldRetireMountedSessionForAgentIdentity({
        mountedIdentity: { agentConfigId: codexConfigId, cliType: 'builtin', agentType: 'codex' },
        currentMeta: { cliType: 'builtin', agentType: 'codex' },
        incomingConfig: { cliType: 'builtin', agentType: 'codex' },
      })
    ).toBe(true);
    expect(
      shouldRetireMountedSessionForAgentIdentity({
        mountedIdentity: { agentConfigId: codexConfigId, cliType: 'builtin', agentType: 'codex' },
        mountedAcpSessionId: 'acp-old' as ACPSessionId,
        currentMeta: {
          ...baseMeta,
          acpSessionId: 'acp-new' as ACPSessionId,
          pendingAgentSwitchHandover: {
            triggerUserTurnId: 'u-1',
            acpSessionId: 'acp-new' as ACPSessionId,
            stage: 'committed',
          },
        },
        incomingConfig: { agentConfigId: codexConfigId, cliType: 'builtin', agentType: 'codex' },
      })
    ).toBe(true);
    expect(
      shouldRetireMountedSessionForAgentIdentity({
        mountedIdentity: { agentConfigId: codexConfigId, cliType: 'builtin', agentType: 'codex' },
        mountedAcpSessionId: 'acp-restored' as ACPSessionId,
        currentMeta: { ...baseMeta, acpSessionId: 'acp-original' as ACPSessionId },
        incomingConfig: { agentConfigId: codexConfigId, cliType: 'builtin', agentType: 'codex' },
      })
    ).toBe(false);
    expect(
      shouldRetireMountedSessionForAgentIdentity({
        mountedIdentity: { agentConfigId: codexConfigId, cliType: 'builtin', agentType: 'codex' },
        mountedAcpSessionId: baseMeta.acpSessionId,
        currentMeta: {
          ...baseMeta,
          pendingAgentSwitchHandover: {
            triggerUserTurnId: 'u-1',
            acpSessionId: baseMeta.acpSessionId!,
            stage: 'committed',
          },
        },
        incomingConfig: { agentConfigId: codexConfigId, cliType: 'builtin', agentType: 'codex' },
      })
    ).toBe(false);

    const target = {
      agentConfigId: codexConfigId,
      codexAuth: undefined,
      env: undefined,
      customAcp: undefined,
      runtimeOverrides: undefined,
      magpieGatewayUrl: undefined,
    } as Pick<
      SessionConfig,
      'agentConfigId' | 'codexAuth' | 'env' | 'customAcp' | 'runtimeOverrides' | 'magpieGatewayUrl'
    >;
    applySwitchLaunchOverlay(
      target,
      { agentConfigId: claudeConfigId, env: { OVERLAY: '1' } },
      { cliType: 'builtin', agentType: 'claude', magpieGatewayUrl: 'https://fallback.example' }
    );
    expect(target.agentConfigId).toBe(claudeConfigId);
    expect(target.env).toEqual({ OVERLAY: '1' });
    expect(target.magpieGatewayUrl).toBe('https://fallback.example');
  });

  it.effect('makeHandoverWriteFence supersedes older lease signals and aborts on release', () =>
    Effect.gen(function* () {
      const fence = makeHandoverWriteFence();
      const signals: AbortSignal[] = [];
      const firstFiber = yield* Effect.forkChild(
        fence.withSessionLease(sessionId, (signal) =>
          Effect.sync(() => signals.push(signal)).pipe(Effect.andThen(Effect.never))
        )
      );
      yield* Effect.yieldNow;
      expect(signals[0]?.aborted).toBe(false);

      yield* fence.withSessionLease(sessionId, (signal) =>
        Effect.sync(() => {
          signals.push(signal);
          expect(signals[0]?.aborted).toBe(true);
          expect(signal.aborted).toBe(false);
        })
      );
      expect(signals[1]?.aborted).toBe(true);
      yield* Fiber.interrupt(firstFiber);
    })
  );

  it.effect(
    'runPromptWithHandover persists switched meta before notice write and refuses orphan notices',
    () =>
      Effect.gen(function* () {
        const acpId = 'acp-claude-1' as ACPSessionId;

        const noneHarness = makeCommitHarness();
        yield* runPromptWithHandover({
          plan: { kind: 'none' },
          acpSessionId: acpId,
          promptState: { hasPromptStarted: () => false },
          ports: noneHarness.ports,
          runPrompt: Effect.void,
        });
        expect(noneHarness.persistCalls).toBe(0);
        expect(noneHarness.notices.size).toBe(0);

        const staleHarness = makeCommitHarness({
          async clearPendingHandover() {
            throw new Error('non-fatal stale marker clear');
          },
        });
        yield* runPromptWithHandover({
          plan: { kind: 'clear_stale_marker' },
          acpSessionId: acpId,
          promptState: { hasPromptStarted: () => false },
          ports: staleHarness.ports,
          runPrompt: Effect.void,
        });
        expect(staleHarness.warnings.some((w) => w.includes('non-fatal stale marker clear'))).toBe(
          true
        );

        const happyHarness = makeCommitHarness({
          async clearPendingHandover() {
            throw new Error('non-fatal clear failure');
          },
        });
        yield* runPromptWithHandover({
          plan: makeSwitchPlan(),
          acpSessionId: acpId,
          promptState: { hasPromptStarted: () => true },
          ports: happyHarness.ports,
          runPrompt: Effect.sync(() => {
            happyHarness.events.push('prompt');
          }),
        });
        expect(happyHarness.notices.has('agent-switched:u-2')).toBe(true);
        expect(happyHarness.committedMeta?.agentConfigId).toBe(claudeConfigId);
        expect(happyHarness.clearRuntimeConfigCalls).toBe(1);
        expect(happyHarness.persistCalls).toBe(3);
        expect(happyHarness.events).toEqual([
          'commitMeta',
          'persist(meta)',
          'clearRuntimeConfig',
          'upsertNotice',
          'persist(doc)',
          'updatePendingHandover(prompt_submitted)',
          'persist(meta)',
          'prompt',
        ]);
        expect(happyHarness.persistScopes).toEqual(['meta', 'doc', 'meta']);
        expect(happyHarness.handoverStages.map((s) => (s === 'cleared' ? s : s?.stage))).toEqual([
          'committed',
          'prompt_submitted',
        ]);
        expect(happyHarness.warnings.some((w) => w.includes('non-fatal clear failure'))).toBe(true);

        const metaFailHarness = makeCommitHarness({
          async commitSwitchedAgentMeta() {
            throw new Error('meta commit failed');
          },
        });
        const metaFailExit = yield* Effect.exit(
          runPromptWithHandover({
            plan: makeSwitchPlan(),
            acpSessionId: acpId,
            promptState: { hasPromptStarted: () => false },
            ports: metaFailHarness.ports,
            runPrompt: Effect.void,
          })
        );
        expect(Exit.isFailure(metaFailExit)).toBe(true);
        expect(metaFailHarness.notices.size).toBe(0);

        const flushFailHarness = makeCommitHarness({
          async persistPendingChanges() {
            throw new Error('meta persist failed');
          },
        });
        const flushFailExit = yield* Effect.exit(
          runPromptWithHandover({
            plan: makeSwitchPlan(),
            acpSessionId: acpId,
            promptState: { hasPromptStarted: () => false },
            ports: flushFailHarness.ports,
            runPrompt: Effect.void,
          })
        );
        expect(Exit.isFailure(flushFailExit)).toBe(true);
        expect(flushFailHarness.notices.size).toBe(0);
      })
  );

  it.effect(
    'runPromptWithHandover fences prompt submission, records durable proof, and always runs bounded revert steps on exit',
    () =>
      Effect.gen(function* () {
        const acpId = 'acp-claude-1' as ACPSessionId;

        const rejectedHarness = makeCommitHarness();
        const rejectedExit = yield* Effect.exit(
          runPromptWithHandover({
            plan: makeSwitchPlan(),
            acpSessionId: acpId,
            promptState: {
              hasPromptStarted: () => true,
              getSubmissionOutcome: () => ({
                status: 'rejected_before_insert',
                code: -32000,
                reason: 'Auth required',
              }),
            },
            ports: rejectedHarness.ports,
            runPrompt: Effect.fail(
              new AgentPromptRejectedBeforeInsertError({
                sessionId: asAgentWireSessionId(acpId),
                code: -32000,
                message: 'Auth required',
              })
            ),
          })
        );
        expect(Exit.isFailure(rejectedExit)).toBe(true);
        expect(rejectedHarness.currentHandover?.stage).toBe('committed');
        expect(rejectedHarness.persistScopes).toEqual(['meta', 'doc', 'meta', 'all']);
        const noticeMeta = rejectedHarness.notices.get('agent-switched:u-2')?.items[0]
          ?.meta as AgentSwitchedMeta;
        expect(noticeMeta.notSubmittedAcpSessionIds).toEqual([acpId]);

        const preSendDisconnectHarness = makeCommitHarness();
        const preSendDisconnectExit = yield* Effect.exit(
          runPromptWithHandover({
            plan: makeSwitchPlan(),
            acpSessionId: acpId,
            promptState: {
              hasPromptStarted: () => true,
              getSubmissionOutcome: () => undefined,
            },
            ports: preSendDisconnectHarness.ports,
            runPrompt: Effect.fail(
              new AgentPromptDisconnectedBeforeSendError({
                sessionId: acpId,
                message: 'ACP connection closed: transport disconnected before prompt submission',
              })
            ),
          })
        );
        expect(Exit.isFailure(preSendDisconnectExit)).toBe(true);
        expect(preSendDisconnectHarness.currentHandover?.stage).toBe('committed');
        expect(preSendDisconnectHarness.persistScopes).toEqual(['meta', 'doc', 'meta', 'all']);
        const preSendNoticeMeta = preSendDisconnectHarness.notices.get('agent-switched:u-2')
          ?.items[0]?.meta as AgentSwitchedMeta;
        expect(preSendNoticeMeta.notSubmittedAcpSessionIds).toEqual([acpId]);

        for (const scenario of [
          {
            label: 'ambiguous transport',
            hasPriorPromptAttempt: false,
            outcome: { status: 'transport_ambiguous', message: 'EOF' } as SubmissionOutcome,
            error: new AgentPromptTransportAmbiguousError({
              sessionId: asAgentWireSessionId(acpId),
              message: 'EOF',
            }),
          },
          {
            label: 'prior prompt attempt',
            hasPriorPromptAttempt: true,
            outcome: {
              status: 'rejected_before_insert',
              code: -32000,
              reason: 'auth',
            } as SubmissionOutcome,
            error: new Error('rejected on stale attempt'),
          },
        ]) {
          const h = makeCommitHarness();
          yield* Effect.exit(
            runPromptWithHandover({
              plan: makeSwitchPlan(),
              acpSessionId: acpId,
              promptState: {
                hasPromptStarted: () => true,
                getSubmissionOutcome: () => scenario.outcome,
                hasPriorPromptAttempt: () => scenario.hasPriorPromptAttempt,
              },
              ports: h.ports,
              runPrompt: Effect.fail(scenario.error),
            })
          );
          expect(h.currentHandover?.stage, scenario.label).toBe('prompt_submitted');
        }

        let forwardPersistCalls = 0;
        const failedForwardPersistHarness = makeCommitHarness({
          async persistPendingChanges() {
            forwardPersistCalls += 1;
            if (forwardPersistCalls === 3) {
              throw new Error('SQLite busy on prompt_submitted flush');
            }
          },
        });
        const exitAfterFailedPersist = yield* Effect.exit(
          runPromptWithHandover({
            plan: makeSwitchPlan(),
            acpSessionId: acpId,
            promptState: { hasPromptStarted: () => false },
            ports: failedForwardPersistHarness.ports,
            runPrompt: Effect.void,
          })
        );
        expect(Exit.isFailure(exitAfterFailedPersist)).toBe(true);
        expect(Cause.squash(exitAfterFailedPersist.cause)).toBeInstanceOf(AgentSwitchCommitError);
        expect(failedForwardPersistHarness.currentHandover?.stage).toBe('committed');
        expect(failedForwardPersistHarness.persistCalls).toBe(0);
        expect(forwardPersistCalls).toBe(4);

        let hungForwardPersist = 0;
        let resolveHungForwardEntered!: () => void;
        const hungForwardEntered = new Promise<void>((resolve) => {
          resolveHungForwardEntered = resolve;
        });
        const interruptedPersistHarness = makeCommitHarness({
          async persistPendingChanges() {
            hungForwardPersist += 1;
            if (hungForwardPersist === 3) {
              resolveHungForwardEntered();
              await new Promise<void>(() => {});
            }
          },
        });
        const hungForwardFiber = yield* Effect.forkChild(
          runPromptWithHandover({
            plan: makeSwitchPlan(),
            acpSessionId: acpId,
            promptState: { hasPromptStarted: () => false },
            ports: interruptedPersistHarness.ports,
            runPrompt: Effect.void,
          })
        );
        yield* Effect.promise(() => hungForwardEntered);
        yield* Fiber.interrupt(hungForwardFiber);
        const interruptedForwardExit = yield* Fiber.await(hungForwardFiber);
        expect(Exit.isFailure(interruptedForwardExit)).toBe(true);
        expect(interruptedPersistHarness.currentHandover?.stage).toBe('committed');
        expect(hungForwardPersist).toBe(4);

        let resolveHungStep1Entered!: () => void;
        const hungStep1Entered = new Promise<void>((resolve) => {
          resolveHungStep1Entered = resolve;
        });
        const revertScopes: Array<string | undefined> = [];
        let revertPersistAfterHungStep1 = 0;
        let stepCalls = 0;
        const boundedRevertFiber = yield* Effect.forkChild(
          runPromptWithHandover({
            plan: makeSwitchPlan(),
            acpSessionId: acpId,
            promptState: { hasPromptStarted: () => false },
            ports: {
              ...makeCommitHarness({
                async updatePendingHandover(handover) {
                  stepCalls += 1;
                  if (stepCalls === 1) return;
                  expect(handover.stage).toBe('committed');
                  resolveHungStep1Entered();
                  await new Promise<void>(() => {});
                },
                async readTurn() {
                  throw new Error('readTurn unavailable');
                },
                async persistPendingChanges(_signal, scope) {
                  revertScopes.push(scope);
                  revertPersistAfterHungStep1 += 1;
                },
              }).ports,
            },
            runPrompt: Effect.fail(new Error('pre-start failure')),
          })
        );
        yield* Effect.promise(() => hungStep1Entered);
        yield* TestClock.adjust('2 seconds');
        const boundedExit = yield* Fiber.await(boundedRevertFiber);
        expect(Exit.isFailure(boundedExit)).toBe(true);
        expect(revertPersistAfterHungStep1).toBe(4);
        expect(revertScopes).toEqual(['meta', 'doc', 'meta', 'meta']);
      })
  );

  it('builds replay prompts cleanly across handover boundaries while stripping thoughts and raw tool output', () => {
    const history: SessionHistoryInput[] = [
      {
        id: 'u-1',
        role: 'user',
        timestamp: '2026-10-01T00:00:00Z',
        fileDiff: [],
        items: [{ type: 'text', text: 'Set up auth flow' }],
      },
      {
        id: 'assistant:u-1',
        role: 'assistant',
        timestamp: '2026-10-01T00:00:05Z',
        fileDiff: [],
        items: [
          { type: 'thought', text: 'internal-provider-a-thought' },
          {
            type: 'tool_call',
            toolCallId: 'tc-1',
            status: 'completed',
            kind: 'execute',
            title: 'curl raw-command-arg',
            content: [{ type: 'terminal_output', output: 'raw-terminal-stdout' }],
          },
          { type: 'text', text: 'Provider A finished auth setup.' },
        ],
      },
    ];
    const replay = buildReplayPromptFromHistory({
      history,
      excludeTurnId: 'u-2',
      mode: 'agent_switch',
      sessionId,
    });
    expect(replay.promptText).toContain('Set up auth flow');
    expect(replay.promptText).toContain('Provider A finished auth setup.');
    expect(replay.promptText).not.toContain('internal-provider-a-thought');
    expect(replay.promptText).not.toContain('raw-command-arg');
    expect(replay.promptText).not.toContain('raw-terminal-stdout');
  });

  it.effect(
    'isolates scoped switch persistence from unrelated workspace doc errors while failing closed on own errors',
    () =>
      Effect.gen(function* () {
        const baseDir = yield* Effect.promise(() =>
          fs.mkdtemp(path.join(os.tmpdir(), 'lody-switch-scoped-'))
        );
        const store = yield* Effect.promise(() =>
          createCliSqliteRepoStore(workspaceId, undefined, baseDir)
        );
        const brokenSessionId = 'session-broken' as SessionId;
        const brokenRoomId = getSessionRoomId(brokenSessionId);
        const brokenFlockId = 'flock-broken';
        const targetSessionId = 'session-scoped-target' as SessionId;
        const targetRoomId = getSessionRoomId(targetSessionId);

        let failTargetDoc = false;
        let failTargetMeta = false;
        const shouldFailPayload = (payload: StorageSavePayload): string | null => {
          if (
            (payload.type === 'doc-snapshot' || payload.type === 'doc-update') &&
            payload.docId === brokenRoomId
          ) {
            return 'Injected unrelated broken doc failure';
          }
          if (
            (payload.type === 'flock-doc-snapshot' || payload.type === 'flock-doc-update') &&
            payload.flockDocId === brokenFlockId
          ) {
            return 'Injected unrelated broken flock failure';
          }
          if (
            failTargetDoc &&
            (payload.type === 'doc-snapshot' || payload.type === 'doc-update') &&
            payload.docId === targetRoomId
          ) {
            return 'Injected target doc failure';
          }
          if (
            failTargetMeta &&
            (payload.type === 'meta-snapshot' || payload.type === 'meta-update')
          ) {
            return 'Injected target meta failure';
          }
          return null;
        };

        const inner = store.storageAdapter;
        const wrappedStorage: StorageAdapter = {
          ...inner,
          async save(payload) {
            const msg = shouldFailPayload(payload);
            if (msg) throw new Error(msg);
            return await inner.save(payload);
          },
          ...(inner.saveMany
            ? {
                async saveMany(payloads) {
                  for (const payload of payloads) {
                    const msg = shouldFailPayload(payload);
                    if (msg) throw new Error(msg);
                  }
                  return await inner.saveMany!(payloads);
                },
              }
            : {}),
        };

        const repo = yield* Effect.promise(() =>
          LoroRepo.create({
            storageAdapter: wrappedStorage,
            metaDebounceCommitMs: 0,
            metaPersistDebounceMs: 60_000,
          })
        );
        const sessionDoc = new SessionDocument(
          repo,
          targetSessionId,
          async () => {},
          getLogger('test')
        );

        try {
          const brokenDoc = yield* Effect.promise(() => repo.openPersistedDoc(brokenRoomId));
          brokenDoc.doc.getText('dirty').insert(0, 'broken');
          brokenDoc.doc.commit();
          const brokenFlock = yield* Effect.promise(() => repo.openFlockDoc(brokenFlockId));
          brokenFlock.flock.put(['k'], 'broken-flock');
          brokenFlock.flock.commit();

          const flushExit = yield* Effect.exit(Effect.promise(() => repo.flush()));
          expect(Exit.isFailure(flushExit)).toBe(true);

          yield* Effect.promise(() =>
            repo.upsertDocMeta(targetRoomId, {
              ...baseMeta,
              id: targetSessionId,
            })
          );
          yield* Effect.promise(() =>
            sessionDoc.initOffline({
              history: [
                {
                  id: 'u-1',
                  role: 'user',
                  timestamp: '2026-10-01T00:00:00.000Z',
                  fileDiff: [],
                  items: [{ type: 'text', text: 'Earlier prompt' }],
                },
              ],
            })
          );
          yield* Effect.promise(() =>
            sessionDoc.applyAcpRuntimeConfigPatch('u-1', {
              acpSessionId: 'acp-codex-1' as ACPSessionId,
              modelId: 'old-model',
            })
          );

          const makePorts = (): TurnHandoverCommitPorts => {
            const backend = sessionDoc.getSessionBackend();
            if (!backend) {
              throw new Error('Session backend not initialized');
            }
            return {
              sessionId: targetSessionId,
              now: () => Date.parse('2026-10-01T00:01:00.000Z'),
              readTurn: async (turnId) => await backend.readTurn(turnId),
              upsertNoticeTurn: async (entry, beforeTurnId) => {
                await backend.applyHistoryAction({
                  kind: 'upsert-turn',
                  turn: entry,
                  ...(beforeTurnId !== undefined ? { beforeTurnId } : {}),
                });
              },
              commitSwitchedAgentMeta: async (args, signal) => {
                await sessionDoc.commitAgentSwitch(args, signal);
              },
              updatePendingHandover: async (handover, signal) => {
                if (signal?.aborted) return;
                await repo.upsertDocMeta(targetRoomId, { pendingAgentSwitchHandover: handover });
              },
              clearPendingHandover: async (signal) => {
                if (signal?.aborted) return;
                await repo.upsertDocMeta(targetRoomId, { pendingAgentSwitchHandover: undefined });
              },
              clearRuntimeConfig: async (preserveAcpSessionId, signal) => {
                await sessionDoc.clearAcpRuntimeConfig(preserveAcpSessionId, signal);
              },
              persistPendingChanges: async (signal, scope) => {
                await sessionDoc.persistScopedWrites(scope, signal);
              },
              logWarn: () => {},
            };
          };

          const switchedAcp = 'acp-claude-scoped' as ACPSessionId;
          let promptRan = 0;
          yield* runPromptWithHandover({
            plan: makeSwitchPlan({ triggerUserTurnId: 'u-2' }),
            acpSessionId: switchedAcp,
            promptState: { hasPromptStarted: () => false },
            ports: makePorts(),
            runPrompt: Effect.sync(() => {
              promptRan += 1;
            }),
          });
          expect(promptRan).toBe(1);

          const persistedDoc = yield* Effect.promise(() => wrappedStorage.loadDoc(targetRoomId));
          expect(persistedDoc).toBeDefined();
          const persistedMetaFlock = yield* Effect.promise(() => wrappedStorage.loadMeta());
          expect(persistedMetaFlock).toBeDefined();

          const verifyRepo = yield* Effect.promise(() =>
            LoroRepo.create({ storageAdapter: wrappedStorage, metaDebounceCommitMs: 0 })
          );
          try {
            const reloadedMeta = yield* Effect.promise(() => verifyRepo.getDocMeta(targetRoomId));
            expect(reloadedMeta?.meta?.agentType).toBe('claude');
            expect(reloadedMeta?.meta?.acpSessionId).toBe(switchedAcp);
            const verifyDoc = new SessionDocument(
              verifyRepo,
              targetSessionId,
              async () => {},
              getLogger('test')
            );
            try {
              yield* Effect.promise(() => verifyDoc.initOffline());
              expect(verifyDoc.mirror?.getState().acpRuntimeConfig?.modelId).toBeUndefined();
              const verifyBackend = verifyDoc.getSessionBackend();
              if (!verifyBackend) {
                throw new Error('Verify backend not initialized');
              }
              const noticeRead = yield* Effect.promise(() =>
                verifyBackend.readTurn('agent-switched:u-2')
              );
              expect(noticeRead.state).toBe('ready');
            } finally {
              yield* Effect.promise(() => verifyDoc.destroy());
            }
          } finally {
            yield* Effect.promise(() => verifyRepo.destroy());
          }

          failTargetDoc = true;
          let promptAfterDocFail = 0;
          const docFailExit = yield* Effect.exit(
            runPromptWithHandover({
              plan: makeSwitchPlan({ triggerUserTurnId: 'u-3' }),
              acpSessionId: 'acp-claude-doc-fail' as ACPSessionId,
              promptState: { hasPromptStarted: () => false },
              ports: makePorts(),
              runPrompt: Effect.sync(() => {
                promptAfterDocFail += 1;
              }),
            })
          );
          expect(Exit.isFailure(docFailExit)).toBe(true);
          expect(Cause.squash(docFailExit.cause)).toBeInstanceOf(AgentSwitchCommitError);
          expect(promptAfterDocFail).toBe(0);
          failTargetDoc = false;

          failTargetMeta = true;
          let promptAfterMetaFail = 0;
          const metaFailExit = yield* Effect.exit(
            runPromptWithHandover({
              plan: makeSwitchPlan({ triggerUserTurnId: 'u-4' }),
              acpSessionId: 'acp-claude-meta-fail' as ACPSessionId,
              promptState: { hasPromptStarted: () => false },
              ports: makePorts(),
              runPrompt: Effect.sync(() => {
                promptAfterMetaFail += 1;
              }),
            })
          );
          expect(Exit.isFailure(metaFailExit)).toBe(true);
          expect(Cause.squash(metaFailExit.cause)).toBeInstanceOf(AgentSwitchCommitError);
          expect(promptAfterMetaFail).toBe(0);
        } finally {
          failTargetDoc = false;
          failTargetMeta = false;
          yield* Effect.promise(() => sessionDoc.destroy().catch(() => {}));
          yield* Effect.promise(() => repo.destroy().catch(() => {}));
          store.sqliteStore.close();
          yield* Effect.promise(() => fs.rm(baseDir, { recursive: true, force: true }));
        }
      })
  );
});
