import { publicActivity } from './control/activities';
import { observeCapacity } from './sources/capacity';
import { hasUnresolvedToolEffects, reconcileSessionTurnsLegacy } from './sources/sessions-legacy';
import type { SessionAutomationObservation } from '@/session/automation-observations';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { OrchestrationConnection } from '../orchestration/platform/database';
import { classifyCapacityFailure } from '@/session/acp-error-classification';
import type { RateLimitsSnapshot } from 'acp-extension-core';
import { evaluateAutomationCondition, retainsAutomationGrant } from './actions/authorization';
import { deliveryRequest } from './actions/session-actions-legacy';
import en from '../../../../locales/en.json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchAutomationContext } from './context/fetch';
import { execAutomationCommand } from './context/exec';
import { platformLayer } from '@/platform/process-options';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Arbitrary, Clock, Deferred, Effect, Layer, Fiber, Schema } from 'effect';
import { it as effectIt } from '@effect/vitest';
import type {
  AutomationEvent,
  AutomationRuleDraft,
  CapacityObservation,
} from '@lody/shared/automations';
import { AutomationLedger, automationIdentity } from './storage/ledger';
import {
  configureSessionPolicies,
  internalPolicy,
  sessionPolicySettings,
} from './policies/session';
import {
  DeliveryCoordinator,
  advanceDelivery,
  deliveryCheckpointId,
  deliveryStepCurrent,
  reconcileDeliveryProgressOnConfigure,
  readDeliveryProgress,
  readPullRequestSnapshot,
  startDeliveryEpoch,
  DELIVERY_CI_REPORT_GRACE_MS,
  DELIVERY_EVENT_SOURCE,
  DELIVERY_PR_CREATION_GRACE_MS,
} from './policies/delivery';
import { parseGraphQlMrNode } from '@/lib/git-hosts/gitlab-protocol';
import { evaluateCapacity } from './runtime/capacity';
import { Automations, AutomationHost } from './runtime/engine';
import { evaluateAutomationProgram as evaluateProgram } from './programs/codemode';
import { observeNormalizedPullRequest, observePullRequests } from './sources/pull-requests';
import type { LocalProjectId, SessionId, SessionMeta } from '@lody/shared';

function required<A>(value: A | undefined): A {
  if (value === undefined) throw new Error('Missing fixture value');
  return value;
}

const evaluateAutomationProgram = (
  program: string,
  context: import('@lody/shared/automations').AutomationProgramContext,
  read: (
    input: import('@lody/shared/automations').AutomationReadRequest
  ) => Promise<import('@lody/shared/automations').AutomationReadResponse>
) =>
  Effect.runPromise(
    evaluateProgram(program, context, (input) => Effect.tryPromise(() => read(input)))
  );

const roots: string[] = [];
const stores: AutomationLedger[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const event: AutomationEvent = {
  id: 'run:1:attempt:1',
  source: 'github/repo/owner/project',
  type: 'github.workflow.completed',
  version: 1,
  subject: 'pr/42',
  observedAt: 100,
  scope: { workspaceId: 'workspace', sessionId: 'session' },
  data: { headSha: 'current', conclusion: 'failure' },
  provenance: 'poll',
  completeness: 'observed',
  depth: 0,
};
const draft: AutomationRuleDraft = {
  id: 'rule',
  name: 'CI response',
  scope: { workspaceId: 'workspace' },
  selector: { types: [event.type] },
  enabled: true,
  handler: {
    kind: 'agent',
    invocation: {
      target: { kind: 'existing', sessionId: 'session', onUnavailable: 'blocked' },
      input: { kind: 'external_event', ref: 'event' },
      ifBusy: 'enqueue',
    },
  },
  grants: {
    actions: ['agent.invoke'],
    sessionIds: ['session'],
    agentRoleIds: [],
    bindingIds: [],
    allowLinkedSession: false,
    allowCapacityAttempt: false,
  },
  budget: { maxActionsPerEvent: 10, maxInvocationsPerCorrelation: 2, maxDepth: 4 },
};
const intent = { key: 'step', action: { kind: 'agent.invoke', parameters: {} } };
function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'lody-automations-'));
  roots.push(root);
  const filename = path.join(root, 'automations.sqlite');
  const open = () => {
    const ledger = new AutomationLedger({ kind: 'disk', path: filename }, 'workspace', 'machine');
    stores.push(ledger);
    return ledger;
  };
  const ledger = open();
  ledger.upsert(draft, 'user', 1);
  return { ledger, open };
}
/** Structural access to the ledger's own connection for schema-level assertions. */
const rawDb = (ledger: AutomationLedger) =>
  (
    ledger as unknown as {
      connection: {
        raw: {
          prepare: (sql: string) => {
            all: (...args: unknown[]) => Array<Record<string, unknown>>;
            get: (...args: unknown[]) => Record<string, unknown> | undefined;
            run: (...args: unknown[]) => unknown;
          };
        };
      };
    }
  ).connection.raw;

describe('Automation durability', () => {
  it('activates only the current confirmed failure once when recovery is enabled', () => {
    const { ledger, open } = fixture();
    const work = {
      id: 'capacity-work',
      ownerUserId: 'user',
      updatedAt: 100,
      sessionId: 'session',
      turnId: 'current',
      nativeSessionId: 'native',
      bindingId: 'binding',
      fingerprint: 'config',
      inputRef: 'current',
      confirmedBoundary: 'assistant',
      unresolvedEffects: false,
      release: 'released' as const,
      state: 'blocked_on_capacity' as const,
      attempts: 0,
    };
    ledger.recordWork(work, {
      ...event,
      id: work.id,
      source: 'session/session',
      type: 'provider.quota.exhausted',
      subject: work.id,
      data: { workId: work.id, bindingId: work.bindingId },
    });
    configureSessionPolicies(ledger, 'session', 'user', { recoverCapacity: true }, 101);
    ledger.activateCurrentCapacityFailure('session', 'newer', 102);
    expect(ledger.deliveries()).toHaveLength(0);
    ledger.activateCurrentCapacityFailure('session', 'current', 103);
    expect(ledger.deliveries()).toHaveLength(1);
    expect(ledger.deliveries()[0]?.event.data.workId).toBe(work.id);
    ledger.close();
    const reopened = open();
    reopened.activateCurrentCapacityFailure('session', 'current', 104);
    expect(reopened.deliveries()).toHaveLength(1);
  });

  it('rolls back the recovery setting when activation fails', () => {
    const { ledger } = fixture();
    expect(() =>
      ledger.configureSession(
        () => {
          configureSessionPolicies(ledger, 'session', 'user', { recoverCapacity: true }, 100);
          throw new Error('activation failed');
        },
        'session',
        'current',
        100
      )
    ).toThrow('activation failed');
    expect(ledger.rules().some((rule) => rule.name === 'recover-capacity')).toBe(false);
  });
  const fact = (index: number, released = true): SessionAutomationObservation => ({
    sessionId: 'session' as SessionId,
    turnId: `input-${index}`,
    assistantTurnId: `assistant-${index}`,
    userId: 'user',
    inputConfig: {},
    compactRuntime: { cliType: 'builtin', agentType: 'codex', agentConfigId: 'agent-1' },
    inputPointers: {
      latestUserMsgId: `input-${index}`,
      lastHandledUserMsgId: `input-${index}`,
    },
    outcome: 'completed',
    released,
    finalized: true,
    observedAt: index,
  });
  const manager = {
    repo: { getDocMeta: async () => ({ meta: { machineId: 'machine', userId: 'user' } }) },
  } as unknown as LoroDocumentManager;

  it('freezes only the compact input whitelist and never persists prompt content', async () => {
    const { ledger } = fixture();
    const observation = {
      ...fact(7),
      inputConfig: {
        prompt: 'private prompt marker',
        inputBlocks: [{ type: 'text' as const, text: 'private block marker' }],
        modelId: 'model-1',
        modeId: 'mode-1',
        mcpServerIds: ['server-1' as never],
        configOptionValues: { reasoning: 'high', fast: true },
        resume: 'private-native-session' as never,
        chainDepth: 4,
        _lodyStandaloneCreate: true as const,
      },
    };
    ledger.stageTurn(observation);
    await reconcileSessionTurnsLegacy(
      ledger,
      manager,
      () => 'normal',
      () => {},
      101
    );
    const observed = required(ledger.sessionEvents('session', -1, 200)[0]);
    expect(observed.data.idleBoundary).toMatchObject({
      version: 1,
      assistantTurnId: 'assistant-7',
      inputConfig: {
        modelId: 'model-1',
        modeId: 'mode-1',
        mcpServerIds: ['server-1'],
        configOptionValues: { reasoning: 'high', fast: true },
      },
    });
    expect(JSON.stringify(observed)).not.toContain('private prompt marker');
    expect(JSON.stringify(observed)).not.toContain('private block marker');
    expect(JSON.stringify(observed)).not.toContain('private-native-session');
  });

  it('reports invalid maintenance selections without dropping the finalized observation', async () => {
    const { ledger } = fixture();
    const failures: unknown[] = [];
    ledger.stageTurn({ ...fact(8), inputConfig: { mcpServerIds: [123] } as never });
    await reconcileSessionTurnsLegacy(
      ledger,
      manager,
      () => 'normal',
      (cause) => failures.push(cause),
      100
    );
    expect(failures).toEqual([new Error('AUTOMATION_COMPACT_BOUNDARY_INVALID')]);
    expect(ledger.sessionEvents('session', -1, 200)).toMatchObject([
      { type: 'session.turn.finalized', subject: 'input-8' },
    ]);
    expect(ledger.sessionEvents('session', -1, 200)[0]?.data.idleBoundary).toBeUndefined();
    expect(ledger.stagedTurns(100)).toEqual([]);
  });

  it('captures an inbox turn boundary from the last handled user pointers', async () => {
    const { ledger } = fixture();
    ledger.stageTurn({
      ...fact(7),
      turnId: 'inbox:completion:7',
    });
    await reconcileSessionTurnsLegacy(
      ledger,
      manager,
      () => 'normal',
      () => {},
      101
    );
    const observed = required(ledger.sessionEvents('session', -1, 200)[0]);
    expect(observed.data.idleBoundary).toMatchObject({
      assistantTurnId: 'assistant-7',
      inputPointers: {
        latestUserMsgId: 'input-7',
        lastHandledUserMsgId: 'input-7',
      },
    });
  });

  it('consumes later observations with smaller hashes without restarting or an empty scan', async () => {
    const { ledger } = fixture();
    const facts = [fact(1), fact(2)].sort((a, b) =>
      automationIdentity(b.sessionId, b.assistantTurnId).localeCompare(
        automationIdentity(a.sessionId, a.assistantTurnId)
      )
    );
    for (const outcome of facts) {
      ledger.stageTurn(outcome);
      await reconcileSessionTurnsLegacy(
        ledger,
        manager,
        () => 'normal',
        () => {},
        100
      );
    }
    expect(ledger.sessionEvents('session', -1, 200)).toHaveLength(2);
    expect(ledger.stagedTurns(100)).toEqual([]);
  });

  it('observes a turn a teammate sent in a Session on this machine', async () => {
    const { ledger } = fixture();
    ledger.stageTurn({ ...fact(1), userId: 'teammate' });
    await reconcileSessionTurnsLegacy(
      ledger,
      manager,
      () => 'normal',
      () => {},
      100
    );
    expect(ledger.sessionEvents('session', -1, 200)).toMatchObject([{ subject: 'input-1' }]);
  });

  it('retries pending release and failed reads across restart without starving the next batch', async () => {
    const { ledger, open } = fixture();
    for (let index = 0; index < 101; index++) ledger.stageTurn(fact(index, false));
    const failures: unknown[] = [];
    const report = (cause: unknown) => failures.push(cause);
    await reconcileSessionTurnsLegacy(ledger, manager, () => 'unreleased', report, 100);
    expect(ledger.stagedTurns(100).map((item) => item.fact.turnId)).toEqual(['input-100']);
    await reconcileSessionTurnsLegacy(ledger, manager, () => 'normal', report, 100);
    expect(ledger.sessionEvents('session', -1, 200).map((observed) => observed.subject)).toEqual([
      'input-100',
    ]);
    ledger.close();
    const recovered = open();
    expect(recovered.stagedTurns(15_099)).toEqual([]);
    const unavailable = {
      repo: {
        getDocMeta: async () => {
          throw new Error('read unavailable');
        },
      },
    } as unknown as LoroDocumentManager;
    await reconcileSessionTurnsLegacy(recovered, unavailable, () => 'normal', report, 15_100);
    expect(failures).toHaveLength(100);
    expect(recovered.stagedTurns(30_099)).toEqual([]);
    await reconcileSessionTurnsLegacy(recovered, manager, () => 'normal', report, 30_100);
    expect(recovered.stagedTurns(30_100)).toEqual([]);
    expect(recovered.sessionEvents('session', -1, 200)).toHaveLength(101);
    expect(
      recovered.sessionEvents('session', -1, 200).some((observed) => observed.subject === 'input-0')
    ).toBe(true);
  });

  it('preserves staged outcomes when upgrading the ledger and wakes refreshed release evidence', () => {
    const { ledger, open } = fixture();
    const location = ledger.location;
    ledger.close();
    const database = new OrchestrationConnection(location);
    database.raw.exec(`DROP TABLE turn_observations;
      CREATE TABLE turn_observations (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      PRAGMA user_version = 1;`);
    const outcome = fact(1, false);
    const id = automationIdentity(outcome.sessionId, outcome.assistantTurnId);
    database.raw
      .prepare('INSERT INTO turn_observations VALUES (?,?)')
      .run(id, JSON.stringify(outcome));
    database.close();
    const recovered = open();
    expect(recovered.stagedTurns(0)).toEqual([{ id, fact: outcome }]);
    recovered.deferTurn(id, 15_000);
    recovered.stageTurn({ ...outcome, released: true });
    recovered.stageTurn(outcome);
    expect(recovered.stagedTurns(1)).toEqual([{ id, fact: { ...outcome, released: true } }]);
  });

  it('commits a polling baseline without fabricating events and freezes later rule revisions', () => {
    const { ledger, open } = fixture();
    ledger.observe(event.source, { revision: 'baseline', observedAt: 10, data: {} }, [event]);
    expect(ledger.deliveries()).toEqual([]);
    ledger.observe(event.source, { revision: 'next', observedAt: 100, data: {} }, [event]);
    ledger.upsert({ ...draft, name: 'changed' }, 'user', 101, 1);
    ledger.close();
    const recovered = open();
    recovered.publish(event);
    const [delivery] = recovered.deliveries();
    expect(recovered.deliveries()).toHaveLength(1);
    expect(delivery?.rule.name).toBe('CI response');
    expect(recovered.checkpoint(event.source)?.revision).toBe('next');
    const receipt = recovered.accept(required(delivery), intent, 102);
    expect(recovered.accept(required(delivery), intent, 103)).toEqual(receipt);
    expect(() =>
      recovered.accept(
        required(delivery),
        { ...intent, action: { ...intent.action, parameters: { changed: true } } },
        104
      )
    ).toThrow('AUTOMATION_IDEMPOTENCY_CONFLICT');
  });

  it('does not route old facts to newly created rules across restart', () => {
    const { ledger, open } = fixture();
    ledger.publish(event);
    ledger.upsert({ ...draft, id: 'later' }, 'user', 120);
    ledger.publish(event);
    expect(ledger.deliveries().map((d) => d.rule.id)).toEqual(['rule']);
    ledger.close();
    const recovered = open();
    recovered.publish(event);
    expect(recovered.deliveries().map((d) => d.rule.id)).toEqual(['rule']);
  });

  it('budgets causally related invocations across events and survives repeated acceptance', () => {
    const { ledger } = fixture();
    for (let index = 0; index < 3; index++)
      ledger.publish({ ...event, id: `run:${index}`, correlationId: 'fix-loop' });
    const deliveries = ledger.deliveries();
    ledger.accept(required(deliveries[0]), intent, 100);
    ledger.accept(required(deliveries[0]), intent, 101);
    ledger.accept(required(deliveries[1]), intent, 102);
    expect(() => ledger.accept(required(deliveries[2]), intent, 103)).toThrow(
      'AUTOMATION_INVOCATION_BUDGET_EXHAUSTED'
    );
    expect(ledger.activities()).toHaveLength(2);
  });

  it('reconciles an effect after a lost acknowledgement without invoking it twice', async () => {
    const { ledger } = fixture();
    ledger.publish(event);
    const acceptedTargets = new Set<string>();
    const host = Layer.succeed(AutomationHost, {
      authorize: () => Effect.succeed({ value: 'yes', reason: 'authorized' }),
      condition: () => Effect.succeed({ value: 'yes', reason: 'current' }),
      prepare: () => Effect.succeed({ state: 'resolved', prepared: {} }),
      submit: (receipt) =>
        Effect.sync(() => {
          if (acceptedTargets.has(receipt.turnId)) throw new Error('duplicate effect');
          acceptedTargets.add(receipt.turnId);
        }).pipe(Effect.andThen(Effect.fail(new Error('ack lost')))),
      reconcile: (receipt) =>
        Effect.succeed({ state: acceptedTargets.has(receipt.turnId) ? 'settled' : 'unknown' }),
      cancel: () => Effect.succeed({ state: 'cancelled' }),
      report: () => Effect.void,
    });
    const layer = Automations.layer(ledger).pipe(Layer.provide(host));
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* Automations;
          yield* runtime.pass;
          const receipt = required(ledger.activities()[0]);
          expect(receipt.state).toBe('unknown');
          ledger.update(receipt.id, 'unknown', { retryAt: 0 }, 100);
          yield* runtime.pass;
          expect(ledger.receipt(receipt.id)?.state).toBe('settled');
          expect(acceptedTargets).toEqual(new Set([receipt.turnId]));
        }).pipe(Effect.provide(layer))
      )
    );
  });
});

describe('Capacity evidence', () => {
  it.each([
    [undefined, Number.MAX_SAFE_INTEGER],
    [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER - 1],
  ])('waits for quota evidence with reset estimate %s', async (retryAt, expectedRetryAt) => {
    const { ledger } = fixture();
    configureSessionPolicies(ledger, 'session', 'user', { recoverCapacity: true }, 1);
    const work = {
      id: 'unknown-quota',
      ownerUserId: 'user',
      updatedAt: 1,
      sessionId: 'session',
      turnId: 'input',
      nativeSessionId: 'native',
      bindingId: 'account',
      fingerprint: 'config-version',
      inputRef: 'input',
      confirmedBoundary: 'assistant',
      unresolvedEffects: false,
      release: 'released' as const,
      state: 'blocked_on_capacity' as const,
      attempts: 0,
    };
    ledger.recordWork(work, {
      ...event,
      id: work.id,
      source: 'session/session',
      type: 'provider.quota.exhausted',
      subject: work.id,
      data: {
        workId: work.id,
        bindingId: work.bindingId,
        ...(retryAt === undefined ? {} : { retryAt }),
      },
    });
    const delivery = required(ledger.deliveries().find((item) => item.event.id === work.id));
    const receipt = ledger.accept(delivery, required(internalPolicy(delivery)[0]), 101);
    ledger.finishDelivery(delivery, undefined, 101);
    let submitted = false;
    const host = Layer.succeed(AutomationHost, {
      authorize: () =>
        Effect.succeed({ value: 'unknown' as const, reason: 'capacity_observation_stale' }),
      condition: () => Effect.succeed({ value: 'yes' as const, reason: 'current' }),
      prepare: () => Effect.succeed({ state: 'resolved' as const, prepared: {} }),
      submit: () =>
        Effect.sync(() => {
          submitted = true;
          return { state: 'settled' as const };
        }),
      reconcile: () => Effect.succeed({ state: 'settled' as const }),
      cancel: () => Effect.succeed({ state: 'cancelled' as const }),
      report: () => Effect.void,
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* Automations;
          yield* runtime.pass;
          expect(ledger.receipt(receipt.id)).toMatchObject({
            state: 'blocked',
            retryAt: expectedRetryAt,
          });
          expect(submitted).toBe(false);
        }).pipe(Effect.provide(Automations.layer(ledger).pipe(Layer.provide(host))))
      )
    );
  });
  it('keeps an availability wake that arrives while a quota check is in flight', async () => {
    const { ledger } = fixture();
    configureSessionPolicies(ledger, 'session', 'user', { recoverCapacity: true }, 1);
    const work = {
      id: 'race-work',
      ownerUserId: 'user',
      updatedAt: 1,
      sessionId: 'session',
      turnId: 'input',
      nativeSessionId: 'native',
      bindingId: 'account',
      fingerprint: 'config-version',
      inputRef: 'input',
      confirmedBoundary: 'assistant',
      unresolvedEffects: false,
      release: 'released' as const,
      state: 'blocked_on_capacity' as const,
      attempts: 0,
    };
    ledger.recordWork(work, {
      ...event,
      id: work.id,
      source: 'session/session',
      type: 'provider.quota.exhausted',
      subject: work.id,
      data: { workId: work.id, bindingId: work.bindingId },
    });
    const delivery = required(ledger.deliveries().find((item) => item.event.id === work.id));
    const receipt = ledger.accept(delivery, required(internalPolicy(delivery)[0]), 101);
    ledger.finishDelivery(delivery, undefined, 101);
    const entered = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const submitted = Deferred.makeUnsafe<void>();
    let checks = 0;
    const host = Layer.succeed(AutomationHost, {
      authorize: () =>
        ++checks === 1
          ? Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as({
                value: 'no' as const,
                reason: 'capacity_exhausted',
                retryAt: Number.MAX_SAFE_INTEGER,
              })
            )
          : Effect.succeed({ value: 'yes' as const, reason: 'authorized' }),
      condition: () => Effect.succeed({ value: 'yes' as const, reason: 'current' }),
      prepare: () => Effect.succeed({ state: 'resolved' as const, prepared: {} }),
      submit: () =>
        Deferred.succeed(submitted, undefined).pipe(Effect.as({ state: 'settled' as const })),
      reconcile: () => Effect.succeed({ state: 'settled' as const }),
      cancel: () => Effect.succeed({ state: 'cancelled' as const }),
      report: () => Effect.void,
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* Automations;
          yield* Deferred.await(entered);
          const now = yield* Clock.currentTimeMillis;
          observeCapacity(
            ledger,
            { bindingId: 'account', fingerprint: 'config-version' },
            {
              fetchedAtEpochSeconds: Math.floor(now / 1000),
              rateLimits: [
                {
                  limitId: 'quota',
                  scope: { providerId: 'provider' },
                  windows: [
                    { usedPercent: 0, windowDurationSeconds: 18000, resetsAtEpochSeconds: null },
                  ],
                },
              ],
            },
            'push',
            now
          );
          yield* runtime.wake;
          yield* Deferred.succeed(release, undefined);
          yield* Deferred.await(submitted);
          yield* runtime.pass;
          expect(ledger.receipt(receipt.id)?.state).toBe('settled');
        }).pipe(
          Effect.provide(Automations.layer(ledger).pipe(Layer.provide(host))),
          Effect.timeout('5 seconds')
        )
      )
    );
  });
  it('wakes only matching quota work on a confirmed available observation, including after restart', () => {
    const { ledger, open } = fixture();
    configureSessionPolicies(ledger, 'session', 'user', { recoverCapacity: true }, 1);
    const work = {
      id: 'quota-work',
      ownerUserId: 'user',
      updatedAt: 1,
      sessionId: 'session',
      turnId: 'input',
      nativeSessionId: 'native',
      bindingId: 'account',
      fingerprint: 'config-version',
      modelId: 'model-a',
      inputRef: 'input',
      confirmedBoundary: 'assistant',
      unresolvedEffects: false,
      release: 'released' as const,
      state: 'blocked_on_capacity' as const,
      attempts: 0,
    };
    ledger.recordWork(work, {
      ...event,
      id: work.id,
      source: 'session/session',
      type: 'provider.quota.exhausted',
      subject: work.id,
      data: { workId: work.id, bindingId: work.bindingId, retryAt: 500000 },
    });
    const delivery = required(ledger.deliveries().find((item) => item.event.id === work.id));
    const receipt = ledger.accept(delivery, required(internalPolicy(delivery)[0]), 101);
    ledger.update(receipt.id, 'accepted', { state: 'blocked', retryAt: 500000 }, 101);
    const overloaded = { ...work, id: 'overloaded-work' };
    ledger.recordWork(overloaded, {
      ...event,
      id: overloaded.id,
      source: 'session/session',
      type: 'provider.model.overloaded',
      subject: overloaded.id,
      data: { workId: overloaded.id, bindingId: overloaded.bindingId, retryAt: 500000 },
    });
    const overloadedDelivery = required(
      ledger.deliveries().find((item) => item.event.id === overloaded.id)
    );
    const overloadedReceipt = ledger.accept(
      overloadedDelivery,
      required(internalPolicy(overloadedDelivery)[0]),
      101
    );
    ledger.update(overloadedReceipt.id, 'accepted', { state: 'blocked', retryAt: 500000 }, 101);
    const snapshot = (usedPercent: number): RateLimitsSnapshot => ({
      fetchedAtEpochSeconds: 100,
      rateLimits: [
        {
          limitId: 'quota',
          scope: { providerId: 'provider', modelId: 'model-a' },
          windows: [{ usedPercent, windowDurationSeconds: 18000, resetsAtEpochSeconds: 500 }],
        },
      ],
    });
    observeCapacity(
      ledger,
      { bindingId: 'account', fingerprint: 'other' },
      snapshot(0),
      'push',
      100000
    );
    expect(ledger.receipt(receipt.id)?.retryAt).toBe(500000);
    observeCapacity(
      ledger,
      { bindingId: 'account', fingerprint: 'config-version' },
      snapshot(100),
      'push',
      100000
    );
    expect(ledger.receipt(receipt.id)?.retryAt).toBe(500000);
    const available = { ...snapshot(0), fetchedAtEpochSeconds: 101 };
    observeCapacity(
      ledger,
      { bindingId: 'account', fingerprint: 'config-version' },
      available,
      'push',
      101000
    );
    expect(ledger.receipt(receipt.id)).toMatchObject({ retryAt: 101000, capacityWakeRevision: 1 });
    expect(ledger.receipt(overloadedReceipt.id)?.retryAt).toBe(500000);
    ledger.close();
    const recovered = open();
    expect(recovered.pending(101000).map((item) => item.id)).toContain(receipt.id);
    observeCapacity(
      recovered,
      { bindingId: 'account', fingerprint: 'config-version' },
      available,
      'push',
      101000
    );
    expect(recovered.receipt(receipt.id)?.capacityWakeRevision).toBe(1);
  });
  const observation: CapacityObservation = {
    bindingId: 'account',
    fingerprint: 'config-version',
    observedAt: 100,
    validUntil: 200,
    source: 'query',
    authentication: 'valid',
    billing: 'valid',
    windows: [
      { id: 'five-hour', usedPercent: 10 },
      { id: 'weekly', usedPercent: 100, resetsAt: 1000 },
    ],
  };
  const binding = { bindingId: 'account', fingerprint: 'config-version' };
  it('keeps weekly exhaustion authoritative after the short window recovers', () => {
    expect(evaluateCapacity(observation, binding, 150)).toEqual({
      value: 'no',
      reason: 'capacity_exhausted',
      retryAt: 1000,
    });
    expect(evaluateCapacity(observation, binding, 1001).value).toBe('unknown');
    expect(
      evaluateCapacity(observation, { ...binding, fingerprint: 'new-account' }, 150).value
    ).toBe('unknown');
    expect(
      evaluateCapacity(
        { ...observation, windows: [{ id: 'weekly', usedPercent: 10 }] },
        binding,
        150
      ).value
    ).toBe('yes');
  });

  it('publishes availability only on a recorded outage recovery while every fresh evidence wakes recovery', () => {
    const { ledger } = fixture();
    configureSessionPolicies(ledger, 'session', 'user', { recoverCapacity: true }, 1);
    const work = {
      id: 'parked-work',
      ownerUserId: 'user',
      updatedAt: 1,
      sessionId: 'session',
      turnId: 'input',
      nativeSessionId: 'native',
      bindingId: 'account',
      fingerprint: 'config-version',
      inputRef: 'input',
      confirmedBoundary: 'assistant',
      unresolvedEffects: false,
      release: 'released' as const,
      state: 'blocked_on_capacity' as const,
      attempts: 0,
    };
    ledger.recordWork(work, {
      ...event,
      id: work.id,
      source: 'session/session',
      type: 'provider.quota.exhausted',
      subject: work.id,
      data: { workId: work.id, bindingId: work.bindingId },
    });
    const delivery = required(ledger.deliveries().find((item) => item.event.id === work.id));
    const receipt = ledger.accept(delivery, required(internalPolicy(delivery)[0]), 101);
    ledger.update(receipt.id, 'accepted', { state: 'blocked', retryAt: 900_000 }, 102);
    const transitions = () =>
      (
        rawDb(ledger)
          .prepare("SELECT COUNT(*) AS n FROM events WHERE type='provider.capacity.available'")
          .get() as { n: number }
      ).n;
    const snapshot = (usedPercent: number, fetchedAt: number): RateLimitsSnapshot => ({
      fetchedAtEpochSeconds: fetchedAt,
      rateLimits: [
        {
          limitId: 'quota',
          scope: { providerId: 'provider' },
          windows: [{ usedPercent, windowDurationSeconds: 18000, resetsAtEpochSeconds: 500 }],
        },
      ],
    });
    // 'unknown' -> 'yes' wakes the parked receipt on fresh evidence but publishes nothing.
    observeCapacity(
      ledger,
      { bindingId: 'account', fingerprint: 'config-version' },
      snapshot(0, 100),
      'push',
      100_000
    );
    expect(transitions()).toBe(0);
    expect(ledger.receipt(receipt.id)).toMatchObject({
      retryAt: 100_000,
      capacityWakeRevision: 1,
    });
    observeCapacity(
      ledger,
      { bindingId: 'account', fingerprint: 'config-version' },
      snapshot(0, 200),
      'push',
      200_000
    );
    expect(transitions()).toBe(0);
    // 'no' -> 'yes': the recorded outage recovering publishes exactly once.
    observeCapacity(
      ledger,
      { bindingId: 'account', fingerprint: 'config-version' },
      snapshot(100, 250),
      'push',
      250_000
    );
    observeCapacity(
      ledger,
      { bindingId: 'account', fingerprint: 'config-version' },
      snapshot(0, 300),
      'push',
      300_000
    );
    expect(transitions()).toBe(1);
    // A gap past the 5-minute freshness bound reads 'unknown': no second recovery.
    observeCapacity(
      ledger,
      { bindingId: 'account', fingerprint: 'config-version' },
      snapshot(0, 610),
      'push',
      610_000
    );
    expect(transitions()).toBe(1);
    observeCapacity(
      ledger,
      { bindingId: 'account', fingerprint: 'other' },
      snapshot(0, 615),
      'push',
      615_000
    );
    expect(transitions()).toBe(1);
  });
});

describe('JavaScript conditions', () => {
  const context = { sessionId: 'session', workspaceId: 'workspace', now: 100 };
  it('passes command results through the condition interpreter', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'lody-automation-exec-'));
    roots.push(root);
    const program = `async ({ctx}) => {
      const result = await ctx.exec({command: ${JSON.stringify(process.execPath)}, args: ['-e', 'process.stdout.write("ready"); process.exitCode = 7']});
      return result.exitCode === 7 ? {resumeText: result.stdout} : false;
    }`;
    const result = await Effect.runPromise(
      evaluateProgram(
        program,
        context,
        () => Effect.fail('unexpected read'),
        false,
        (input) =>
          execAutomationCommand(input, root, { PATH: process.env.PATH }).pipe(
            Effect.provide(platformLayer({}))
          )
      )
    );
    expect(result).toEqual({ resumeText: 'ready' });
  });
  it('exposes buffered HTTP responses to conditions', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"ready":true}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    try {
      expect(
        await evaluateAutomationProgram(
          `async ({ctx}) => {
        const response = await ctx.fetch('https://example.com/status');
        const data = await response.json();
        return response.ok && data.ready ? { resumeText: 'Ready' } : false;
      }`,
          context,
          async () => {
            throw new Error('unexpected read');
          }
        )
      ).toEqual({ resumeText: 'Ready' });
    } finally {
      fetchMock.mockRestore();
    }
  });
  it('rejects oversized bodies and aborts active HTTP requests', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('x'.repeat(64 * 1024 + 1)))
      .mockImplementationOnce(
        (_url, options) =>
          new Promise((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true,
            });
          })
      );
    try {
      await expect(
        fetchAutomationContext({ url: 'https://example.com' }, new AbortController().signal)
      ).rejects.toThrow('AUTOMATION_FETCH_BODY_TOO_LARGE');
      const controller = new AbortController();
      const pending = fetchAutomationContext({ url: 'https://example.com' }, controller.signal);
      controller.abort();
      await expect(pending).rejects.toThrow('aborted');
    } finally {
      fetchMock.mockRestore();
    }
  });
  it('checks arbitrary state asynchronously and persists one continuation across restart', async () => {
    const { ledger, open } = fixture();
    const program = `async ({ ctx }) => {
      const result = await ctx.read('events');
      if (result.value.status !== 'ready') return false;
      return {resumeText: 'Continue with the result', payload: result.value};
    }`;
    const { wait: wait } = ledger.registerWait(
      { program, intervalMs: 1000 },
      'session',
      'user',
      100
    );
    expect(ledger.registerWait({ program, intervalMs: 1000 }, 'session', 'user', 101).wait.id).toBe(
      wait.id
    );

    const missing = await evaluateAutomationProgram(program, context, async () => ({
      value: { status: 'waiting' },
      observedAt: 100,
    }));
    const claimed = required(ledger.updateWait(wait.id, 'waiting', { state: 'checking' }, 100));
    expect(ledger.finishWait(claimed, missing, 100)?.state).toBe('waiting');
    expect(ledger.dueWaits(1099)).toEqual([]);
    ledger.close();
    const recovered = open();
    const next = required(recovered.dueWaits(1100)[0]);
    recovered.updateWait(next.id, 'waiting', { state: 'checking' }, 1100);
    const result = await evaluateAutomationProgram(program, context, async () => ({
      value: { status: 'ready' },
      observedAt: 1100,
    }));
    const matched = required(recovered.finishWait(next, result, 1100));
    expect(matched).toMatchObject({
      state: 'matched',
      result: { resumeText: 'Continue with the result', payload: { status: 'ready' } },
    });
    expect(recovered.finishWait(next, result, 1101)).toBeUndefined();
    expect(recovered.activities()).toMatchObject([{ sessionId: 'session', state: 'accepted' }]);
    expect(recovered.activities()).toHaveLength(1);
    recovered.cancelWait(next.id, 1102);
    expect(recovered.rule(next.id)?.enabled).toBe(false);
  });
  it('exposes only explicit tools, bounds CPU and rejects malformed results', async () => {
    const invoke = (program: string) =>
      evaluateAutomationProgram(program, context, async () => {
        throw new Error('No tools needed');
      });
    expect(
      await invoke(`() => {
      if (typeof process !== 'undefined' || typeof require !== 'undefined' || typeof fetch !== 'undefined') throw new Error('host leaked');
      return false;
    }`)
    ).toBe(false);
    await expect(invoke(`() => ({}).constructor.constructor('return this')()`)).rejects.toThrow();
    expect(await invoke('async () => false; // A normal function file\n')).toBe(false);
    const expire = (program: string) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const clock = yield* Clock.Clock;
          const immediateClock: Clock.Clock = {
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            monotonicTimeNanos: clock.monotonicTimeNanos,
            currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
            currentTimeMillis: clock.currentTimeMillis,
            currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
            currentTimeNanos: clock.currentTimeNanos,
            sleep: () => Effect.void,
          };
          return yield* evaluateProgram(program, context, () =>
            Effect.fail('unexpected read')
          ).pipe(Effect.provideService(Clock.Clock, immediateClock));
        })
      );
    await expect(expire('() => { while (true) {} }')).rejects.toThrow('timed out');
    await expect(invoke('async () => true')).rejects.toThrow();
    await expect(invoke('async () => ({resumeText: ""})')).rejects.toThrow();
    await expect(expire('async () => new Promise(() => {})')).rejects.toThrow('timed out');
  });
  it('bounds condition reads and validates returned observations', async () => {
    const read = () => Effect.succeed({ value: null, observedAt: 100 });
    await expect(
      Effect.runPromise(
        evaluateProgram(
          `async ({ctx}) => { for (let i = 0; i < 33; i++) await ctx.read('events'); return false; }`,
          context,
          read
        )
      )
    ).rejects.toThrow();
    await expect(
      Effect.runPromise(
        evaluateProgram(
          `async ({ctx}) => { await ctx.read('events'); return false; }`,
          context,
          () => Effect.succeed({ value: 'x'.repeat(128 * 1024), observedAt: 100 })
        )
      )
    ).rejects.toThrow();
  });
  it('aborts a fetch when the evaluation is interrupted', async () => {
    const entered = Deferred.makeUnsafe<void>();
    let aborted = false;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => {
              aborted = true;
              reject(new Error('aborted'));
            },
            { once: true }
          );
          Effect.runSync(Deferred.succeed(entered, undefined));
        })
    );
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fiber = yield* evaluateProgram(
              `async ({ctx}) => { await ctx.fetch('https://example.com'); return false; }`,
              context,
              () => Effect.fail('unexpected read')
            ).pipe(Effect.forkChild);
            yield* Deferred.await(entered);
            yield* Fiber.interrupt(fiber);
            expect(aborted).toBe(true);
          })
        )
      );
    } finally {
      fetchMock.mockRestore();
    }
  });
  it('interrupts and joins an in-flight scoped read on cancellation', async () => {
    const entered = Deferred.makeUnsafe<void>();
    let closed = false;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* evaluateProgram(
            `async ({ctx}) => { await ctx.read('events'); return false; }`,
            context,
            () =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(
                  Effect.sync(() => {
                    closed = true;
                  })
                )
              )
          ).pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          yield* Fiber.interrupt(fiber);
          expect(closed).toBe(true);
        })
      )
    );
  });
  it('validates a registration without executing its condition or reads', async () => {
    const result = await Effect.runPromise(
      evaluateProgram(
        `async ({ctx}) => { await ctx.read('events'); return false; }`,
        context,
        () => Effect.fail(new Error('unexpected read')),
        true
      )
    );
    expect(result).toBe(false);
    await expect(
      Effect.runPromise(evaluateProgram('this is invalid', context, () => Effect.never, true))
    ).rejects.toThrow();
  });
  it('does not accept a late result after cancellation or expiry', () => {
    const { ledger } = fixture();
    const { wait: wait } = ledger.registerWait(
      { program: '() => false', intervalMs: 1000, expiresAt: 500 },
      'session',
      'user',
      100
    );
    ledger.updateWait(wait.id, 'waiting', { state: 'checking' }, 100);
    ledger.cancelWait(wait.id, 101);
    expect(ledger.finishWait(wait, { resumeText: 'Late' }, 102)).toBeUndefined();
    const { wait: next } = ledger.registerWait(
      { program: '() => false', intervalMs: 1000, expiresAt: 500 },
      'session',
      'user',
      102
    );
    ledger.updateWait(next.id, 'waiting', { state: 'checking' }, 102);
    expect(ledger.finishWait(next, { resumeText: 'Late' }, 500)?.state).toBe('expired');
    expect(ledger.activities()).toEqual([]);
  });
});

describe('PR observations', () => {
  it('emits an observed transition once and ignores a late older provider response', () => {
    const { ledger } = fixture();
    ledger.upsert({ ...draft, selector: { types: ['github.pr.merged'] } }, 'user', 2, 1);
    const meta = { id: 'session', machineId: 'machine' } as SessionMeta;
    const pr = {
      number: 42,
      url: 'https://github.com/owner/project/pull/42',
      status: 'open' as const,
      headRefName: 'topic',
      updatedAt: '2026-10-20T10:00:00Z',
      ciState: null,
      mergeState: null,
    };
    observePullRequests(ledger, meta, 'owner/project', [pr], 100);
    observePullRequests(
      ledger,
      meta,
      'owner/project',
      [{ ...pr, status: 'merged', updatedAt: '2026-10-20T11:00:00Z' }],
      200
    );
    observePullRequests(ledger, meta, 'owner/project', [pr], 300);
    observePullRequests(
      ledger,
      meta,
      'owner/project',
      [{ ...pr, status: 'merged', updatedAt: '2026-10-20T11:00:00Z' }],
      400
    );
    expect(ledger.deliveries()).toHaveLength(1);
    expect(ledger.deliveries()[0]?.event.type).toBe('github.pr.merged');
  });
});

describe('Invocation authority', () => {
  it('cannot enlarge accepted target permissions through a later rule revision', () => {
    const { ledger } = fixture();
    ledger.publish(event);
    const receipt = ledger.accept(
      required(ledger.deliveries()[0]),
      {
        key: 'invoke',
        action: {
          kind: 'agent.invoke',
          parameters: {
            target: { kind: 'existing', sessionId: 'other', onUnavailable: 'blocked' },
            input: { kind: 'external_event', ref: 'event' },
          },
        },
      },
      100
    );
    const expanded = ledger.upsert(
      { ...draft, grants: { ...draft.grants, sessionIds: ['session', 'other'] } },
      'user',
      101,
      1
    );
    expect(retainsAutomationGrant(receipt, expanded)).toBe(false);
    expect(
      retainsAutomationGrant(
        {
          ...receipt,
          intent: {
            ...receipt.intent,
            action: {
              kind: 'agent.invoke',
              parameters: {
                target: { kind: 'existing', sessionId: 'session', onUnavailable: 'blocked' },
                input: { kind: 'external_event', ref: 'event' },
              },
            },
          },
        },
        expanded
      )
    ).toBe(true);
  });
});

describe('Recovery evidence and activity inspection', () => {
  it('retains an exhausted weekly window when a later push reports only the short window', () => {
    const { ledger } = fixture();
    const binding = { bindingId: 'config', fingerprint: 'launch' };
    const snapshot = (time: number, weekly: boolean): RateLimitsSnapshot => ({
      fetchedAtEpochSeconds: time,
      rateLimits: [
        {
          scope: { providerId: 'synthetic' },
          limitId: 'account',
          windows: [
            {
              usedPercent: 10,
              windowDurationSeconds: 18000,
              resetsAtEpochSeconds: 1000,
              label: 'short',
            },
            ...(weekly
              ? [
                  {
                    usedPercent: 100,
                    windowDurationSeconds: 604800,
                    resetsAtEpochSeconds: 2000,
                    label: 'weekly',
                  },
                ]
              : []),
          ],
        },
      ],
    });
    observeCapacity(ledger, binding, snapshot(100, true), 'push', 100000);
    observeCapacity(ledger, binding, snapshot(110, false), 'push', 110000);
    expect(evaluateCapacity(ledger.capacity('config'), binding, 110000)).toMatchObject({
      value: 'no',
      reason: 'capacity_exhausted',
    });
    observeCapacity(ledger, binding, snapshot(401, false), 'push', 401000);
    expect(evaluateCapacity(ledger.capacity('config'), binding, 401000)).toMatchObject({
      value: 'unknown',
      reason: 'capacity_window_stale',
    });
    expect(ledger.deliveries()).toEqual([]);
  });
  it('requires structured quota evidence and a confirmed tool boundary', () => {
    expect(
      classifyCapacityFailure({
        code: -32603,
        message: 'model unavailable',
        data: { codexErrorInfo: 'serverOverloaded' },
      })
    ).toBe('provider_overloaded');
    expect(
      classifyCapacityFailure({ code: -32603, message: '429 quota billing limit reached' })
    ).toBeUndefined();
    expect(
      classifyCapacityFailure({
        code: -32603,
        message: 'billing',
        data: { errorKind: 'billing_error' },
      })
    ).toBeUndefined();
    expect(
      classifyCapacityFailure({
        code: -32603,
        message: 'rate limit',
        data: { errorKind: 'rate_limit' },
      })
    ).toBe('rate_limited');
    expect(
      classifyCapacityFailure({
        code: -32603,
        message: "You've hit your session limit · resets 2:30pm (UTC)",
      })
    ).toBe('quota_exhausted');
    expect(hasUnresolvedToolEffects(undefined)).toBe(true);
    expect(hasUnresolvedToolEffects([{ type: 'tool_call', status: 'in_progress' }])).toBe(true);
    expect(hasUnresolvedToolEffects([{ type: 'tool_call', status: 'failed' }])).toBe(true);
    expect(hasUnresolvedToolEffects([{ type: 'tool_call', status: 'completed' }])).toBe(false);
  });
  it('pages handler failures and actions with the same timestamp without leaking another Session', () => {
    const { ledger } = fixture();
    ledger.upsert(
      { ...draft, scope: { workspaceId: 'workspace', sessionId: 'session' } },
      'user',
      2,
      1
    );
    ledger.upsert(
      { ...draft, id: 'other-session', scope: { workspaceId: 'workspace', sessionId: 'other' } },
      'user',
      2
    );
    ledger.publish(event);
    ledger.publish({
      ...event,
      id: 'other-event',
      scope: { workspaceId: 'workspace', sessionId: 'other' },
    });
    const own = ledger.deliveries().find((entry) => entry.rule.id === 'rule');
    if (!own) throw new Error('missing delivery');
    ledger.accept(own, intent, 100);
    ledger.finishDelivery(own, 'handler_failed', 100);
    const first = ledger.activityPage('user', 'session', 1);
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).toBeDefined();
    const second = ledger.activityPage('user', 'session', 1, first.nextCursor);
    expect(second.items).toHaveLength(1);
    expect(first.items[0]?.id).not.toBe(second.items[0]?.id);
    expect([...first.items, ...second.items].map((item) => item.kind).sort()).toEqual([
      'action',
      'handler',
    ]);
    expect([...first.items, ...second.items].find((item) => item.kind === 'handler')).toMatchObject(
      { state: 'failed', reason: 'handler_failed' }
    );
    expect(second.nextCursor).toBeUndefined();
    expect(ledger.activityPage('other-user', undefined, 100).items).toEqual([]);
  });
  it('bounds queued actions while preserving duplicate acceptance and capacity after completion', () => {
    const { ledger } = fixture();
    ledger.upsert({ ...draft, budget: { ...draft.budget, maxPendingActions: 1 } }, 'user', 2, 1);
    ledger.publish(event);
    const delivery = ledger.deliveries()[0];
    if (!delivery) throw new Error('missing delivery');
    const receipt = ledger.accept(delivery, intent, 100);
    expect(ledger.accept(delivery, intent, 101).id).toBe(receipt.id);
    expect(() => ledger.accept(delivery, { ...intent, key: 'second' }, 102)).toThrow(
      'AUTOMATION_QUEUE_BUDGET_EXHAUSTED'
    );
    ledger.update(receipt.id, 'accepted', { state: 'settled' }, 103);
    expect(ledger.accept(delivery, { ...intent, key: 'second' }, 104).state).toBe('accepted');
  });
});

it('cancels a claimed work intent even when input preparation has not finished', () => {
  const { ledger } = fixture();
  ledger.publish(event);
  ledger.putWork({
    id: 'unfinished',
    ownerUserId: 'user',
    updatedAt: 100,
    sessionId: 'session',
    turnId: 'original',
    nativeSessionId: 'native',
    bindingId: 'binding',
    fingerprint: 'config',
    inputRef: 'original',
    confirmedBoundary: 'assistant',
    unresolvedEffects: false,
    release: 'released',
    state: 'blocked_on_capacity',
    attempts: 0,
  });
  const receipt = ledger.accept(
    required(ledger.deliveries()[0]),
    {
      key: 'resume',
      action: {
        kind: 'agent.invoke',
        parameters: {
          target: { kind: 'existing', sessionId: 'session', onUnavailable: 'blocked' },
          input: { kind: 'pending_work', ref: 'unfinished' },
          ifBusy: 'enqueue',
        },
      },
    },
    100
  );
  expect(ledger.claimWork('unfinished', receipt.id)).toBe(true);
  expect(ledger.hasSessionWork('session')).toBe(true);
  ledger.cancel(receipt.id, 101);
  expect(ledger.work('unfinished')?.state).toBe('cancelled');
  expect(ledger.hasSessionWork('session')).toBe(false);
  expect(ledger.claimWork('unfinished', 'other')).toBe(false);
});

it('lets idle compaction ignore passive conditions without ignoring active automation work', () => {
  const { ledger } = fixture();
  const { wait } = ledger.registerWait(
    { program: '() => false', intervalMs: 1000 },
    'session',
    'user',
    100
  );
  expect(ledger.hasSessionWork('session')).toBe(true);
  expect(ledger.hasSessionCompactionBlocker('session', 'compact')).toBe(false);
  const keyed = ledger.registerWait(
    { program: '() => false', key: 'ci', intervalMs: 1000 },
    'session',
    'user',
    100
  ).wait;
  expect(ledger.hasSessionCompactionBlocker('session', 'compact')).toBe(false);
  ledger.cancelWait(keyed.id, 100);

  const checking = required(
    ledger.updateWait(wait.id, 'waiting', { state: 'checking', checks: 1 }, 101)
  );
  expect(ledger.hasSessionCompactionBlocker('session', 'compact')).toBe(true);
  ledger.finishWait(checking, false, 102);
  expect(ledger.hasSessionCompactionBlocker('session', 'compact')).toBe(false);

  const matching = required(
    ledger.updateWait(wait.id, 'waiting', { state: 'checking', checks: 2 }, 103)
  );
  const matched = required(ledger.finishWait(matching, { resumeText: 'Continue' }, 104));
  const continuationId = required(matched.invocationId);
  expect(ledger.hasSessionCompactionBlocker('session', continuationId)).toBe(false);
  expect(ledger.hasSessionCompactionBlocker('session', 'compact')).toBe(true);
  const continuation = required(ledger.receipt(continuationId));
  ledger.update(continuationId, continuation.state, { state: 'settled' }, 105);
  expect(ledger.hasSessionCompactionBlocker('session', 'compact')).toBe(false);

  const run = ledger.registerRun({ command: 'node' }, 'session', 'user', os.tmpdir(), 106);
  expect(ledger.hasSessionCompactionBlocker('session', 'compact')).toBe(true);
  ledger.cancelWait(run.id, 107);
  expect(ledger.hasSessionCompactionBlocker('session', 'compact')).toBe(false);

  ledger.putWork({
    id: 'capacity-work',
    ownerUserId: 'user',
    updatedAt: 108,
    sessionId: 'session',
    turnId: 'turn',
    nativeSessionId: 'native',
    bindingId: 'binding',
    fingerprint: 'config',
    inputRef: 'turn',
    confirmedBoundary: 'assistant',
    unresolvedEffects: false,
    release: 'released',
    state: 'blocked_on_capacity',
    attempts: 0,
    invocationId: 'compact',
  });
  expect(ledger.hasSessionCompactionBlocker('session', 'compact')).toBe(false);
  ledger.putWork({ ...required(ledger.work('capacity-work')), invocationId: 'recovery' });
  expect(ledger.hasSessionCompactionBlocker('session', 'compact')).toBe(true);
  ledger.putWork({ ...required(ledger.work('capacity-work')), state: 'settled' });
  expect(ledger.hasSessionCompactionBlocker('session', 'compact')).toBe(false);
});

it('cancels an invocation without waiting for an unrelated capacity adapter', async () => {
  const { ledger } = fixture();
  ledger.publish(event);
  const delivery = required(ledger.deliveries()[0]);
  const cancel = ledger.accept(delivery, { ...intent, key: 'cancel' }, 100);
  ledger.update(cancel.id, 'accepted', { state: 'queued', retryAt: Number.MAX_SAFE_INTEGER }, 101);
  const slow = ledger.accept(delivery, { ...intent, key: 'slow' }, 100);
  ledger.finishDelivery(delivery);
  const entered = Deferred.makeUnsafe<void>();
  const finish = Deferred.makeUnsafe<void>();
  const host = Layer.succeed(AutomationHost, {
    authorize: (receipt) =>
      receipt.id === slow.id
        ? Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.as({ value: 'yes' as const, reason: 'available' })
          )
        : Effect.succeed({ value: 'yes', reason: 'authorized' }),
    condition: () => Effect.succeed({ value: 'yes', reason: 'current' }),
    prepare: () => Effect.succeed({ state: 'resolved', prepared: {} }),
    submit: () => Effect.succeed({ state: 'queued' }),
    reconcile: () => Effect.succeed({ state: 'queued' }),
    cancel: () => Effect.succeed({ state: 'cancelled' }),
    report: () => Effect.void,
  });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* Automations;
        yield* Deferred.await(entered);
        yield* runtime.cancel(cancel.id);
        expect(ledger.receipt(cancel.id)?.state).toBe('cancelled');
        expect(ledger.receipt(slow.id)?.state).toBe('accepted');
        yield* Deferred.succeed(finish, undefined);
      }).pipe(Effect.provide(Automations.layer(ledger).pipe(Layer.provide(host))))
    )
  );
});

it.each([
  [
    'superseded',
    { value: 'no', reason: 'workflow_superseded', terminalState: 'superseded' },
    'superseded',
    false,
  ],
  [
    'failed',
    { value: 'no', reason: 'target_unavailable', terminalState: 'failed' },
    'failed',
    false,
  ],
  ['temporarily unavailable', { value: 'unknown', reason: 'source_unavailable' }, 'blocked', false],
  ['revoked guard', { value: 'no', reason: 'expired' }, 'superseded', true],
] as const)(
  'persists %s immediately when admission changes during preparation',
  async (_name, after, state, guard) => {
    const { ledger } = fixture();
    ledger.publish(event);
    const delivery = required(ledger.deliveries()[0]);
    const receipt = ledger.accept(
      delivery,
      { ...intent, ...(guard ? { guard: { kind: 'test.guard', parameters: {} } } : {}) },
      100
    );
    ledger.finishDelivery(delivery);
    let prepared = false;
    const host = Layer.succeed(AutomationHost, {
      authorize: () =>
        Effect.succeed(prepared && !guard ? after : { value: 'yes' as const, reason: 'current' }),
      condition: () =>
        Effect.succeed(prepared && guard ? after : { value: 'yes' as const, reason: 'current' }),
      prepare: () =>
        Effect.sync(() => {
          prepared = true;
          return { state: 'resolved' as const, prepared: {} };
        }),
      submit: () => Effect.succeed({ state: 'queued' }),
      reconcile: () => Effect.succeed({ state: 'queued' }),
      cancel: () => Effect.succeed({ state: 'cancelled' }),
      report: () => Effect.void,
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* Automations;
          yield* runtime.pass;
          expect(ledger.receipt(receipt.id)).toMatchObject({
            state,
            reason: guard ? `guard:${after.reason}` : after.reason,
            attempts: 0,
          });
        }).pipe(Effect.provide(Automations.layer(ledger).pipe(Layer.provide(host))))
      )
    );
  }
);

it('keeps private prepared inputs and binding fingerprints out of tool-visible activity', () => {
  const { ledger } = fixture();
  ledger.publish(event);
  const receipt = ledger.accept(required(ledger.deliveries()[0]), intent, 100);
  ledger.update(
    receipt.id,
    'accepted',
    { prepared: { config: { prompt: 'PRIVATE_INPUT', fingerprint: 'credential-derivative' } } },
    101
  );
  ledger.putWork({
    id: 'private-work',
    ownerUserId: 'user',
    updatedAt: 100,
    sessionId: 'session',
    turnId: 'original',
    nativeSessionId: 'native',
    bindingId: 'binding',
    fingerprint: 'credential-derivative',
    inputRef: 'original',
    confirmedBoundary: 'assistant',
    unresolvedEffects: false,
    release: 'released',
    state: 'blocked_on_capacity',
    attempts: 0,
  });
  const visible = ledger.activityPage('user', undefined, 100).items.map(publicActivity);
  expect(visible.find((item) => item.kind === 'work')).toMatchObject({
    state: 'blocked_on_capacity',
    bindingId: 'binding',
  });
  expect(visible.find((item) => item.kind === 'action')).toMatchObject({
    id: receipt.id,
    state: 'accepted',
  });
  expect(JSON.stringify(visible)).not.toContain('credential-derivative');
  expect(JSON.stringify(visible)).not.toContain('PRIVATE_INPUT');
});

function conditionHost(
  evaluate: (
    wait: import('@lody/shared/automations').AutomationWait
  ) => Effect.Effect<import('@lody/shared/automations').AutomationResult, unknown>
) {
  return Layer.succeed(AutomationHost, {
    evaluate,
    authorize: () => Effect.succeed({ value: 'yes', reason: 'authorized' }),
    condition: () => Effect.succeed({ value: 'yes', reason: 'current' }),
    prepare: (receipt) =>
      Effect.succeed({ state: 'resolved', sessionId: receipt.sessionId, prepared: {} }),
    submit: () => Effect.succeed({ state: 'queued' }),
    reconcile: () => Effect.succeed({ state: 'queued' }),
    cancel: () => Effect.succeed({ state: 'cancelled' }),
    report: () => Effect.void,
  });
}

it('recovers an interrupted check and delivers its result through the existing receipt loop once', async () => {
  const { ledger, open } = fixture();
  const { wait: wait } = ledger.registerWait(
    { program: '() => false', intervalMs: 1000 },
    'session',
    'user',
    0
  );
  ledger.updateWait(wait.id, 'waiting', { state: 'checking' }, 0);
  ledger.close();
  const recovered = open();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* Automations;
        yield* runtime.pass;
        yield* runtime.pass;
        expect(recovered.wait(wait.id)).toMatchObject({
          state: 'matched',
          result: { resumeText: 'Continue' },
        });
        expect(recovered.activities()).toMatchObject([{ state: 'queued', sessionId: 'session' }]);
        expect(recovered.activities()).toHaveLength(1);
        yield* runtime.cancel(wait.id);
        expect(recovered.wait(wait.id)?.state).toBe('cancelled');
        expect(recovered.activities()[0]?.state).toBe('cancelled');
      }).pipe(
        Effect.provide(
          Automations.layer(recovered).pipe(
            Layer.provide(conditionHost(() => Effect.succeed({ resumeText: 'Continue' })))
          )
        )
      )
    )
  );
});

it('joins a cancelled condition’s tool cleanup before returning and never creates a continuation', async () => {
  const { ledger } = fixture();
  const { wait: wait } = ledger.registerWait(
    { program: '() => false', intervalMs: 1000 },
    'session',
    'user',
    0
  );
  const entered = Deferred.makeUnsafe<void>();
  const cleanupStarted = Deferred.makeUnsafe<void>();
  const cleanupRelease = Deferred.makeUnsafe<void>();
  let cleaned = false;
  const evaluate = () =>
    Effect.scoped(
      Effect.acquireRelease(Deferred.succeed(entered, undefined), () =>
        Deferred.succeed(cleanupStarted, undefined).pipe(
          Effect.andThen(Deferred.await(cleanupRelease)),
          Effect.andThen(
            Effect.sync(() => {
              cleaned = true;
            })
          )
        )
      ).pipe(Effect.andThen(Effect.never))
    );
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* Automations;
        yield* Deferred.await(entered);
        const cancellation = yield* runtime.cancel(wait.id).pipe(Effect.forkChild);
        yield* Deferred.await(cleanupStarted);
        expect(ledger.wait(wait.id)?.state).toBe('cancelled');
        expect(cleaned).toBe(false);
        yield* Deferred.succeed(cleanupRelease, undefined);
        yield* Fiber.join(cancellation);
        expect(cleaned).toBe(true);
        expect(ledger.activities()).toEqual([]);
      }).pipe(
        Effect.provide(Automations.layer(ledger).pipe(Layer.provide(conditionHost(evaluate))))
      )
    )
  );
});

it('reports bounded check failures without inventing a ready result', async () => {
  const { ledger } = fixture();
  const { wait: wait } = ledger.registerWait(
    { program: '() => false', intervalMs: 1000 },
    'session',
    'user',
    0
  );
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* Automations;
        for (let attempt = 0; attempt < 5; attempt++) {
          ledger.updateWait(wait.id, 'waiting', { nextCheckAt: 0 }, 0);
          yield* runtime.pass;
        }
        expect(ledger.wait(wait.id)).toMatchObject({ state: 'failed', consecutiveErrors: 5 });
        expect(ledger.wait(wait.id)?.lastError).toContain('Synthetic tool error');
        // A terminal failure is an outcome: exactly one failure continuation is accepted.
        const failedWait = required(ledger.wait(wait.id));
        const receipt = required(
          failedWait.invocationId && ledger.receipt(failedWait.invocationId)
        );
        expect(receipt.event.type).toBe('automation.condition.failed');
        expect(receipt.event.data).toMatchObject({
          failure: { attempts: 5 },
        });
        expect((receipt.event.data as { failure?: { error?: string } }).failure?.error).toContain(
          'Synthetic tool error'
        );
      }).pipe(
        Effect.provide(
          Automations.layer(ledger).pipe(
            Layer.provide(conditionHost(() => Effect.fail(new Error('Synthetic tool error'))))
          )
        )
      )
    )
  );
});

describe('Scoped observations and admission evidence', () => {
  const sha = 'a'.repeat(40);
  const prUrl = 'https://github.com/owner/project/pull/42';
  const meta = {
    id: 'session',
    userId: 'user',
    machineId: 'machine',
    pullRequests: [{ url: prUrl, status: 'open' }],
  } as SessionMeta;
  const run = {
    runId: 1,
    attempt: 1,
    workflowId: 5,
    headSha: sha,
    branch: 'feature',
    status: 'completed',
    conclusion: 'failure',
    updatedAt: 100,
    url: 'https://github.com/owner/project/actions/runs/1',
    repository: 'owner/project',
    headRepository: 'owner/project',
    prNumbers: [42],
  };
  const pr = {
    number: 42,
    url: prUrl,
    status: 'open' as const,
    headRefName: 'feature',
    headSha: sha,
    headRepository: 'owner/project',
    updatedAt: new Date(100).toISOString(),
    ciState: 'f' as const,
    mergeState: null,
  };

  it('retains the observed attempt across restart and rejects changed HEAD, reruns and stale evidence', async () => {
    const { observeWorkflows, readWorkflowRuns, checkWorkflowEvidence } =
      await import('./sources/workflows');
    const { ledger, open } = fixture();
    observePullRequests(ledger, meta, 'owner/project', [pr], 100);
    observeWorkflows(ledger, meta, 'owner/project', sha, [run], false, 100);
    const initial = readWorkflowRuns(ledger, meta, 100);
    expect(initial.value.status).toBe('observed');
    const { wait: wait } = ledger.registerWait(
      { program: '() => false', intervalMs: 1000 },
      'session',
      'user',
      100
    );
    ledger.updateWait(wait.id, 'waiting', { state: 'checking' }, 100);
    ledger.recordRead(wait.id, 'github.workflowRuns', initial.evidence, 100);
    const matched = required(
      ledger.finishWait(wait, { resumeText: 'CI failed', payload: { headSha: 'forged' } }, 100)
    );
    ledger.close();
    const recovered = open();
    const receipt = required(recovered.receipt(required(matched.invocationId)));
    expect(receipt.evidence).toEqual(initial.evidence);
    expect(recovered.wantsRead('github.workflowRuns', 'session')).toBe(true);
    expect(checkWorkflowEvidence(recovered, receipt.evidence ?? [], 100).value).toBe('yes');
    expect(checkWorkflowEvidence(recovered, receipt.evidence ?? [], 120_101).value).toBe('unknown');
    observeWorkflows(
      recovered,
      meta,
      'owner/project',
      sha,
      [{ ...run, attempt: 2, status: 'in_progress', conclusion: null, updatedAt: 200 }],
      false,
      200
    );
    expect(checkWorkflowEvidence(recovered, receipt.evidence ?? [], 200)).toMatchObject({
      value: 'no',
      reason: 'workflow_superseded',
    });
    observeWorkflows(recovered, meta, 'owner/project', sha, [run], false, 201);
    expect(readWorkflowRuns(recovered, meta, 201).value).toMatchObject({
      pullRequests: [{ runs: [{ attempt: 2, status: 'in_progress' }] }],
    });
    observePullRequests(
      recovered,
      meta,
      'owner/project',
      [{ ...pr, headSha: 'b'.repeat(40), updatedAt: new Date(300).toISOString() }],
      300
    );
    expect(checkWorkflowEvidence(recovered, receipt.evidence ?? [], 300).value).toBe('no');
    recovered.cancelWait(wait.id, 301);
    expect(recovered.wantsRead('github.workflowRuns', 'session')).toBe(false);
  });

  it('reads authoritative scoped state, rejects cross-session parameters and invalidates a waiting dependency', async () => {
    const { readAutomationContext } = await import('./context/reads-legacy');
    const { observeWorkflows } = await import('./sources/workflows');
    const { ledger } = fixture();
    const { wait: wait } = ledger.registerWait(
      { program: '() => false', intervalMs: 1000 },
      'session',
      'user',
      100
    );
    ledger.updateWait(wait.id, 'waiting', { state: 'checking' }, 100);
    const options = {
      ledger,
      wait,
      now: 100,
      manager: {
        repo: { getDocMeta: async () => ({ meta }) },
      } as unknown as import('@/lib/loro/doc').LoroDocumentManager,
      authority: {
        canEdit: async () => 'yes',
      } as unknown as import('@/session/session-automation-authority').SessionAutomationAuthority,
    };
    expect(
      await readAutomationContext({
        ...options,
        input: { resource: 'github.workflowRuns', parameters: {} },
      })
    ).toMatchObject({ value: { status: 'unknown' } });
    expect(ledger.wantsRead('github.workflowRuns', 'session')).toBe(true);
    await expect(
      readAutomationContext({
        ...options,
        input: { resource: 'session', parameters: { sessionId: 'someone-else' } },
      })
    ).rejects.toThrow();
    await expect(
      readAutomationContext({ ...options, input: { resource: 'process.env', parameters: {} } })
    ).rejects.toThrow('AUTOMATION_READ_UNAVAILABLE');
    expect(
      await readAutomationContext({ ...options, input: { resource: 'session', parameters: {} } })
    ).toEqual({
      value: {
        id: 'session',
        latestInputId: null,
        lastHandledInputId: null,
        archived: false,
        stopped: false,
      },
      observedAt: 100,
    });
    expect(ledger.hasSessionWork('session', wait.id)).toBe(false);
    ledger.finishWait(wait, false, 100);
    expect(ledger.dueWaits(200)).toEqual([]);
    observeWorkflows(ledger, meta, 'owner/project', sha, [run], false, 200);
    expect(ledger.dueWaits(200).map((item) => item.id)).toEqual([wait.id]);
    ledger.cancelWait(wait.id, 201);
    await expect(
      readAutomationContext({ ...options, input: { resource: 'session', parameters: {} } })
    ).rejects.toThrow('AUTOMATION_WAIT_INACTIVE');
  });

  it('records a persistent deadline once without treating it as capacity', () => {
    const { ledger, open } = fixture();
    ledger.upsert(
      { ...draft, scope: { workspaceId: 'workspace', sessionId: 'session' } },
      'user',
      2,
      1
    );
    ledger.publish(event);
    const receipt = ledger.accept(
      required(ledger.deliveries()[0]),
      { ...intent, notBefore: 500 },
      100
    );
    ledger.recordDeadline(receipt, 499);
    expect(
      ledger.sessionEvents('session', 0, 10).filter((item) => item.type === 'timer.due')
    ).toEqual([]);
    ledger.recordDeadline(receipt, 500);
    ledger.close();
    const recovered = open();
    recovered.recordDeadline(receipt, 600);
    expect(
      recovered.sessionEvents('session', 0, 10).filter((item) => item.type === 'timer.due')
    ).toMatchObject([{ occurredAt: 500, observedAt: 500 }]);
    expect(recovered.receipt(receipt.id)).toMatchObject({
      state: 'accepted',
      intent: { notBefore: 500 },
    });
    expect(recovered.capacity('binding')).toBeUndefined();
  });
});

describe('Auto delivery', () => {
  const prUrl = 'https://github.com/owner/project/pull/42';
  const sessionMeta = (pullRequests: SessionMeta['pullRequests'] = []) =>
    ({ id: 'session', userId: 'user', machineId: 'machine', pullRequests }) as SessionMeta;
  const linked = sessionMeta([{ url: prUrl, status: 'open' }]);
  const pr = (
    headSha: string,
    ciState: 's' | 'f' | 'p' | null,
    mergeState: 'c' | 'b' | 'd' | 'u' | null
  ) => ({
    number: 42,
    url: prUrl,
    status: 'open' as const,
    headRefName: 'feature',
    headSha,
    headRepository: 'owner/project',
    updatedAt: new Date(100).toISOString(),
    ciState,
    mergeState,
  });
  const options = { fixCi: true, resolveConflicts: true, merge: true };

  function enabled(settings = options) {
    const { ledger } = fixture();
    startDeliveryEpoch(ledger, 'session', 1);
    configureSessionPolicies(ledger, 'session', 'user', { autoDeliver: settings }, 1);
    return ledger;
  }
  /** Runs the policy for every pending delivery, as the engine does, and returns new receipts. */
  function deliver(ledger: AutomationLedger, now: number) {
    return ledger.deliveries().flatMap((delivery) => {
      const receipts = internalPolicy(delivery).map((intent) =>
        ledger.accept(delivery, intent, now)
      );
      ledger.finishDelivery(delivery, undefined, now);
      return receipts;
    });
  }
  function settleAll(ledger: AutomationLedger, now: number) {
    for (const receipt of ledger.pending(Number.MAX_SAFE_INTEGER, 100))
      ledger.update(receipt.id, receipt.state, { state: 'settled' }, now);
  }
  const requested = (receipts: ReturnType<typeof deliver>) =>
    receipts.map((receipt) => {
      const input = (receipt.intent.action.parameters as { input: { kind: string; ref: string } })
        .input;
      return `${input.kind}:${input.ref}`;
    });

  it('round-trips the setting and asks for a pull request once when none exists', () => {
    const ledger = enabled({ fixCi: true, resolveConflicts: false, merge: false });
    expect(sessionPolicySettings(ledger, 'session').autoDeliver).toEqual({
      fixCi: true,
      resolveConflicts: false,
      merge: false,
    });
    expect(advanceDelivery({ ledger, meta: sessionMeta(), options, now: 10 }).status).toEqual({
      state: 'pr',
    });
    advanceDelivery({ ledger, meta: sessionMeta(), options, now: 20 });
    const receipts = deliver(ledger, 20);
    expect(requested(receipts)).toEqual(['delivery:create_pr']);
    expect(receipts[0]?.intent.condition).toEqual({
      kind: 'session.group.settled',
      parameters: { rootId: 'session' },
    });
    settleAll(ledger, 30);
    expect(advanceDelivery({ ledger, meta: sessionMeta(), options, now: 40 }).status.state).toBe(
      'pr'
    );
    expect(
      advanceDelivery({
        ledger,
        meta: sessionMeta(),
        options,
        now: 31 + DELIVERY_PR_CREATION_GRACE_MS,
      }).status
    ).toEqual({ state: 'stalled', reason: 'pr_not_created' });
  });

  it('asks for a new pull request instead of adopting one merged by earlier work', () => {
    const ledger = enabled();
    const earlier = sessionMeta([{ url: prUrl, status: 'merged' }]);
    observePullRequests(
      ledger,
      earlier,
      'owner/project',
      [{ ...pr('a'.repeat(40), 's', 'c'), status: 'merged' as const }],
      5
    );
    const decision = advanceDelivery({ ledger, meta: earlier, options, now: 10 });
    expect(decision).toMatchObject({ status: { state: 'pr' } });
    expect(decision.finished).toBeUndefined();
    expect(requested(deliver(ledger, 10))).toEqual(['delivery:create_pr']);
  });

  it('requests a CI fix per failing head, stops on an unchanged head and after the limit', () => {
    const ledger = enabled();
    let now = 100;
    const heads = ['a', 'b', 'c', 'd'].map((c) => c.repeat(40));
    for (const [index, head] of heads.slice(0, 3).entries()) {
      observePullRequests(ledger, linked, 'owner/project', [pr(head, 'f', 'u')], ++now);
      const decision = advanceDelivery({ ledger, meta: linked, options, now: ++now });
      expect(decision.status).toEqual({ state: 'fix', attempt: index + 1, prUrl });
      expect(requested(deliver(ledger, now))).toEqual(['delivery:fix_ci']);
      expect(advanceDelivery({ ledger, meta: linked, options, now: ++now }).status.state).toBe(
        'fix'
      );
      settleAll(ledger, ++now);
    }
    observePullRequests(ledger, linked, 'owner/project', [pr(required(heads[2]), 'f', 'u')], ++now);
    expect(advanceDelivery({ ledger, meta: linked, options, now: ++now }).status).toEqual({
      state: 'stalled',
      reason: 'no_new_commit',
      prUrl,
    });
    observePullRequests(ledger, linked, 'owner/project', [pr(required(heads[3]), 'f', 'u')], ++now);
    expect(advanceDelivery({ ledger, meta: linked, options, now: ++now }).status).toEqual({
      state: 'stalled',
      reason: 'ci_limit',
      prUrl,
    });
    expect(deliver(ledger, now)).toEqual([]);
  });

  it('merges a green head once, drops a request whose head moved and ends after the merge', () => {
    const ledger = enabled();
    const first = 'a'.repeat(40);
    observePullRequests(ledger, linked, 'owner/project', [pr(first, 'p', null)], 100);
    expect(advanceDelivery({ ledger, meta: linked, options, now: 101 }).status.state).toBe('ci');
    observePullRequests(ledger, linked, 'owner/project', [pr(first, 's', 'c')], 102);
    expect(
      advanceDelivery({
        ledger,
        meta: { ...linked, workspaceDirty: true, workspaceUnpushed: true },
        options,
        now: 103,
      }).status.state
    ).toBe('merge');
    const receipts = deliver(ledger, 103);
    expect(requested(receipts)).toEqual(['delivery:merge']);
    const merge = required(receipts[0]);
    expect(deliveryStepCurrent(ledger, 'session', merge.event.id).value).toBe('yes');
    observePullRequests(ledger, linked, 'owner/project', [pr('b'.repeat(40), 'p', null)], 105);
    expect(deliveryStepCurrent(ledger, 'session', merge.event.id).value).toBe('no');
    settleAll(ledger, 106);
    observePullRequests(
      ledger,
      linked,
      'owner/project',
      [{ ...pr('b'.repeat(40), 's', 'c'), status: 'merged' as const }],
      107
    );
    const done = advanceDelivery({ ledger, meta: linked, options, now: 108 });
    expect(done).toMatchObject({ finished: true, status: { state: 'merged' } });
  });

  it.each(['merged', 'removed'] as const)('waits for a queued merge until it is %s', (outcome) => {
    const ledger = enabled();
    const head = 'a'.repeat(40);
    observePullRequests(ledger, linked, 'owner/project', [pr(head, 's', 'c')], 100);
    expect(advanceDelivery({ ledger, meta: linked, options, now: 101 }).status.state).toBe('merge');
    const receipts = deliver(ledger, 101);
    expect(requested(receipts)).toEqual(['delivery:merge']);
    const merge = required(receipts[0]);
    settleAll(ledger, 102);
    observePullRequests(
      ledger,
      linked,
      'owner/project',
      [{ ...pr(head, 's', 'b'), queuedForMerge: true }],
      103
    );
    expect(deliveryStepCurrent(ledger, 'session', merge.event.id).value).toBe('no');
    const waiting = advanceDelivery({ ledger, meta: linked, options, now: 104 });
    expect(waiting.finished).not.toBe(true);
    expect(waiting.status).toEqual({ state: 'merge', prUrl });
    expect(deliver(ledger, 104)).toEqual([]);

    observePullRequests(
      ledger,
      linked,
      'owner/project',
      [{ ...pr(head, 's', 'c'), status: outcome === 'merged' ? 'merged' : 'open' }],
      105
    );
    const done = advanceDelivery({ ledger, meta: linked, options, now: 106 });
    if (outcome === 'merged') {
      expect(done).toMatchObject({ finished: true, status: { state: 'merged' } });
    } else {
      expect(done.status).toEqual({ state: 'stalled', reason: 'merge_failed', prUrl });
    }
    expect(deliver(ledger, 106)).toEqual([]);
  });

  it('waits for checks on a head that reports none before treating it as green', () => {
    const ledger = enabled();
    const head = 'a'.repeat(40);
    observePullRequests(ledger, linked, 'owner/project', [pr(head, null, 'c')], 100);
    expect(advanceDelivery({ ledger, meta: linked, options, now: 101 }).status.state).toBe('ci');
    observePullRequests(
      ledger,
      linked,
      'owner/project',
      [pr(head, null, 'c')],
      99 + DELIVERY_CI_REPORT_GRACE_MS
    );
    expect(
      advanceDelivery({ ledger, meta: linked, options, now: 100 + DELIVERY_CI_REPORT_GRACE_MS })
        .status.state
    ).toBe('ci');
    expect(deliver(ledger, 100 + DELIVERY_CI_REPORT_GRACE_MS)).toEqual([]);
    observePullRequests(
      ledger,
      linked,
      'owner/project',
      [pr(head, null, 'c')],
      101 + DELIVERY_CI_REPORT_GRACE_MS
    );
    expect(
      advanceDelivery({ ledger, meta: linked, options, now: 102 + DELIVERY_CI_REPORT_GRACE_MS })
        .status.state
    ).toBe('merge');

    // A canceled or blocking-manual head pipeline (`ciState: null`, `mergeState: 'b'`)
    // must stall in `merge_blocked` and never auto-merge after the unreported-CI grace window.
    const blockedLedger = enabled();
    observePullRequests(blockedLedger, linked, 'owner/project', [pr(head, null, 'b')], 100);
    expect(
      advanceDelivery({ ledger: blockedLedger, meta: linked, options, now: 101 }).status.state
    ).toBe('ci');
    observePullRequests(
      blockedLedger,
      linked,
      'owner/project',
      [pr(head, null, 'b')],
      101 + DELIVERY_CI_REPORT_GRACE_MS
    );
    expect(
      advanceDelivery({
        ledger: blockedLedger,
        meta: linked,
        options,
        now: 102 + DELIVERY_CI_REPORT_GRACE_MS,
      }).status
    ).toEqual({
      state: 'stalled',
      reason: 'merge_blocked',
      prUrl,
    });
    expect(deliver(blockedLedger, 102 + DELIVERY_CI_REPORT_GRACE_MS)).toEqual([]);
  });

  it('leaves merging to the user unless chosen and stops when GitHub blocks the merge', () => {
    const ledger = enabled({ fixCi: true, resolveConflicts: true, merge: false });
    observePullRequests(ledger, linked, 'owner/project', [pr('a'.repeat(40), 's', 'c')], 100);
    expect(
      advanceDelivery({ ledger, meta: linked, options: { ...options, merge: false }, now: 101 })
        .status.state
    ).toBe('ready');
    observePullRequests(ledger, linked, 'owner/project', [pr('a'.repeat(40), 's', 'b')], 102);
    expect(advanceDelivery({ ledger, meta: linked, options, now: 103 }).status).toEqual({
      state: 'stalled',
      reason: 'merge_blocked',
      prUrl,
    });
    expect(deliver(ledger, 103)).toEqual([]);
  });

  it('surfaces non-busy blocked receipts as stalled with grace for transient unknowns and resumes once unblocked', () => {
    const ledger = enabled();
    const head = 'a'.repeat(40);
    observePullRequests(ledger, linked, 'owner/project', [pr(head, 's', 'c')], 100);
    expect(advanceDelivery({ ledger, meta: linked, options, now: 101 }).status).toEqual({
      state: 'merge',
      prUrl,
    });
    const receipt = required(deliver(ledger, 101)[0]);

    for (const busyReason of ['session_work_active', 'target_input_pending']) {
      ledger.update(receipt.id, receipt.state, { state: 'blocked', reason: busyReason }, 102);
      expect(advanceDelivery({ ledger, meta: linked, options, now: 103 }).status).toEqual({
        state: 'merge',
        prUrl,
      });
    }

    ledger.update(
      receipt.id,
      'blocked',
      { state: 'blocked', reason: 'execution_release_unconfirmed' },
      1_000
    );
    expect(advanceDelivery({ ledger, meta: linked, options, now: 1_000 }).status).toEqual({
      state: 'merge',
      prUrl,
    });
    expect(advanceDelivery({ ledger, meta: linked, options, now: 59_999 }).status).toEqual({
      state: 'merge',
      prUrl,
    });
    expect(advanceDelivery({ ledger, meta: linked, options, now: 61_000 }).status).toEqual({
      state: 'stalled',
      reason: 'request_blocked',
      blockReason: 'execution_release_unconfirmed',
      prUrl,
    });

    ledger.update(receipt.id, 'blocked', { state: 'blocked', reason: 'target_stopped' }, 61_001);
    expect(advanceDelivery({ ledger, meta: linked, options, now: 61_001 }).status).toEqual({
      state: 'stalled',
      reason: 'stopped',
      prUrl,
    });

    ledger.update(receipt.id, 'blocked', { state: 'blocked', reason: 'permission_denied' }, 61_002);
    expect(advanceDelivery({ ledger, meta: linked, options, now: 61_002 }).status).toEqual({
      state: 'stalled',
      reason: 'request_blocked',
      blockReason: 'permission_denied',
      prUrl,
    });

    ledger.update(receipt.id, 'blocked', { state: 'queued', reason: undefined }, 61_003);
    expect(advanceDelivery({ ledger, meta: linked, options, now: 61_004 }).status).toEqual({
      state: 'merge',
      prUrl,
    });

    ledger.update(
      receipt.id,
      'queued',
      { state: 'blocked', reason: 'execution_release_unconfirmed' },
      61_005
    );
    expect(advanceDelivery({ ledger, meta: linked, options, now: 61_005 }).status).toEqual({
      state: 'merge',
      prUrl,
    });
  });

  it('wakes only session-busy blocked receipts on idle without disturbing quota, waiting, or denied receipts', () => {
    const ledger = enabled();
    const head = 'a'.repeat(40);
    observePullRequests(ledger, linked, 'owner/project', [pr(head, 's', 'c')], 100);
    advanceDelivery({ ledger, meta: linked, options, now: 101 });
    const busyReceipt = required(deliver(ledger, 101)[0]);
    ledger.update(
      busyReceipt.id,
      busyReceipt.state,
      { state: 'blocked', reason: 'native_work_active', retryAt: 20_000 },
      102
    );

    configureSessionPolicies(ledger, 'session', 'user', { recoverCapacity: true }, 102);
    const makeWork = (id: string) => ({
      id,
      ownerUserId: 'user',
      updatedAt: 102,
      sessionId: 'session',
      turnId: 'input',
      nativeSessionId: 'native',
      bindingId: 'binding',
      fingerprint: 'fp',
      inputRef: 'input',
      confirmedBoundary: 'assistant',
      unresolvedEffects: false,
      release: 'released' as const,
      state: 'blocked_on_capacity' as const,
      attempts: 0,
    });
    ledger.recordWork(makeWork('quota-sentinel'), {
      id: 'quota-sentinel',
      source: 'session/session',
      type: 'provider.quota.exhausted',
      version: 1,
      subject: 'quota-sentinel',
      observedAt: 102,
      scope: { workspaceId: 'workspace', sessionId: 'session' },
      data: { workId: 'quota-sentinel', bindingId: 'binding' },
      provenance: 'callback',
      completeness: 'observed',
      depth: 0,
    });
    ledger.recordWork(makeWork('quota-reset'), {
      id: 'quota-reset',
      source: 'session/session',
      type: 'provider.quota.exhausted',
      version: 1,
      subject: 'quota-reset',
      observedAt: 102,
      scope: { workspaceId: 'workspace', sessionId: 'session' },
      data: { workId: 'quota-reset', bindingId: 'binding', retryAt: 90_000 },
      provenance: 'callback',
      completeness: 'observed',
      depth: 0,
    });
    ledger.recordWork(makeWork('overload-wait'), {
      id: 'overload-wait',
      source: 'session/session',
      type: 'provider.model.overloaded',
      version: 1,
      subject: 'overload-wait',
      observedAt: 102,
      scope: { workspaceId: 'workspace', sessionId: 'session' },
      data: { workId: 'overload-wait', bindingId: 'binding', retryAt: 95_000 },
      provenance: 'callback',
      completeness: 'observed',
      depth: 0,
    });
    const delivered = deliver(ledger, 103);
    const sentinelReceipt = required(delivered.find((r) => r.event.id === 'quota-sentinel'));
    const resetReceipt = required(delivered.find((r) => r.event.id === 'quota-reset'));
    const waitingReceipt = required(delivered.find((r) => r.event.id === 'overload-wait'));
    ledger.update(
      sentinelReceipt.id,
      sentinelReceipt.state,
      { state: 'blocked', reason: 'capacity_unobserved', retryAt: Number.MAX_SAFE_INTEGER },
      104
    );
    ledger.update(
      resetReceipt.id,
      resetReceipt.state,
      { state: 'blocked', reason: 'capacity_exhausted', retryAt: 90_000 },
      104
    );
    ledger.update(
      waitingReceipt.id,
      waitingReceipt.state,
      { state: 'waiting', reason: 'not_before', retryAt: 95_000 },
      104
    );

    expect(ledger.wakeSessionBlocked('other-session', 500)).toBe(0);
    expect(ledger.wakeSessionBlocked('session', 500)).toBe(1);
    expect(ledger.receipt(busyReceipt.id)).toMatchObject({ retryAt: 500, capacityWakeRevision: 1 });
    expect(ledger.receipt(sentinelReceipt.id)).toMatchObject({
      retryAt: Number.MAX_SAFE_INTEGER,
      updatedAt: 104,
    });
    expect(ledger.receipt(resetReceipt.id)).toMatchObject({
      retryAt: 90_000,
      updatedAt: 104,
    });
    expect(ledger.receipt(waitingReceipt.id)).toMatchObject({
      state: 'waiting',
      retryAt: 95_000,
      updatedAt: 104,
    });
    expect(ledger.receipt(sentinelReceipt.id)?.capacityWakeRevision).toBeUndefined();
    expect(ledger.receipt(resetReceipt.id)?.capacityWakeRevision).toBeUndefined();
    expect(ledger.receipt(waitingReceipt.id)?.capacityWakeRevision).toBeUndefined();
  });

  const prUrls = [prUrl, 'https://github.com/owner/project/pull/43'];
  const pick = <A>(table: readonly A[], index: number) => required(table[index % table.length]);
  const prStatuses = ['open', 'open', 'open', 'open', 'open', 'draft', 'merged', 'closed'] as const;
  const ciStates = ['s', 's', 'f', 'f', 'p', 'e', 'x', null] as const;
  const mergeStates = ['c', 'c', 'd', 'd', 'u', 'b', 'h', null] as const;
  const afterTurn = {
    ci: ['f', 'f', 'f', 'f', 's', 's', 'p', null] as const,
    merge: ['c', 'c', 'c', 'c', 'd', 'd', 'd', null] as const,
  };
  const outcomes = [
    'settled',
    'settled',
    'settled',
    'settled',
    'failed',
    'cancelled',
    'superseded',
    'stop',
    'restore',
  ] as const;
  const selector = Schema.Literals([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  const settingsSchema = Schema.Struct({
    fixCi: Schema.Boolean,
    resolveConflicts: Schema.Boolean,
    merge: Schema.Boolean,
  });
  const kinds = [
    'turn',
    'turn',
    'turn',
    'observe',
    'observe',
    'agent',
    'link',
    'workspace',
    'wait',
  ] as const;
  const step = Schema.Struct({
    kind: selector,
    a: selector,
    b: selector,
    c: selector,
    d: selector,
    toggle: Schema.Boolean,
    settings: settingsSchema,
  });
  const terminal = ['settled', 'failed', 'cancelled', 'superseded'];

  effectIt.prop(
    'keeps its limits and request preconditions under any observation and outcome order',
    [Arbitrary.schema(settingsSchema), Arbitrary.array(Arbitrary.schema(step), { maxLength: 80 })],
    ([initial, steps]) => {
      const ledger = new AutomationLedger({ kind: 'memory' }, 'workspace', 'machine');
      try {
        const heads = ['a', 'b', 'c', 'd'].map((c) => c.repeat(40));
        let head = required(heads[0]);
        let pushes = 0;
        const observe = (
          url: string,
          sha: string,
          status: (typeof prStatuses)[number],
          ciState: (typeof ciStates)[number],
          mergeState: (typeof mergeStates)[number]
        ) =>
          observePullRequests(
            ledger,
            meta(),
            'owner/project',
            [
              {
                ...pr(sha, ciState, mergeState),
                number: 42 + prUrls.indexOf(url),
                url,
                status,
                updatedAt: new Date(providerClock).toISOString(),
              },
            ],
            now
          );
        const links = new Map<string, string>();
        const workspace = { workspaceDirty: false, workspaceUnpushed: false };
        const meta = () =>
          ({
            ...sessionMeta(
              [...links].map(([url, status]) => ({ url, status })) as SessionMeta['pullRequests']
            ),
            ...workspace,
          }) as SessionMeta;
        let now = 1_000;
        let providerClock = 1_000;
        let settings: typeof options | undefined = initial;
        links.set(prUrl, 'open');
        startDeliveryEpoch(ledger, 'session', now);
        configureSessionPolicies(ledger, 'session', 'user', { autoDeliver: initial }, now);
        let epoch: {
          fix: number;
          conflict: number;
          create: number;
          ready: Set<string>;
          merges: Set<string>;
        } = {
          fix: 0,
          conflict: 0,
          create: 0,
          ready: new Set(),
          merges: new Set(),
        };
        let boundIn: number | undefined;
        let ended: string | undefined;
        const receipts = () =>
          ledger.activities(500).filter((receipt) => receipt.event.source === 'lody/auto-delivery');
        const outstanding = () => receipts().filter((receipt) => !terminal.includes(receipt.state));
        const pass = () => {
          for (const receipt of outstanding())
            if (
              settings &&
              deliveryStepCurrent(ledger, 'session', receipt.event.id).value === 'no'
            ) {
              ledger.update(receipt.id, receipt.state, { state: 'superseded' }, now);
              if (receipt.event.data.step === 'merge') {
                epoch.merges.delete(String(receipt.event.data.headSha));
              }
            }
          if (!settings) return;
          const current = meta();
          const before = readDeliveryProgress(ledger, 'session');
          const decision = advanceDelivery({ ledger, meta: current, options: settings, now });
          const progress = required(readDeliveryProgress(ledger, 'session'));
          if (!before?.prUrl && progress.prUrl) {
            expect(links.get(progress.prUrl)).toMatch(/^(open|draft)$/);
            expect(
              readPullRequestSnapshot(ledger, 'session', progress.prUrl)?.status ?? 'open'
            ).toMatch(/^(open|draft)$/);
            boundIn = progress.epoch;
          }
          const created = deliver(ledger, now);
          expect(created.length).toBeLessThanOrEqual(1);
          for (const receipt of created) {
            expect(ended).toBeUndefined();
            const data = receipt.event.data;
            const pr = progress.prUrl
              ? readPullRequestSnapshot(ledger, 'session', progress.prUrl)
              : undefined;
            if (data.step === 'create_pr') {
              expect(++epoch.create).toBe(1);
              continue;
            }
            if (data.step === 'mark_ready') {
              expect(pr).toMatchObject({ status: 'draft' });
              const readyUrl = String(data.prUrl);
              expect(epoch.ready.has(readyUrl)).toBe(false);
              epoch.ready.add(readyUrl);
              continue;
            }
            expect(pr).toMatchObject({ status: 'open', headSha: data.headSha });
            if (data.step === 'fix_ci') {
              expect(settings.fixCi && pr?.checks === 'failed').toBe(true);
              expect(++epoch.fix).toBeLessThanOrEqual(3);
            } else if (data.step === 'resolve_conflicts') {
              expect(settings.resolveConflicts && pr?.mergeability === 'conflicts').toBe(true);
              expect(++epoch.conflict).toBeLessThanOrEqual(3);
            } else {
              expect(settings.merge && pr?.mergeability === 'clean').toBe(true);
              const graced =
                pr?.checks === 'none' &&
                progress.unreportedCi?.head === pr.headSha &&
                pr.observedAt - progress.unreportedCi.since >= DELIVERY_CI_REPORT_GRACE_MS;
              expect(pr?.checks === 'passed' || graced).toBe(true);
              expect(epoch.merges.has(String(data.headSha))).toBe(false);
              epoch.merges.add(String(data.headSha));
            }
          }
          expect(
            outstanding().filter(
              (receipt) => deliveryStepCurrent(ledger, 'session', receipt.event.id).value !== 'no'
            ).length
          ).toBeLessThanOrEqual(1);
          const last = progress.lastStep;
          const lastReceipt = last && ledger.eventReceipts('lody/auto-delivery', last.eventId)[0];
          if (lastReceipt?.state === 'failed' || lastReceipt?.state === 'cancelled') {
            ended ??= lastReceipt.state === 'failed' ? 'request_failed' : 'stopped';
            expect(decision.status).toMatchObject({ state: 'stalled', reason: ended });
          }
          if (decision.finished) {
            expect(boundIn).toBe(progress.epoch);
            expect(
              readPullRequestSnapshot(ledger, 'session', required(progress.prUrl))?.status
            ).toBe('merged');
            configureSessionPolicies(ledger, 'session', 'user', { autoDeliver: false }, now);
            settings = undefined;
            return;
          }
          advanceDelivery({ ledger, meta: current, options: settings, now });
          expect(deliver(ledger, now)).toEqual([]);
        };
        for (const item of steps) {
          now += 1_000;
          const { a, b, c, d } = item;
          switch (item.toggle && a === 0 ? 'toggle' : pick(kinds, item.kind)) {
            case 'observe': {
              providerClock += d === 0 ? -500 : 1_000;
              head = pick(heads, b);
              observe(
                pick(prUrls, a === 8 ? 1 : 0),
                head,
                pick(prStatuses, c),
                pick(ciStates, d),
                pick(mergeStates, a + b)
              );
              break;
            }
            case 'link': {
              const url = pick(prUrls, a === 8 ? 1 : 0);
              links.delete(url);
              links.set(url, pick(prStatuses, b));
              break;
            }
            case 'workspace':
              workspace.workspaceDirty = a === 0;
              workspace.workspaceUnpushed = b === 0;
              break;
            case 'agent': {
              const receipt = outstanding().at(-1);
              if (!receipt) break;
              const outcome = pick(outcomes, a);
              const patch =
                outcome === 'stop'
                  ? { state: 'blocked' as const, reason: 'target_stopped' }
                  : outcome === 'restore'
                    ? { state: 'queued' as const, reason: undefined }
                    : { state: outcome };
              ledger.update(receipt.id, receipt.state, patch, now);
              if (outcome === 'superseded' && receipt.event.data.step === 'merge') {
                epoch.merges.delete(String(receipt.event.data.headSha));
              }
              break;
            }
            case 'turn': {
              const receipt = outstanding().at(-1);
              if (receipt) ledger.update(receipt.id, receipt.state, { state: 'settled' }, now);
              now += 1_000;
              providerClock += 1_000;
              if (a !== 0) head = `push-${++pushes}`.padEnd(40, '0');
              observe(prUrl, head, 'open', pick(afterTurn.ci, b), pick(afterTurn.merge, c));
              break;
            }
            case 'wait':
              now += pick([0, 1, 4, 6, 11], a) * 60_000;
              break;
            case 'toggle': {
              const on = b !== 0;
              const chosen = item.settings;
              if (on && !settings) {
                startDeliveryEpoch(ledger, 'session', now);
                epoch = { fix: 0, conflict: 0, create: 0, ready: new Set(), merges: new Set() };
                boundIn = undefined;
                ended = undefined;
              }
              configureSessionPolicies(
                ledger,
                'session',
                'user',
                { autoDeliver: on ? chosen : false },
                now
              );
              settings = on ? chosen : undefined;
              break;
            }
          }
          pass();
        }
      } finally {
        ledger.close();
      }
    },
    { arbitrary: { runs: 200, size: 80 } }
  );

  it('sends the Info Bar request text after its origin line, plus the merged head', () => {
    const values = { repoFullName: 'owner/project', prNumber: 42, prUrl, headSha: 'a'.repeat(40) };
    const button = (key: 'sessions.prompts.fixCiErrors' | 'sessions.prompts.resolveConflicts') =>
      en[key]
        .replace('{{repoFullName}}', values.repoFullName)
        .replace('{{prLabel}}', '#42')
        .replace('{{prUrl}}', prUrl);
    const origin =
      '(Sent by **Auto delivery** in Lody, which the user turned on for this pull request.)';
    expect(deliveryRequest('fix_ci', values)).toBe(
      `${origin}\n\n${button('sessions.prompts.fixCiErrors')}`
    );
    expect(deliveryRequest('resolve_conflicts', values)).toBe(
      `${origin}\n\n${button('sessions.prompts.resolveConflicts')}`
    );
    expect(deliveryRequest('merge', values)).toContain(`head commit ${values.headSha}`);
    expect(deliveryRequest('merge', { ...values, headSha: undefined })).toBeUndefined();
    expect(deliveryRequest('create_pr', {})).toContain(en['sessions.prompts.prBranchUpkeep']);
    expect(deliveryRequest('create_pr', { provider: 'gitlab' })).toContain(
      'Create a merge request (not a draft)'
    );
    expect(deliveryRequest('create_pr', { provider: 'gitlab' })).not.toContain('`gh`');
    expect(deliveryRequest('mark_ready', {})).toBeUndefined();
    expect(deliveryRequest('mark_ready', values)).toBe(
      `${origin}\n\nMark owner/project pull request #42: ${prUrl} as ready for review. \`gh\` uses the GitHub login saved on this machine, which sandboxed commands usually cannot read.`
    );
    expect(
      deliveryRequest('mark_ready', {
        provider: 'gitlab',
        repoFullName: 'team/service',
        prNumber: 7,
        prUrl: 'https://gitlab.com/team/service/-/merge_requests/7',
      })
    ).toBe(
      `(Sent by **Auto delivery** in Lody, which the user turned on for this merge request.)\n\nMark team/service merge request !7: https://gitlab.com/team/service/-/merge_requests/7 as ready for review.`
    );
  });

  it('marks a draft PR ready once, tolerates draft head pushes, drops if opened, and stalls if still draft', () => {
    const ledger = enabled(options);
    const draftMeta = sessionMeta([{ url: prUrl, status: 'draft' }]);
    const head1 = 'a'.repeat(40);
    const head2 = 'b'.repeat(40);
    observePullRequests(
      ledger,
      draftMeta,
      'owner/project',
      [{ ...pr(head1, 's', 'c'), status: 'draft' }],
      100
    );

    const first = advanceDelivery({ ledger, meta: draftMeta, options, now: 101 });
    expect(first.step?.step).toBe('mark_ready');
    expect(first.status).toMatchObject({ state: 'pr', prUrl });

    const receipt = required(deliver(ledger, 102)[0]);
    // A new commit while still draft keeps `mark_ready` current (head-independent guard).
    observePullRequests(
      ledger,
      draftMeta,
      'owner/project',
      [{ ...pr(head2, 's', 'c'), status: 'draft' }],
      103
    );
    expect(deliveryStepCurrent(ledger, 'session', receipt.event.id)).toEqual({
      value: 'yes',
      reason: 'delivery_current',
    });

    ledger.update(receipt.id, 'accepted', { state: 'settled' }, 105);

    // Before a fresher poll lands, Auto delivery waits quietly in `pr`.
    const waiting = advanceDelivery({ ledger, meta: draftMeta, options, now: 106 });
    expect(waiting.step).toBeUndefined();
    expect(waiting.status).toMatchObject({ state: 'pr', prUrl });

    // If a fresh poll still observes draft, stall with `pr_draft` instead of retrying.
    observePullRequests(
      ledger,
      draftMeta,
      'owner/project',
      [{ ...pr(head2, 's', 'c'), status: 'draft' }],
      110
    );
    const stillDraft = advanceDelivery({ ledger, meta: draftMeta, options, now: 111 });
    expect(stillDraft.step).toBeUndefined();
    expect(stillDraft.status).toMatchObject({ state: 'stalled', reason: 'pr_draft', prUrl });

    // Once observed open, any pending `mark_ready` guard drops and delivery resumes into merge.
    observePullRequests(
      ledger,
      linked,
      'owner/project',
      [{ ...pr(head2, 's', 'c'), status: 'open' }],
      120
    );
    expect(deliveryStepCurrent(ledger, 'session', receipt.event.id)).toEqual({
      value: 'no',
      reason: 'delivery_pr_changed',
    });
    const opened = advanceDelivery({ ledger, meta: linked, options, now: 121 });
    expect(opened.step?.step).toBe('merge');
    expect(opened.status).toMatchObject({ state: 'merge', prUrl });
  });

  it('reconciles deselected PRs and withdraws disallowed pending steps when options are retuned', () => {
    const firstUrl = 'https://github.com/owner/project/pull/42';
    const secondUrl = 'https://github.com/owner/project/pull/43';
    const multiMeta = sessionMeta([
      { url: firstUrl, status: 'open' },
      { url: secondUrl, status: 'open' },
    ]);
    const head1 = 'a'.repeat(40);
    const head2 = 'b'.repeat(40);
    const ledger = enabled(options);

    // 1. Track both #42 and #43 while waiting on CI, then deselect #42.
    observePullRequests(
      ledger,
      multiMeta,
      'owner/project',
      [
        { ...pr(head1, 'p', 'c'), number: 42, url: firstUrl },
        { ...pr(head2, 'p', 'c'), number: 43, url: secondUrl },
      ],
      100
    );
    const initial = advanceDelivery({ ledger, meta: multiMeta, options, now: 101 });
    expect(initial.status).toMatchObject({ state: 'ci', prUrl: firstUrl, prIndex: 1, prTotal: 2 });

    const onlySecond = { ...options, prUrls: [secondUrl] };
    configureSessionPolicies(ledger, 'session', 'user', { autoDeliver: onlySecond }, 105);
    expect(
      reconcileDeliveryProgressOnConfigure(ledger, multiMeta, onlySecond, 105)
    ).toBeUndefined();

    // #42 passes CI, #43 still pending -> must NOT merge #42; stays waiting on #43.
    observePullRequests(
      ledger,
      multiMeta,
      'owner/project',
      [{ ...pr(head1, 's', 'c'), number: 42, url: firstUrl }],
      110
    );
    const afterDeselect = advanceDelivery({
      ledger,
      meta: multiMeta,
      options: onlySecond,
      now: 111,
    });
    expect(afterDeselect.step).toBeUndefined();
    expect(afterDeselect.status).toMatchObject({ state: 'ci', prUrl: secondUrl });

    // 2. #43 passes CI -> merge step queued, then user disables `merge` before dispatch.
    observePullRequests(
      ledger,
      multiMeta,
      'owner/project',
      [{ ...pr(head2, 's', 'c'), number: 43, url: secondUrl }],
      115
    );
    const mergeStep = advanceDelivery({ ledger, meta: multiMeta, options: onlySecond, now: 116 });
    expect(mergeStep.step?.step).toBe('merge');
    const mergeReceipt = required(deliver(ledger, 117)[0]);
    expect(deliveryStepCurrent(ledger, 'session', mergeReceipt.event.id)).toEqual({
      value: 'yes',
      reason: 'delivery_current',
    });

    const mergeOff = { ...onlySecond, merge: false };
    configureSessionPolicies(ledger, 'session', 'user', { autoDeliver: mergeOff }, 120);
    // Even before reconcile runs, the admission guard rejects the disabled step.
    expect(deliveryStepCurrent(ledger, 'session', mergeReceipt.event.id)).toEqual({
      value: 'no',
      reason: 'delivery_option_disabled',
    });

    const cancelledEventId = reconcileDeliveryProgressOnConfigure(ledger, multiMeta, mergeOff, 120);
    expect(cancelledEventId).toBe(mergeReceipt.event.id);
    ledger.update(mergeReceipt.id, 'accepted', { state: 'cancelled' }, 121);

    // Next pass transitions cleanly to `ready` (does NOT stall as `stopped` or merge).
    const readyDecision = advanceDelivery({ ledger, meta: multiMeta, options: mergeOff, now: 122 });
    expect(readyDecision.step).toBeUndefined();
    expect(readyDecision.status).toMatchObject({ state: 'ready', prUrl: secondUrl });

    // Re-enabling `merge: true` for the same head issues a fresh merge step (undelivered head was withdrawn).
    configureSessionPolicies(ledger, 'session', 'user', { autoDeliver: onlySecond }, 125);
    reconcileDeliveryProgressOnConfigure(ledger, multiMeta, onlySecond, 125);
    const reenabled = advanceDelivery({ ledger, meta: multiMeta, options: onlySecond, now: 126 });
    expect(reenabled.step?.step).toBe('merge');
    expect(deliver(ledger, 127)).toHaveLength(1);
  });

  it('keeps failed or cancelled delivery stopped when options are retuned', () => {
    const head = 'a'.repeat(40);
    // 1. Failed fix_ci stays stopped even after CI passes and user turns off fixCi.
    {
      const opts = { fixCi: true, resolveConflicts: true, merge: true };
      const ledger = enabled(opts);
      try {
        observePullRequests(ledger, linked, 'owner/project', [pr(head, 'f', 'c')], 100);
        expect(advanceDelivery({ ledger, meta: linked, options: opts, now: 101 }).step?.step).toBe(
          'fix_ci'
        );
        const fixReceipt = required(deliver(ledger, 102)[0]);
        ledger.update(fixReceipt.id, 'accepted', { state: 'failed', reason: 'turn_failed' }, 103);

        observePullRequests(ledger, linked, 'owner/project', [pr(head, 's', 'c')], 110);
        const fixOff = { ...opts, fixCi: false };
        configureSessionPolicies(ledger, 'session', 'user', { autoDeliver: fixOff }, 111);
        expect(reconcileDeliveryProgressOnConfigure(ledger, linked, fixOff, 111)).toBeUndefined();

        const next = advanceDelivery({ ledger, meta: linked, options: fixOff, now: 112 });
        expect(next.step).toBeUndefined();
        expect(next.status).toMatchObject({ state: 'stalled', reason: 'request_failed' });
      } finally {
        ledger.close();
      }
    }

    // 2. Failed merge stays stopped and does not re-issue merge for the same head when mergeMethod changes.
    {
      const opts = {
        fixCi: true,
        resolveConflicts: true,
        merge: true,
        mergeMethod: 'squash' as const,
      };
      const ledger = enabled(opts);
      try {
        observePullRequests(ledger, linked, 'owner/project', [pr(head, 's', 'c')], 100);
        expect(advanceDelivery({ ledger, meta: linked, options: opts, now: 101 }).step?.step).toBe(
          'merge'
        );
        const mergeReceipt = required(deliver(ledger, 102)[0]);
        ledger.update(
          mergeReceipt.id,
          'accepted',
          { state: 'failed', reason: 'merge_command_failed' },
          103
        );

        const rebaseOpts = { ...opts, mergeMethod: 'rebase' as const };
        configureSessionPolicies(ledger, 'session', 'user', { autoDeliver: rebaseOpts }, 110);
        expect(
          reconcileDeliveryProgressOnConfigure(ledger, linked, rebaseOpts, 110)
        ).toBeUndefined();

        const next = advanceDelivery({ ledger, meta: linked, options: rebaseOpts, now: 111 });
        expect(next.step).toBeUndefined();
        expect(next.status).toMatchObject({ state: 'stalled', reason: 'request_failed' });
      } finally {
        ledger.close();
      }
    }
  });

  it('does not stall on dirty or unpushed local workspaces and wakes legacy workspace-blocked receipts', () => {
    const opts = { fixCi: true, resolveConflicts: true, merge: true };
    const ledger = enabled(opts);
    try {
      const head = 'd'.repeat(40);
      observePullRequests(
        ledger,
        linked,
        'owner/project',
        [{ ...pr(head, 'p', 'u'), status: 'draft' }],
        100
      );
      const dirtyMeta = { ...linked, workspaceDirty: true, workspaceUnpushed: true };
      const first = advanceDelivery({ ledger, meta: dirtyMeta, options: opts, now: 101 });
      expect(first.step?.step).toBe('mark_ready');
      const receipt = required(deliver(ledger, 102)[0]);

      // Admission guard remains current regardless of local workspace dirty/unpushed flags.
      expect(deliveryStepCurrent(ledger, 'session', receipt.event.id)).toEqual({
        value: 'yes',
        reason: 'delivery_current',
      });

      // Legacy receipt persisted as blocked on guard:delivery_workspace_unpushed before upgrade
      // wakes immediately instead of stalling as workspace_unpushed or request_blocked.
      ledger.update(
        receipt.id,
        'accepted',
        { state: 'blocked', reason: 'guard:delivery_workspace_unpushed', retryAt: 20_000 },
        103
      );

      const resumed = advanceDelivery({ ledger, meta: dirtyMeta, options: opts, now: 104 });
      expect(resumed.step).toBeUndefined();
      expect(resumed.status).toMatchObject({ state: 'pr', prUrl });
      expect(ledger.receipt(receipt.id)?.retryAt).toBe(104);
    } finally {
      ledger.close();
    }
  });

  it('keeps a legacy workspace-blocked merge waiting for a fresh observation across guard retries', () => {
    const opts = { fixCi: true, resolveConflicts: true, merge: true };
    const ledger = enabled(opts);
    try {
      const head = 'e'.repeat(40);
      observePullRequests(ledger, linked, 'owner/project', [pr(head, 's', 'c')], 100);
      const first = advanceDelivery({ ledger, meta: linked, options: opts, now: 101 });
      expect(first.step?.step).toBe('merge');
      const receipt = required(deliver(ledger, 102)[0]);
      ledger.update(
        receipt.id,
        'accepted',
        { state: 'blocked', reason: 'guard:delivery_workspace_unpushed', retryAt: 20_000 },
        105
      );

      // The guard persists the legacy block timestamp before the engine can replace the receipt reason.
      expect(deliveryStepCurrent(ledger, 'session', receipt.event.id)).toEqual({
        value: 'unknown',
        reason: 'delivery_ci_pending',
      });
      expect(readDeliveryProgress(ledger, 'session')?.lastStep).toMatchObject({
        workspacePendingAt: 105,
      });

      ledger.update(
        receipt.id,
        'blocked',
        { state: 'blocked', reason: 'guard:delivery_ci_pending', retryAt: 20_000 },
        106
      );
      expect(deliveryStepCurrent(ledger, 'session', receipt.event.id)).toEqual({
        value: 'unknown',
        reason: 'delivery_ci_pending',
      });

      // A later legacy receipt timestamp wins over the older persisted progress timestamp.
      ledger.update(
        receipt.id,
        'blocked',
        { state: 'blocked', reason: 'guard:delivery_workspace_unpushed', retryAt: 20_000 },
        110
      );
      expect(deliveryStepCurrent(ledger, 'session', receipt.event.id)).toEqual({
        value: 'unknown',
        reason: 'delivery_ci_pending',
      });
      expect(readDeliveryProgress(ledger, 'session')?.lastStep).toMatchObject({
        workspacePendingAt: 110,
      });

      ledger.update(
        receipt.id,
        'blocked',
        { state: 'blocked', reason: 'guard:delivery_ci_pending', retryAt: 20_000 },
        111
      );
      observePullRequests(ledger, linked, 'owner/project', [pr(head, 's', 'c')], 106);
      const stale = advanceDelivery({ ledger, meta: linked, options: opts, now: 112 });
      expect(stale.status).toEqual({ state: 'ci', prUrl });
      expect(ledger.receipt(receipt.id)?.retryAt).toBe(20_000);

      observePullRequests(ledger, linked, 'owner/project', [pr(head, 's', 'c')], 110);
      expect(deliveryStepCurrent(ledger, 'session', receipt.event.id)).toEqual({
        value: 'unknown',
        reason: 'delivery_ci_pending',
      });
      observePullRequests(ledger, linked, 'owner/project', [pr(head, 's', 'c')], 111);
      expect(deliveryStepCurrent(ledger, 'session', receipt.event.id)).toEqual({
        value: 'yes',
        reason: 'delivery_current',
      });
      advanceDelivery({ ledger, meta: linked, options: opts, now: 114 });
      expect(ledger.receipt(receipt.id)?.retryAt).toBe(114);
    } finally {
      ledger.close();
    }
  });

  it('persists legacy merge freshness before a due receipt reason is replaced', () => {
    const opts = { fixCi: true, resolveConflicts: true, merge: true };
    const ledger = enabled(opts);
    try {
      const head = 'f'.repeat(40);
      observePullRequests(ledger, linked, 'owner/project', [pr(head, 's', 'c')], 100);
      const first = advanceDelivery({ ledger, meta: linked, options: opts, now: 101 });
      expect(first.step?.step).toBe('merge');
      const receipt = required(deliver(ledger, 102)[0]);
      ledger.update(
        receipt.id,
        'accepted',
        { state: 'blocked', reason: 'guard:delivery_workspace_unpushed', retryAt: 100 },
        105
      );

      advanceDelivery({ ledger, meta: linked, options: opts, now: 106 });
      expect(readDeliveryProgress(ledger, 'session')?.lastStep).toMatchObject({
        workspacePendingAt: 105,
      });

      // Authorization replaces the due receipt's reason before the guard can run.
      ledger.update(
        receipt.id,
        'blocked',
        { state: 'blocked', reason: 'target_stopped', retryAt: 0 },
        107
      );
      ledger.update(
        receipt.id,
        'blocked',
        { state: 'blocked', reason: 'guard:delivery_ci_pending', retryAt: 0 },
        108
      );
      expect(deliveryStepCurrent(ledger, 'session', receipt.event.id)).toEqual({
        value: 'unknown',
        reason: 'delivery_ci_pending',
      });

      observePullRequests(ledger, linked, 'owner/project', [pr(head, 's', 'c')], 110);
      expect(deliveryStepCurrent(ledger, 'session', receipt.event.id)).toEqual({
        value: 'yes',
        reason: 'delivery_current',
      });
    } finally {
      ledger.close();
    }
  });

  it('persists legacy merge freshness when session metadata is unavailable', async () => {
    const opts = { fixCi: true, resolveConflicts: true, merge: true };
    const ledger = enabled(opts);
    try {
      const head = 'a'.repeat(40);
      observePullRequests(ledger, linked, 'owner/project', [pr(head, 's', 'c')], 100);
      const first = advanceDelivery({ ledger, meta: linked, options: opts, now: 101 });
      expect(first.step?.step).toBe('merge');
      const receipt = required(deliver(ledger, 102)[0]);
      ledger.update(
        receipt.id,
        'accepted',
        { state: 'blocked', reason: 'guard:delivery_workspace_unpushed', retryAt: 100 },
        105
      );

      const coordinator = new DeliveryCoordinator({
        ledger,
        manager: {
          repo: {
            getDocMeta: async () => {
              throw new Error('metadata unavailable');
            },
          },
        } as never,
        machineId: 'machine' as never,
        logger: { debug: () => {}, warn: () => {} } as never,
      });
      await Effect.runPromise(coordinator.advanceAll());
      expect(readDeliveryProgress(ledger, 'session')?.lastStep).toMatchObject({
        workspacePendingAt: 105,
      });

      // Authorization replaces the receipt reason while metadata was unavailable.
      ledger.update(
        receipt.id,
        'blocked',
        { state: 'blocked', reason: 'target_unavailable', retryAt: 0 },
        106
      );
      ledger.update(
        receipt.id,
        'blocked',
        { state: 'blocked', reason: 'guard:delivery_ci_pending', retryAt: 0 },
        107
      );
      expect(deliveryStepCurrent(ledger, 'session', receipt.event.id)).toEqual({
        value: 'unknown',
        reason: 'delivery_ci_pending',
      });
    } finally {
      ledger.close();
    }
  });

  it('acts immediately on an already-observed new head after a superseded step', () => {
    const ledger = enabled({ fixCi: true, resolveConflicts: true, merge: false });
    try {
      const opts = { fixCi: true, resolveConflicts: true, merge: false };
      const head1 = 'a'.repeat(40);
      const head2 = 'b'.repeat(40);
      observePullRequests(ledger, linked, 'owner/project', [pr(head1, 'f', 'u')], 100);
      const first = advanceDelivery({ ledger, meta: linked, options: opts, now: 101 });
      expect(first.step?.step).toBe('fix_ci');
      const delivery = required(ledger.deliveries()[0]);
      const receipt = ledger.accept(delivery, required(internalPolicy(delivery)[0]), 102);
      ledger.finishDelivery(delivery, undefined, 102);
      observePullRequests(ledger, linked, 'owner/project', [pr(head2, 'f', 'u')], 110);
      ledger.update(
        receipt.id,
        'accepted',
        { state: 'superseded', reason: 'guard:delivery_pr_changed' },
        120
      );
      const next = advanceDelivery({ ledger, meta: linked, options: opts, now: 121 });
      expect(next.step?.step).toBe('fix_ci');
      expect(next.step?.pr?.headSha).toBe(head2);
    } finally {
      ledger.close();
    }
  });

  it.each(['queued', 'ejected'] as const)(
    'triggers fix_ci instead of merge_failed when merge queue checks fail (%s)',
    (phase) => {
      const opts = { fixCi: true, resolveConflicts: true, merge: true };
      const ledger = enabled(opts);
      try {
        const head1 = 'a'.repeat(40);
        const head2 = 'b'.repeat(40);
        const mqCommit = 'c'.repeat(40);

        observePullRequests(ledger, linked, 'owner/project', [pr(head1, 's', 'c')], 100);
        expect(advanceDelivery({ ledger, meta: linked, options: opts, now: 101 }).step?.step).toBe(
          'merge'
        );
        deliver(ledger, 102);
        settleAll(ledger, 105);

        observePullRequests(
          ledger,
          linked,
          'owner/project',
          [{ ...pr(head1, 's', 'c'), queuedForMerge: true }],
          110
        );
        const queued = advanceDelivery({ ledger, meta: linked, options: opts, now: 111 });
        expect(queued.step).toBeUndefined();
        expect(queued.status).toEqual({ state: 'merge', prUrl });

        observePullRequests(
          ledger,
          linked,
          'owner/project',
          [
            {
              ...pr(head1, 'f', 'c'),
              ...(phase === 'queued' ? { queuedForMerge: true as const } : {}),
              mergeQueueFailure: { commitSha: mqCommit },
            },
          ],
          120
        );
        const fixStep = advanceDelivery({ ledger, meta: linked, options: opts, now: 121 });
        expect(fixStep.step).toMatchObject({ step: 'fix_ci', attempt: 1, pr: { headSha: head1 } });
        expect(fixStep.status).toEqual({ state: 'fix', attempt: 1, prUrl });
        const fixDelivery = required(ledger.deliveries()[0]);
        expect(fixDelivery.event.data).toMatchObject({
          step: 'fix_ci',
          mergeQueueFailure: { commitSha: mqCommit },
        });
        expect(deliveryRequest('fix_ci', fixDelivery.event.data)).toContain(
          `Fix the failing merge queue CI checks of owner/project pull request #42: ${prUrl} (merge queue commit ${mqCommit})`
        );

        deliver(ledger, 122);
        settleAll(ledger, 125);
        observePullRequests(ledger, linked, 'owner/project', [pr(head2, 's', 'c')], 130);
        expect(
          advanceDelivery({ ledger, meta: linked, options: opts, now: 131 }).step
        ).toMatchObject({ step: 'merge', pr: { headSha: head2 } });
      } finally {
        ledger.close();
      }
    }
  );

  it('repairs merge queue failure after an earlier CI fix on the same head and ignores stale MQ commits on a new head', () => {
    const opts = { fixCi: true, resolveConflicts: true, merge: true };
    const ledger = enabled(opts);
    try {
      const head1 = 'a'.repeat(40);
      const head2 = 'b'.repeat(40);
      const mqCommit = 'c'.repeat(40);

      observePullRequests(ledger, linked, 'owner/project', [pr(head1, 'f', 'c')], 100);
      expect(advanceDelivery({ ledger, meta: linked, options: opts, now: 101 }).step).toMatchObject(
        { step: 'fix_ci', attempt: 1 }
      );
      deliver(ledger, 102);
      settleAll(ledger, 105);

      observePullRequests(
        ledger,
        linked,
        'owner/project',
        [
          {
            ...pr(head1, 'f', 'c'),
            headCiState: 's',
            mergeQueueFailure: { commitSha: mqCommit },
          },
        ],
        110
      );
      expect(advanceDelivery({ ledger, meta: linked, options: opts, now: 111 }).step).toMatchObject(
        { step: 'fix_ci', attempt: 2, attemptKey: `mq:${head1}:${mqCommit}` }
      );
      deliver(ledger, 112);
      settleAll(ledger, 115);

      // Same MQ failure on the same head stalls as no_new_commit.
      observePullRequests(
        ledger,
        linked,
        'owner/project',
        [
          {
            ...pr(head1, 'f', 'c'),
            headCiState: 's',
            mergeQueueFailure: { commitSha: mqCommit },
          },
        ],
        120
      );
      expect(advanceDelivery({ ledger, meta: linked, options: opts, now: 121 }).status).toEqual({
        state: 'stalled',
        reason: 'no_new_commit',
        prUrl,
      });

      // Pushing head2 while GitHub still reports the old mqCommit falls back to headCiState.
      observePullRequests(
        ledger,
        linked,
        'owner/project',
        [
          {
            ...pr(head2, 'f', 'c'),
            headCiState: 'p',
            mergeQueueFailure: { commitSha: mqCommit },
          },
        ],
        130
      );
      const pending = advanceDelivery({ ledger, meta: linked, options: opts, now: 131 });
      expect(pending.step).toBeUndefined();
      expect(pending.status.state).toBe('ci');

      // Once head2 passes CI while the stale mqCommit is still reported, merge is emitted and admitted without looping.
      observePullRequests(
        ledger,
        linked,
        'owner/project',
        [
          {
            ...pr(head2, 'f', 'c'),
            headCiState: 's',
            mergeQueueFailure: { commitSha: mqCommit },
          },
        ],
        140
      );
      const mergeDecision = advanceDelivery({ ledger, meta: linked, options: opts, now: 141 });
      expect(mergeDecision.step?.step).toBe('merge');
      const mergeEventId = required(mergeDecision.progress.lastStep?.eventId);
      expect(deliveryStepCurrent(ledger, linked.id, mergeEventId)).toEqual({
        value: 'yes',
        reason: 'delivery_current',
      });
      const retuneBefore = mergeDecision.progress.retuneSeq ?? 0;
      deliver(ledger, 142);
      const mergeReceipt = required(ledger.eventReceipts(DELIVERY_EVENT_SOURCE, mergeEventId)[0]);
      expect(mergeReceipt.state).not.toBe('superseded');
      expect(
        advanceDelivery({ ledger, meta: linked, options: opts, now: 143 }).progress.retuneSeq ?? 0
      ).toBe(retuneBefore);
    } finally {
      ledger.close();
    }
  });

  it('merges BEHIND PRs when mergeQueueEnabled is true and states no CI honestly in the merge prompt', () => {
    const opts = { fixCi: true, resolveConflicts: true, merge: true };
    const ledger = enabled(opts);
    try {
      const head = 'd'.repeat(40);
      expect(DELIVERY_CI_REPORT_GRACE_MS).toBe(60_000);
      observePullRequests(
        ledger,
        linked,
        'owner/project',
        [{ ...pr(head, null, 'h'), mergeQueueEnabled: true }],
        1_000
      );
      expect(
        advanceDelivery({ ledger, meta: linked, options: opts, now: 1_001 }).status.state
      ).toBe('ci');
      observePullRequests(
        ledger,
        linked,
        'owner/project',
        [{ ...pr(head, null, 'h'), mergeQueueEnabled: true }],
        1_000 + DELIVERY_CI_REPORT_GRACE_MS
      );
      const mergeDecision = advanceDelivery({
        ledger,
        meta: linked,
        options: opts,
        now: 1_001 + DELIVERY_CI_REPORT_GRACE_MS,
      });
      expect(mergeDecision.step?.step).toBe('merge');
      const mergeDelivery = required(ledger.deliveries()[0]);
      expect(mergeDelivery.event.data).toMatchObject({ step: 'merge', checks: 'none' });
      const prompt = deliveryRequest('merge', mergeDelivery.event.data);
      expect(prompt).toContain(`No CI checks were reported on head commit ${head}.`);
      expect(prompt).not.toContain('Its checks passed');
    } finally {
      ledger.close();
    }
  });

  it('uses GitLab MR wording for create, merge train failure, and no-CI merge requests', () => {
    const mrUrl = 'https://gitlab.com/team/service/-/merge_requests/15';
    const glMeta: SessionMeta = {
      id: 'session' as SessionId,
      createdAt: 0,
      updatedAt: 0,
      project: {
        kind: 'gitlab',
        remoteRepo: { provider: 'gitlab', baseUrl: 'https://gitlab.com', repoPath: 'team/service' },
        branch: 'main',
      },
      pullRequests: [],
    };
    const opts = { fixCi: true, resolveConflicts: true, merge: true };
    const ledger = enabled(opts);
    try {
      const createDecision = advanceDelivery({ ledger, meta: glMeta, options: opts, now: 100 });
      expect(createDecision.step?.step).toBe('create_pr');
      const createDelivery = required(ledger.deliveries()[0]);
      const createPrompt = deliveryRequest('create_pr', createDelivery.event.data);
      expect(createPrompt).toContain('for this merge request.');
      expect(createPrompt).toContain('After the MR exists');
      expect(createPrompt).not.toContain('`gh`');
      deliver(ledger, 102);
      settleAll(ledger, 105);

      const glLinked = { ...glMeta, pullRequests: [{ url: mrUrl, status: 'open' as const }] };
      const head = 'e'.repeat(40);
      const trainSha = 'f'.repeat(40);
      observeNormalizedPullRequest(ledger, glLinked, {
        provider: 'gitlab',
        url: mrUrl,
        repoFullName: 'team/service',
        number: 15,
        status: 'open',
        headSha: head,
        checks: 'failed',
        headChecks: 'passed',
        mergeability: 'clean',
        mergeQueueFailure: { commitSha: trainSha, reason: 'job failed' },
        observedAt: 200,
      });
      const fixDecision = advanceDelivery({ ledger, meta: glLinked, options: opts, now: 201 });
      expect(fixDecision.step?.step).toBe('fix_ci');
      const fixDelivery = required(ledger.deliveries().find((d) => d.event.data.step === 'fix_ci'));
      const fixPrompt = deliveryRequest('fix_ci', fixDelivery.event.data);
      expect(fixPrompt).toContain('for this merge request.');
      expect(fixPrompt).toContain(
        `Fix the failing merge train CI checks of team/service merge request !15: ${mrUrl} (merge train commit ${trainSha}; job failed)`
      );

      deliver(ledger, 202);
      settleAll(ledger, 205);
      const head2 = '1'.repeat(40);
      observeNormalizedPullRequest(ledger, glLinked, {
        provider: 'gitlab',
        url: mrUrl,
        repoFullName: 'team/service',
        number: 15,
        status: 'open',
        headSha: head2,
        checks: 'none',
        mergeability: 'clean',
        observedAt: 300,
      });
      expect(
        advanceDelivery({ ledger, meta: glLinked, options: opts, now: 301 }).status.state
      ).toBe('ci');
      observeNormalizedPullRequest(ledger, glLinked, {
        provider: 'gitlab',
        url: mrUrl,
        repoFullName: 'team/service',
        number: 15,
        status: 'open',
        headSha: head2,
        checks: 'none',
        mergeability: 'clean',
        observedAt: 300 + DELIVERY_CI_REPORT_GRACE_MS,
      });
      const mergeDecision = advanceDelivery({
        ledger,
        meta: glLinked,
        options: opts,
        now: 301 + DELIVERY_CI_REPORT_GRACE_MS,
      });
      expect(mergeDecision.step?.step).toBe('merge');
      const mergeDelivery = required(
        ledger.deliveries().find((d) => d.event.data.step === 'merge')
      );
      const mergePrompt = deliveryRequest('merge', mergeDelivery.event.data);
      expect(mergePrompt).toContain(`No CI checks were reported on head commit ${head2}.`);
      expect(mergePrompt).not.toContain('`gh`');
    } finally {
      ledger.close();
    }
  });

  it('resolves project group create_pr provider from projectRun.members before compatibility project', () => {
    const opts = { fixCi: true, resolveConflicts: true, merge: true };
    const glGroupMeta: SessionMeta = {
      id: 'session' as SessionId,
      createdAt: 0,
      updatedAt: 0,
      project: { kind: 'local', localProjectId: 'svc' as LocalProjectId, useWorktree: true },
      projectRun: {
        id: 'grp-gl',
        name: 'GL Group',
        root: 'grp-gl',
        members: {
          svc: {
            o: 0,
            access: 'worktree',
            src: { kind: 'local', machineId: 'm1', localProjectId: 'svc' },
            placement: { kind: 'root', dir: 'svc' },
            path: 'svc',
            base: 'main',
            remoteRepo: {
              provider: 'gitlab',
              baseUrl: 'https://git.internal.example',
              repoPath: 'team/svc',
            },
          },
        },
      } as unknown as NonNullable<SessionMeta['projectRun']>,
      pullRequests: [],
    };
    const glLedger = enabled(opts);
    try {
      const dec = advanceDelivery({ ledger: glLedger, meta: glGroupMeta, options: opts, now: 100 });
      expect(dec.step?.step).toBe('create_pr');
      const d = required(glLedger.deliveries()[0]);
      expect(d.event.data.provider).toBe('gitlab');
      const prompt = deliveryRequest('create_pr', d.event.data);
      expect(prompt).toContain('for this merge request.');
      expect(prompt).not.toContain('`gh`');
    } finally {
      glLedger.close();
    }

    const mixedMeta: SessionMeta = {
      ...glGroupMeta,
      project: { kind: 'github', repoFullName: 'acme/web', branch: 'main' },
      projectRun: {
        id: 'grp-mix',
        name: 'Mixed Group',
        root: 'grp-mix',
        members: {
          web: {
            o: 0,
            access: 'worktree',
            src: { kind: 'github', repoFullName: 'acme/web' },
            placement: { kind: 'root', dir: 'web' },
            path: 'web',
            base: 'main',
          },
          svc: {
            o: 1,
            access: 'worktree',
            src: { kind: 'local', machineId: 'm1', localProjectId: 'svc' },
            placement: { kind: 'root', dir: 'svc' },
            path: 'svc',
            base: 'main',
            remoteRepo: {
              provider: 'gitlab',
              baseUrl: 'https://git.internal.example',
              repoPath: 'team/svc',
            },
          },
        },
      } as unknown as NonNullable<SessionMeta['projectRun']>,
    };
    const mixLedger = enabled(opts);
    try {
      const dec = advanceDelivery({ ledger: mixLedger, meta: mixedMeta, options: opts, now: 100 });
      expect(dec.step?.step).toBe('create_pr');
      const d = required(mixLedger.deliveries()[0]);
      expect(d.event.data.provider).toBe('other');
      const prompt = deliveryRequest('create_pr', d.event.data);
      expect(prompt).toContain('Create a pull request (not a draft)');
      expect(prompt).not.toContain('`gh`');
      expect(prompt).toContain('each member repository with changes or unpublished commits');

      const targetBase = {
        provider: 'gitlab' as const,
        repoFullName: 'team/svc',
        prNumber: 7,
        prUrl: 'https://git.internal.example/team/svc/-/merge_requests/7',
        projectGroup: true,
      };
      for (const [step, extra] of [
        ['mark_ready', {}],
        ['fix_ci', {}],
        ['resolve_conflicts', {}],
        ['merge', { headSha: 'a'.repeat(40), checks: 'passed' as const }],
      ] as const) {
        const targeted = required(deliveryRequest(step, { ...targetBase, ...extra }));
        expect(targeted).toContain(
          'This request applies only to the repository for the named request above.'
        );
        expect(targeted).not.toContain(
          'each member repository with changes or unpublished commits'
        );
      }
    } finally {
      mixLedger.close();
    }
  });

  it('waits in ci when GitLab transiently returns a repaired merge train pipeline commit on a new head', () => {
    const mrUrl = 'https://gitlab.com/team/service/-/merge_requests/31';
    const glMeta: SessionMeta = {
      id: 'session' as SessionId,
      createdAt: 0,
      updatedAt: 0,
      project: {
        kind: 'gitlab',
        remoteRepo: { provider: 'gitlab', baseUrl: 'https://gitlab.com', repoPath: 'team/service' },
        branch: 'main',
      },
      pullRequests: [{ url: mrUrl, status: 'open' }],
    };
    const opts = { fixCi: true, resolveConflicts: true, merge: true };
    const ledger = enabled(opts);
    try {
      const head1 = 'a'.repeat(40);
      const head2 = 'b'.repeat(40);
      const obs1 = parseGraphQlMrNode({
        iid: '31',
        webUrl: mrUrl,
        state: 'opened',
        draft: false,
        sourceBranch: 'feat/train',
        updatedAt: '2026-12-01T00:00:00Z',
        diffHeadSha: head1,
        conflicts: false,
        autoMergeEnabled: true,
        autoMergeStrategy: 'merge_train',
        detailedMergeStatus: 'mergeable',
        headPipeline: {
          status: 'FAILED',
          sha: 'train-q',
          ref: 'refs/merge-requests/31/train',
          mergeRequestEventType: 'merge_train',
        },
      });
      observeNormalizedPullRequest(ledger, glMeta, {
        provider: 'gitlab',
        url: mrUrl,
        repoFullName: 'team/service',
        number: 31,
        status: 'open',
        headSha: head1,
        checks: 'failed',
        headChecks: obs1?.headCiState === 'p' ? 'pending' : 'failed',
        mergeability: 'clean',
        mergeQueueFailure: obs1?.mergeQueueFailure,
        observedAt: 100,
      });
      expect(advanceDelivery({ ledger, meta: glMeta, options: opts, now: 101 }).step?.step).toBe(
        'fix_ci'
      );
      deliver(ledger, 102);
      settleAll(ledger, 105);

      observeNormalizedPullRequest(ledger, glMeta, {
        provider: 'gitlab',
        url: mrUrl,
        repoFullName: 'team/service',
        number: 31,
        status: 'open',
        headSha: head2,
        checks: 'failed',
        headChecks: obs1?.headCiState === 'p' ? 'pending' : 'failed',
        mergeability: 'clean',
        mergeQueueFailure: obs1?.mergeQueueFailure,
        observedAt: 200,
      });
      const afterPush = advanceDelivery({ ledger, meta: glMeta, options: opts, now: 201 });
      expect(afterPush.step).toBeUndefined();
      expect(afterPush.status.state).toBe('ci');
    } finally {
      ledger.close();
    }
  });

  it('delivers multiple PRs across and within repositories sequentially', () => {
    const firstUrl = 'https://github.com/owner/project/pull/42';
    const secondUrl = 'https://github.com/owner/project/pull/43';
    const thirdUrl = 'https://gitlab.com/team/service/-/merge_requests/7';
    const opts = {
      fixCi: true,
      resolveConflicts: true,
      merge: true,
      mergeMethod: 'squash' as const,
    };
    const ledger = enabled(opts);
    try {
      const multiMeta = sessionMeta([
        { url: firstUrl, status: 'open' },
        { url: secondUrl, status: 'open' },
        { url: thirdUrl, status: 'open' },
      ]);
      const head1 = 'a'.repeat(40);
      const head2 = 'b'.repeat(40);
      const head3 = 'c'.repeat(40);
      observeNormalizedPullRequest(ledger, multiMeta, {
        provider: 'github',
        url: firstUrl,
        repoFullName: 'owner/project',
        number: 42,
        status: 'open',
        headSha: head1,
        checks: 'passed',
        mergeability: 'clean',
        observedAt: 100,
      });
      observeNormalizedPullRequest(ledger, multiMeta, {
        provider: 'github',
        url: secondUrl,
        repoFullName: 'owner/project',
        number: 43,
        status: 'open',
        headSha: head2,
        checks: 'passed',
        mergeability: 'clean',
        observedAt: 100,
      });
      observeNormalizedPullRequest(ledger, multiMeta, {
        provider: 'gitlab',
        url: thirdUrl,
        repoFullName: 'team/service',
        number: 7,
        status: 'open',
        headSha: head3,
        checks: 'passed',
        mergeability: 'clean',
        observedAt: 100,
      });

      const step1 = advanceDelivery({ ledger, meta: multiMeta, options: opts, now: 101 });
      expect(step1.step?.step).toBe('merge');
      expect(step1.step?.pr?.url).toBe(firstUrl);
      expect(step1.status).toMatchObject({
        state: 'merge',
        prUrl: firstUrl,
        prIndex: 1,
        prTotal: 3,
      });

      const d1 = required(ledger.deliveries()[0]);
      const r1 = ledger.accept(d1, required(internalPolicy(d1)[0]), 102);
      ledger.finishDelivery(d1, undefined, 102);
      ledger.update(r1.id, 'accepted', { state: 'settled' }, 103);

      observeNormalizedPullRequest(ledger, multiMeta, {
        provider: 'github',
        url: firstUrl,
        repoFullName: 'owner/project',
        number: 42,
        status: 'merged',
        headSha: head1,
        checks: 'passed',
        mergeability: 'clean',
        observedAt: 105,
      });

      const step2 = advanceDelivery({ ledger, meta: multiMeta, options: opts, now: 106 });
      expect(step2.finished).toBeUndefined();
      expect(step2.step?.step).toBe('merge');
      expect(step2.step?.pr?.url).toBe(secondUrl);
      expect(step2.status).toMatchObject({
        state: 'merge',
        prUrl: secondUrl,
        prIndex: 2,
        prTotal: 3,
      });

      const d2 = required(ledger.deliveries()[0]);
      const r2 = ledger.accept(d2, required(internalPolicy(d2)[0]), 107);
      ledger.finishDelivery(d2, undefined, 107);
      ledger.update(r2.id, 'accepted', { state: 'settled' }, 108);

      observeNormalizedPullRequest(ledger, multiMeta, {
        provider: 'github',
        url: secondUrl,
        repoFullName: 'owner/project',
        number: 43,
        status: 'merged',
        headSha: head2,
        checks: 'passed',
        mergeability: 'clean',
        observedAt: 110,
      });

      const step3 = advanceDelivery({ ledger, meta: multiMeta, options: opts, now: 111 });
      expect(step3.step?.step).toBe('merge');
      expect(step3.step?.pr?.url).toBe(thirdUrl);
      expect(step3.status).toMatchObject({
        state: 'merge',
        prUrl: thirdUrl,
        prIndex: 3,
        prTotal: 3,
      });
      const gitlabPrompt = deliveryRequest('merge', {
        provider: 'gitlab',
        repoFullName: 'team/service',
        prNumber: 7,
        prUrl: thirdUrl,
        headSha: head3,
        mergeMethod: 'squash',
      });
      expect(gitlabPrompt).toContain('merge request !7');
      expect(gitlabPrompt).toContain('using squash merge');
      expect(gitlabPrompt).not.toContain('`gh`');

      const d3 = required(ledger.deliveries()[0]);
      const r3 = ledger.accept(d3, required(internalPolicy(d3)[0]), 112);
      ledger.finishDelivery(d3, undefined, 112);
      ledger.update(r3.id, 'accepted', { state: 'settled' }, 113);

      observeNormalizedPullRequest(ledger, multiMeta, {
        provider: 'gitlab',
        url: thirdUrl,
        repoFullName: 'team/service',
        number: 7,
        status: 'merged',
        headSha: head3,
        checks: 'passed',
        mergeability: 'clean',
        observedAt: 115,
      });

      const done = advanceDelivery({ ledger, meta: multiMeta, options: opts, now: 116 });
      expect(done.finished).toBe(true);
      expect(done.status.state).toBe('merged');
    } finally {
      ledger.close();
    }
  });
});

describe('Ledger query columns', () => {
  const receiptPayload = (overrides: Record<string, unknown> = {}) => ({
    id: 'receipt-1',
    deliveryId: 'delivery-1',
    sessionId: 's1',
    turnId: 'turn-1',
    state: 'blocked',
    retryAt: 7,
    attempts: 0,
    intent: {
      key: 'invoke',
      action: {
        kind: 'agent.invoke',
        parameters: {
          target: { kind: 'existing', sessionId: 's1' },
          input: { kind: 'external_event', ref: 'e1' },
          ifBusy: 'enqueue',
        },
      },
    },
    rule: {
      id: 'rule-1',
      ownerUserId: 'user',
      ownerMachineId: 'machine',
      scope: { workspaceId: 'workspace', sessionId: 's1' },
      handler: { kind: 'policy', policy: 'recover-capacity', options: {} },
      revision: 1,
    },
    event: {
      id: 'e1',
      source: 'session/session',
      type: 'provider.quota.exhausted',
      correlationId: 'corr-1',
      data: { workId: 'work-1' },
    },
    ...overrides,
  });
  const deliveryPayload = {
    id: 'delivery-1',
    state: 'accepted',
    updatedAt: 9,
    rule: {
      id: 'rule-1',
      ownerUserId: 'user',
      ownerMachineId: 'machine',
      scope: { workspaceId: 'workspace', sessionId: 's1' },
      revision: 1,
    },
    event: { source: 'session/session', id: 'e1', data: { workId: 'work-1' } },
  };
  const waitPayload = {
    id: 'wait-1',
    sessionId: 's1',
    workspaceId: 'workspace',
    ownerUserId: 'user',
    ownerMachineId: 'machine',
    intervalMs: 30_000,
    state: 'waiting',
    createdAt: 5,
    updatedAt: 5,
    nextCheckAt: 5,
    checks: 0,
    consecutiveErrors: 0,
    reads: ['resource-1'],
  };
  const workPayload = {
    id: 'work-1',
    ownerUserId: 'user',
    updatedAt: 6,
    sessionId: 's1',
    turnId: 'turn-1',
    nativeSessionId: 'native',
    bindingId: 'account',
    fingerprint: 'config',
    inputRef: 'input',
    confirmedBoundary: 'assistant',
    unresolvedEffects: false,
    release: 'released',
    state: 'queued',
    attempts: 0,
    invocationId: 'other-invocation',
  };
  const stagedFact = (index: number): SessionAutomationObservation => ({
    sessionId: 's1' as SessionId,
    turnId: `input-${index}`,
    assistantTurnId: `assistant-${index}`,
    userId: 'user',
    inputConfig: {},
    outcome: 'completed',
    released: false,
    finalized: true,
    observedAt: index,
  });
  it('lifts predicates into columns when upgrading a v2 ledger', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'lody-automations-v2-'));
    roots.push(root);
    const filename = path.join(root, 'automations.sqlite');
    const database = new OrchestrationConnection({ kind: 'disk', path: filename });
    database.raw.exec(`
      CREATE TABLE rules (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE,
        payload TEXT NOT NULL,
        type TEXT, source TEXT, subject TEXT, session_id TEXT, project_id TEXT,
        work_id TEXT, observed_at INTEGER
      );
      CREATE TABLE sources (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE deliveries (id TEXT PRIMARY KEY, state TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX delivery_state ON deliveries(state);
      CREATE TABLE receipts (
        id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL, state TEXT NOT NULL,
        updated_at INTEGER NOT NULL, payload TEXT NOT NULL
      );
      CREATE INDEX receipt_state ON receipts(state, updated_at);
      CREATE INDEX receipt_delivery ON receipts(delivery_id);
      CREATE TABLE capacity (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE work (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE waits (
        id TEXT PRIMARY KEY, state TEXT NOT NULL, next_check_at INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX waits_due ON waits(state,next_check_at);
      CREATE TABLE turn_observations (
        id TEXT PRIMARY KEY, payload TEXT NOT NULL, retry_at INTEGER NOT NULL DEFAULT 0
      );
      PRAGMA user_version = 2;
    `);
    database.raw.prepare('INSERT INTO events (event_key,payload) VALUES (?,?)').run(
      'key-1',
      JSON.stringify({
        ...event,
        id: 'ev-1',
        scope: { workspaceId: 'workspace', sessionId: 's1' },
      })
    );
    database.raw
      .prepare('INSERT INTO waits VALUES (?,?,?,?)')
      .run('wait-1', 'waiting', 5, JSON.stringify(waitPayload));
    database.raw
      .prepare('INSERT INTO receipts VALUES (?,?,?,?,?)')
      .run('receipt-1', 'delivery-1', 'blocked', 5, JSON.stringify(receiptPayload()));
    database.raw
      .prepare('INSERT INTO deliveries VALUES (?,?,?)')
      .run('delivery-1', 'accepted', JSON.stringify(deliveryPayload));
    database.raw
      .prepare('INSERT INTO work VALUES (?,?)')
      .run('work-1', JSON.stringify(workPayload));
    database.raw
      .prepare('INSERT INTO turn_observations VALUES (?,?,?)')
      .run('turn-1', JSON.stringify({ ...stagedFact(1), observedAt: 8 }), 0);
    database.close();
    const ledger = new AutomationLedger({ kind: 'disk', path: filename }, 'workspace', 'machine');
    stores.push(ledger);
    expect(ledger.sessionEvents('s1', 0, 10).map((observed) => observed.id)).toEqual(['ev-1']);
    expect(ledger.dueWaits(10).map((item) => item.id)).toEqual(['wait-1']);
    expect(ledger.pending(10).map((item) => item.id)).toEqual(['receipt-1']);
    expect(ledger.hasSessionWork('s1')).toBe(true);
    expect(ledger.wantsRead('resource-1', 's1')).toBe(true);
    expect(ledger.deliveries().map((item) => item.id)).toEqual(['delivery-1']);
    expect(ledger.sessionWork('s1', 'user').map((item) => item.id)).toEqual(['work-1']);
    expect(ledger.nextDueAt(0)).toBe(0);
    expect(ledger.activityPage('user', undefined, 50).items).toHaveLength(4);
    expect(
      (rawDb(ledger).prepare('SELECT COUNT(*) AS n FROM wait_reads').get() as { n: number }).n
    ).toBe(1);
  });

  it('retires a legacy matched completion pair when upgrading a v4 ledger', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'lody-automations-v4-'));
    roots.push(root);
    const filename = path.join(root, 'automations.sqlite');
    const database = new OrchestrationConnection({ kind: 'disk', path: filename });
    database.raw.exec(`
      CREATE TABLE rules (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE,
        payload TEXT NOT NULL,
        type TEXT, source TEXT, subject TEXT, session_id TEXT, project_id TEXT,
        work_id TEXT, observed_at INTEGER
      );
      CREATE TABLE sources (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE deliveries (
        id TEXT PRIMARY KEY, state TEXT NOT NULL, payload TEXT NOT NULL,
        rule_id TEXT, owner_user_id TEXT, scope_session_id TEXT, event_source TEXT,
        event_id TEXT, event_work_id TEXT, updated_at INTEGER
      );
      CREATE TABLE receipts (
        id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL, state TEXT NOT NULL,
        updated_at INTEGER NOT NULL, payload TEXT NOT NULL,
        session_id TEXT, scope_session_id TEXT, owner_user_id TEXT, rule_id TEXT,
        action_kind TEXT, event_type TEXT, event_source TEXT, event_id TEXT,
        correlation_key TEXT, policy TEXT, work_id TEXT, retry_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE capacity (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE work (
        id TEXT PRIMARY KEY, payload TEXT NOT NULL,
        session_id TEXT, owner_user_id TEXT, state TEXT, turn_id TEXT, invocation_id TEXT,
        updated_at INTEGER, binding_id TEXT, fingerprint TEXT, model_id TEXT
      );
      CREATE TABLE waits (
        id TEXT PRIMARY KEY, state TEXT NOT NULL, next_check_at INTEGER NOT NULL,
        payload TEXT NOT NULL,
        session_id TEXT, owner_user_id TEXT, invocation_id TEXT, created_at INTEGER,
        due_at INTEGER, run_pending INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE turn_observations (
        id TEXT PRIMARY KEY, payload TEXT NOT NULL, retry_at INTEGER NOT NULL DEFAULT 0,
        user_id TEXT, session_id TEXT, observed_at INTEGER
      );
      PRAGMA user_version = 4;
    `);
    const legacyRule = (waitId: string) => ({
      id: waitId,
      name: 'Session condition',
      ownerUserId: 'user',
      ownerMachineId: 'machine',
      scope: { workspaceId: 'workspace', sessionId: 's1' },
      selector: {
        types: ['automation.condition.completed'],
        sources: [`automation/${waitId}`],
      },
      enabled: true,
      handler: {
        kind: 'agent',
        invocation: {
          target: { kind: 'existing', sessionId: 's1', onUnavailable: 'blocked' },
          input: { kind: 'external_event', ref: waitId },
          ifBusy: 'enqueue',
        },
      },
      grants: { actions: ['agent.invoke'], sessionIds: ['s1'] },
      revision: 1,
    });
    const legacyWait = (overrides: Record<string, unknown>) => ({
      id: 'wait-done',
      sessionId: 's1',
      workspaceId: 'workspace',
      ownerUserId: 'user',
      ownerMachineId: 'machine',
      program: 'async () => false',
      intervalMs: 30_000,
      state: 'matched',
      createdAt: 1000,
      updatedAt: 2000,
      nextCheckAt: 2000,
      checks: 4,
      consecutiveErrors: 0,
      result: { resumeText: 'Continue' },
      invocationId: 'receipt-done',
      ...overrides,
    });
    const legacyReceipt = (overrides: Record<string, unknown> = {}) => ({
      id: 'receipt-done',
      deliveryId: 'delivery-1',
      sessionId: 's1',
      turnId: 'turn-1',
      state: 'settled',
      retryAt: 0,
      attempts: 1,
      intent: {
        key: 'invoke',
        action: {
          kind: 'agent.invoke',
          parameters: {
            target: { kind: 'existing', sessionId: 's1' },
            input: { kind: 'external_event', ref: 'wait-done' },
            ifBusy: 'enqueue',
          },
        },
      },
      rule: legacyRule('wait-done'),
      event: { id: 'e1', source: 'automation/wait-done', type: 'automation.condition.completed' },
      ...overrides,
    });
    const insertWait = database.raw.prepare(
      `INSERT INTO waits
      (id,state,next_check_at,payload,session_id,owner_user_id,invocation_id,created_at,due_at)
      VALUES (?,?,?,?,?,?,?,?,?)`
    );
    const insertReceipt = database.raw.prepare(
      `INSERT INTO receipts
      (id,delivery_id,state,updated_at,payload,session_id,owner_user_id,rule_id,action_kind,
      event_type,event_source,event_id,correlation_key,retry_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    );
    const insertRule = database.raw.prepare('INSERT INTO rules VALUES (?,?)');
    const insertLegacy = (
      waitId: string,
      receiptId: string,
      receiptState: string,
      receiptUpdatedAt: number
    ) => {
      insertWait.run(
        waitId,
        'matched',
        2000,
        JSON.stringify(legacyWait({ id: waitId, invocationId: receiptId })),
        's1',
        'user',
        receiptId,
        1000,
        2000
      );
      insertReceipt.run(
        receiptId,
        'delivery-1',
        receiptState,
        receiptUpdatedAt,
        JSON.stringify(legacyReceipt({ id: receiptId, state: receiptState })),
        's1',
        'user',
        waitId,
        'agent.invoke',
        'automation.condition.completed',
        `automation/${waitId}`,
        'e1',
        receiptId,
        0
      );
    };
    insertLegacy('wait-done', 'receipt-done', 'settled', 2000);
    insertRule.run('wait-done', JSON.stringify(legacyRule('wait-done')));
    insertLegacy('wait-live', 'receipt-live', 'queued', 2000);
    database.close();
    const ledger = new AutomationLedger({ kind: 'disk', path: filename }, 'workspace', 'machine');
    stores.push(ledger);
    const columns = new Set(
      (
        rawDb(ledger).prepare(`SELECT name FROM pragma_table_info('waits')`).all() as Array<{
          name: string;
        }>
      ).map((column) => column.name)
    );
    expect(columns.has('slot_key')).toBe(true);
    expect(columns.has('updated_at')).toBe(true);
    const cutoff = 48 * 3_600_000 + 3000;
    expect(ledger.pruneTerminalWaits(cutoff)).toBe(1);
    expect(ledger.wait('wait-done')).toBeUndefined();
    expect(ledger.rule('wait-done')).toBeUndefined();
    expect(ledger.receipt('receipt-done')).toBeDefined();
    expect(ledger.wait('wait-live')?.state).toBe('matched');
    expect(ledger.receipt('receipt-live')?.state).toBe('queued');
  });

  it('keeps query columns equal to their frozen payload values', () => {
    const { ledger } = fixture();
    ledger.publish(event);
    const delivery = required(ledger.deliveries()[0]);
    const receipt = ledger.accept(delivery, intent, 100);
    ledger.update(receipt.id, 'accepted', { retryAt: 1_000 }, 101);
    const { wait: wait } = ledger.registerWait(
      { program: 'async () => false', intervalMs: 1_000 },
      'session',
      'user',
      200
    );
    ledger.updateWait(wait.id, 'waiting', { state: 'checking' }, 201);
    ledger.recordRead(wait.id, 'resource-1', [{ sourceId: 'source', revision: 'r1' }], 202);
    ledger.stageTurn({ ...stagedFact(2), sessionId: 'session' });
    ledger.putWork({ ...workPayload, id: 'work-2', sessionId: 'session' });
    const mismatches = (sql: string) =>
      (rawDb(ledger).prepare(`SELECT COUNT(*) AS n ${sql}`).get() as { n: number }).n;
    expect(
      mismatches(`FROM events
        WHERE type IS NOT json_extract(payload,'$.type')
        OR source IS NOT json_extract(payload,'$.source')
        OR session_id IS NOT json_extract(payload,'$.scope.sessionId')
        OR project_id IS NOT json_extract(payload,'$.scope.projectId')
        OR work_id IS NOT json_extract(payload,'$.data.workId')
        OR observed_at IS NOT json_extract(payload,'$.observedAt')`)
    ).toBe(0);
    expect(
      mismatches(`FROM receipts
        WHERE session_id IS NOT json_extract(payload,'$.sessionId')
        OR scope_session_id IS NOT COALESCE(json_extract(payload,'$.rule.scope.sessionId'),json_extract(payload,'$.sessionId'))
        OR owner_user_id IS NOT json_extract(payload,'$.rule.ownerUserId')
        OR rule_id IS NOT json_extract(payload,'$.rule.id')
        OR action_kind IS NOT json_extract(payload,'$.intent.action.kind')
        OR event_type IS NOT json_extract(payload,'$.event.type')
        OR event_source IS NOT json_extract(payload,'$.event.source')
        OR event_id IS NOT json_extract(payload,'$.event.id')
        OR correlation_key IS NOT COALESCE(json_extract(payload,'$.event.correlationId'),json_extract(payload,'$.deliveryId'))
        OR retry_at IS NOT COALESCE(json_extract(payload,'$.retryAt'),0)`)
    ).toBe(0);
    expect(
      mismatches(`FROM waits
        WHERE session_id IS NOT json_extract(payload,'$.sessionId')
        OR owner_user_id IS NOT json_extract(payload,'$.ownerUserId')
        OR invocation_id IS NOT json_extract(payload,'$.invocationId')
        OR created_at IS NOT json_extract(payload,'$.createdAt')
        OR due_at IS NOT MIN(next_check_at, COALESCE(json_extract(payload,'$.expiresAt'),9007199254740991))
        OR run_pending IS NOT (json_extract(payload,'$.run.startedAt') IS NOT NULL AND json_extract(payload,'$.run.exit') IS NULL)`)
    ).toBe(0);
    expect(
      mismatches(`FROM work
        WHERE session_id IS NOT json_extract(payload,'$.sessionId')
        OR owner_user_id IS NOT json_extract(payload,'$.ownerUserId')
        OR state IS NOT json_extract(payload,'$.state')
        OR turn_id IS NOT json_extract(payload,'$.turnId')
        OR invocation_id IS NOT json_extract(payload,'$.invocationId')
        OR updated_at IS NOT json_extract(payload,'$.updatedAt')`)
    ).toBe(0);
    expect(
      mismatches(`FROM deliveries
        WHERE rule_id IS NOT json_extract(payload,'$.rule.id')
        OR owner_user_id IS NOT json_extract(payload,'$.rule.ownerUserId')
        OR scope_session_id IS NOT json_extract(payload,'$.rule.scope.sessionId')
        OR event_source IS NOT json_extract(payload,'$.event.source')
        OR event_id IS NOT json_extract(payload,'$.event.id')
        OR event_work_id IS NOT json_extract(payload,'$.event.data.workId')
        OR updated_at IS NOT json_extract(payload,'$.updatedAt')`)
    ).toBe(0);
    expect(
      mismatches(`FROM turn_observations
        WHERE user_id IS NOT json_extract(payload,'$.userId')
        OR session_id IS NOT json_extract(payload,'$.sessionId')
        OR observed_at IS NOT json_extract(payload,'$.observedAt')`)
    ).toBe(0);
    expect(
      mismatches(`FROM wait_reads wr
        WHERE NOT EXISTS (
          SELECT 1 FROM waits w, json_each(w.payload,'$.reads') je
          WHERE w.id=wr.wait_id AND je.value=wr.resource)`)
    ).toBe(0);
    expect(
      mismatches(`FROM waits w, json_each(w.payload,'$.reads') je
        WHERE NOT EXISTS (
          SELECT 1 FROM wait_reads wr WHERE wr.wait_id=w.id AND wr.resource=je.value)`)
    ).toBe(0);
  });

  it('resolves every ledger query through an index, never an unindexed scan', () => {
    const { ledger } = fixture();
    const raw = rawDb(ledger);
    const original = raw.prepare;
    const captured: Array<{ sql: string; args: unknown[] }> = [];
    const wrap =
      (run: (...args: unknown[]) => unknown, sql: string) =>
      (...args: unknown[]) => {
        if (/^\s*select/i.test(sql)) captured.push({ sql, args });
        return run(...args);
      };
    raw.prepare = (sql: string) => {
      const statement = original.call(raw, sql);
      return {
        all: wrap(statement.all.bind(statement), sql),
        get: wrap(statement.get.bind(statement), sql),
        run: wrap(statement.run.bind(statement), sql),
      };
    };
    try {
      ledger.publish(event);
      const delivery = required(ledger.deliveries()[0]);
      const receipt = ledger.accept(delivery, intent, 100);
      ledger.update(receipt.id, 'accepted', { retryAt: 1_000 }, 101);
      ledger.finishDelivery(delivery);
      const { wait: wait } = ledger.registerWait(
        { program: 'async () => false', intervalMs: 1_000 },
        'session',
        'user',
        200
      );
      ledger.updateWait(wait.id, 'waiting', { state: 'checking' }, 201);
      ledger.recordRead(wait.id, 'resource-1', [{ sourceId: 's', revision: 'r' }], 202);
      ledger.stageTurn({ ...stagedFact(3), sessionId: 'session' });
      ledger.putWork({ ...workPayload, id: 'work-2', sessionId: 'session' });
      ledger.recordCapacity(
        {
          bindingId: 'account',
          fingerprint: 'config',
          observedAt: 90,
          validUntil: 400,
          source: 'query',
          authentication: 'valid',
          billing: 'valid',
          windows: [{ id: 'quota', usedPercent: 0 }],
        },
        300
      );
      ledger.dueWaits(300);
      ledger.pending(300);
      ledger.sessionEvents('session', 0, 10);
      ledger.hasSessionWork('session');
      ledger.wantsRead('resource-1', 'session');
      ledger.wantsReadSessions('resource-1');
      ledger.invalidateReads('resource-1', 'session', 300);
      ledger.activityPage('user', 'session', 50);
      ledger.sessionWork('session', 'user');
      ledger.supersedeWork('session', 'other-turn', 'invocation', 300);
      ledger.eventReceipts('session/session', 'e1');
      ledger.hasEventDelivery('session/session', 'e1');
      ledger.nextDueAt(300);
      ledger.stagedTurns(300);
      ledger.orphanStartedRuns(300);
      ledger.rules();
      ledger.checkpoint('source');
      ledger.deliveries();
      ledger.activateCurrentCapacityFailure('session', 'user', 'turn-1', 300);
      ledger.wait(wait.id);
      ledger.receipt(receipt.id);
      ledger.work('work-2');
      ledger.delivery(delivery.id);
      ledger.rule(delivery.rule.id);
      ledger.capacity('account');
    } finally {
      raw.prepare = original;
    }
    expect(captured.length).toBeGreaterThan(0);
    for (const { sql, args } of captured) {
      const plan = original.call(raw, `EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{
        detail: string;
      }>;
      for (const step of plan)
        // No SCAN on hot tables — covering-index sweeps count; tiny list tables may SCAN.
        expect(step.detail, sql).not.toMatch(
          /^SCAN (receipts|waits|wait_reads|work|turn_observations|events)\b/
        );
    }
  });
});

describe('Engine scheduling', () => {
  const stagedFact = (index: number): SessionAutomationObservation => ({
    sessionId: 'session' as SessionId,
    turnId: `input-${index}`,
    assistantTurnId: `assistant-${index}`,
    userId: 'user',
    inputConfig: {},
    outcome: 'completed',
    released: false,
    finalized: true,
    observedAt: index,
  });

  it('reports the earliest durable deadline across waits, receipts, staged turns and deliveries', () => {
    const { ledger } = fixture();
    expect(ledger.nextDueAt(500)).toBeUndefined();
    ledger.publish(event);
    expect(ledger.nextDueAt(500)).toBe(500);
    const delivery = required(ledger.deliveries()[0]);
    const receipt = ledger.accept(delivery, intent, 100);
    ledger.finishDelivery(delivery, undefined, 101);
    expect(ledger.nextDueAt(500)).toBe(0);
    ledger.update(receipt.id, 'accepted', { retryAt: 30_000 }, 102);
    expect(ledger.nextDueAt(0)).toBe(30_000);
    const { wait: wait } = ledger.registerWait(
      { program: 'async () => false', intervalMs: 60_000 },
      'session',
      'user',
      200
    );
    expect(ledger.nextDueAt(0)).toBe(200);
    ledger.updateWait(wait.id, 'waiting', { nextCheckAt: 40_000 }, 210);
    expect(ledger.nextDueAt(0)).toBe(30_000);
    ledger.stageTurn(stagedFact(9));
    expect(ledger.nextDueAt(0)).toBe(0);
  });

  it('runs passes at the earliest deadline and on wake signals, without spinning', async () => {
    // Fibers need real scheduling; only the clock surfaces are faked.
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    vi.setSystemTime(1_000_000);
    const { ledger } = fixture();
    ledger.publish(event);
    const delivery = required(ledger.deliveries()[0]);
    const receipt = ledger.accept(delivery, intent, 100);
    ledger.finishDelivery(delivery);
    let authorizeCalls = 0;
    const attempts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let arm: (() => void) | undefined;
    const nextPass = () => new Promise<void>((resolve) => void (arm = resolve));
    const host = Layer.succeed(AutomationHost, {
      authorize: () =>
        Effect.sync(() => {
          attempts[authorizeCalls]?.resolve();
          authorizeCalls += 1;
          return {
            value: 'no' as const,
            reason: 'hold',
            retryAt: authorizeCalls === 1 ? 1_060_000 : 1_120_000,
          };
        }),
      condition: () => Effect.succeed({ value: 'yes' as const, reason: 'current' }),
      prepare: () => Effect.succeed({ state: 'resolved' as const, prepared: {} }),
      submit: () => Effect.succeed({ state: 'settled' as const }),
      reconcile: () => Effect.succeed({ state: 'settled' as const }),
      cancel: () => Effect.succeed({ state: 'cancelled' as const }),
      observe: Effect.sync(() => {
        arm?.();
      }),
      report: () => Effect.void,
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* Automations;
          yield* Effect.promise(() => attempts[0].promise);
          expect(ledger.receipt(receipt.id)).toMatchObject({
            state: 'blocked',
            retryAt: 1_060_000,
          });
          // A parked receipt is not re-authorized before its durable deadline.
          const maintenance = nextPass();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(15_000));
          yield* Effect.promise(() => maintenance);
          expect(authorizeCalls).toBe(1);
          const queued = nextPass();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(15_000));
          yield* Effect.promise(() => queued);
          expect(authorizeCalls).toBe(1);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
          yield* Effect.promise(() => attempts[1].promise);
          expect(authorizeCalls).toBe(2);
          const signal = nextPass();
          yield* runtime.wake;
          yield* Effect.promise(() => signal);
        }).pipe(
          Effect.provide(Automations.layer(ledger).pipe(Layer.provide(host))),
          // Runs on the fake clock; must outlast this test's total fake advance.
          Effect.timeout('120 seconds')
        )
      )
    );
    vi.useRealTimers();
  });

  it('exposes bot.workItems only to coordinator sessions, reports active viewing, and debounces recent bursts before passing', async () => {
    const { readAutomationContext } = await import('./context/reads-legacy');
    const { evaluateBotWakeGate } = await import('./context/bot-watch-gate');
    const { getSessionRoomId } = await import('@lody/shared');
    const { ledger } = fixture();

    const { wait: ordinaryWait } = ledger.registerWait(
      { program: '() => false', intervalMs: 30_000 },
      'ordinary-session',
      'user',
      1_000
    );
    ledger.updateWait(ordinaryWait.id, 'waiting', { state: 'checking' }, 1_000);

    const coordinatorId = 'coord-session';
    const childImplId = 'child-impl-1';
    const childForeignId = 'child-foreign-1';
    const childLastMessageAt = 8_500;
    const baseMeta = {
      machineId: 'machine',
      userId: 'user',
      cliType: 'builtin',
      agentType: 'claude',
    };

    const docsByRoom = new Map<string, { meta: Record<string, unknown> }>([
      [
        getSessionRoomId('ordinary-session' as never),
        { meta: { ...baseMeta, id: 'ordinary-session' } },
      ],
      [
        getSessionRoomId(coordinatorId as never),
        { meta: { ...baseMeta, id: coordinatorId, userId: 'user', bot: { version: 1 } } },
      ],
      [
        getSessionRoomId(childImplId as never),
        {
          meta: {
            ...baseMeta,
            id: childImplId,
            userId: 'user',
            openedBySessionId: coordinatorId,
            workItemId: childImplId,
            workItemRole: 'implement',
            createdAt: '2026-11-24T00:01:00.000Z',
            lastMessageAt: childLastMessageAt,
            latestUserMsgId: 'u-direct-3',
            pullRequests: [{ url: 'https://github.com/LodyAI/lody/pull/120', status: 'open' }],
            pullRequestState: {
              'https://github.com/LodyAI/lody/pull/120': { s: 's', m: 'c', t: 8_500 },
            },
          },
        },
      ],
      [
        getSessionRoomId(childForeignId as never),
        {
          meta: {
            ...baseMeta,
            id: childForeignId,
            userId: 'other-user',
            openedBySessionId: coordinatorId,
            createdAt: '2026-11-24T00:02:00.000Z',
            lastMessageAt: 8_000,
          },
        },
      ],
    ]);

    const mockManager = {
      repo: {
        getDocMeta: async (room: string) => docsByRoom.get(room),
        getMeta: () => ({
          scan: async () =>
            [...docsByRoom.keys()].map((room) => ({ key: ['e', room], value: true })),
        }),
      },
      getOrCreateSessionDoc: async () => ({
        getDocState: async () => ({
          workItems: {
            [childImplId]: {
              id: childImplId,
              title: 'Interactive UI co-work',
              mode: 'direct',
              createdAt: 1_000,
              updatedAt: 8_500,
            },
          },
        }),
      }),
      getPresenceStates: () => ({
        viewer1: {
          kind: 'session-viewing' as const,
          userId: 'user',
          instanceId: 'inst-1' as never,
          sessionId: childImplId as never,
          since: 5_000,
          updatedAt: 9_500,
        },
      }),
    } as unknown as import('@/lib/loro/doc').LoroDocumentManager;

    const authority = {
      canEdit: async () => 'yes' as const,
    } as unknown as import('@/session/session-automation-authority').SessionAutomationAuthority;

    await expect(
      readAutomationContext({
        ledger,
        manager: mockManager,
        authority,
        wait: ordinaryWait,
        input: { resource: 'bot.workItems', parameters: {} },
        now: 10_000,
      })
    ).rejects.toThrow('AUTOMATION_READ_UNAVAILABLE');

    const { wait: coordWait } = ledger.registerWait(
      { program: '() => false', intervalMs: 30_000 },
      coordinatorId,
      'user',
      10_000
    );
    ledger.updateWait(coordWait.id, 'waiting', { state: 'checking' }, 10_000);

    const observedWhileViewing: import('./context/bot-watch-gate').ObservedBotWorkItem[] = [];
    const response1 = await readAutomationContext({
      ledger,
      manager: mockManager,
      authority,
      wait: coordWait,
      input: { resource: 'bot.workItems', parameters: { workItemId: childImplId } },
      now: 10_000,
      onBotWorkItemsObserved: (items) => observedWhileViewing.push(...items),
    });

    expect(ledger.wantsRead('bot.workItems', coordinatorId)).toBe(true);
    expect(response1.value).toMatchObject([
      {
        workItemId: childImplId,
        title: 'Interactive UI co-work',
        mode: 'direct',
        userViewingAnyMember: true,
        quietForMs: 1_500,
        pullRequests: [
          expect.objectContaining({
            url: 'https://github.com/LodyAI/lody/pull/120',
            status: 'open',
            readiness: 'y',
          }),
        ],
      },
    ]);

    const matchCandidate = {
      resumeText: 'Direct session opened PR #120.',
      payload: { workItemId: childImplId },
    };

    const debouncedWhileViewing = evaluateBotWakeGate({
      result: matchCandidate,
      observedSnapshots: observedWhileViewing,
    });
    expect(debouncedWhileViewing).toEqual({
      kind: 'suppress',
      reason: 'debounce',
      retryDelayMs: 2_500,
    });

    const parkedAfterDebounce = ledger.finishWait(coordWait, false, 10_000, 2_500);
    expect(parkedAfterDebounce).toMatchObject({
      state: 'waiting',
      nextCheckAt: 12_500,
    });

    ledger.updateWait(coordWait.id, 'waiting', { state: 'checking' }, 13_000);
    const observedAfterQuietWhileStillViewing: import('./context/bot-watch-gate').ObservedBotWorkItem[] =
      [];
    await readAutomationContext({
      ledger,
      manager: mockManager,
      authority,
      wait: coordWait,
      input: { resource: 'bot.workItems', parameters: { workItemId: childImplId } },
      now: 13_000,
      onBotWorkItemsObserved: (items) => observedAfterQuietWhileStillViewing.push(...items),
    });
    expect(observedAfterQuietWhileStillViewing[0]?.userViewingAnyMember).toBe(true);
    const passedGate = evaluateBotWakeGate({
      result: matchCandidate,
      observedSnapshots: observedAfterQuietWhileStillViewing,
    });
    expect(passedGate).toEqual({ kind: 'pass', result: matchCandidate });
    const matched = ledger.finishWait(coordWait, matchCandidate, 13_000);
    expect(matched?.state).toBe('matched');
  });
});

describe('Slot supersession and retirement', () => {
  const programOf = (marker: string) =>
    `async ({ ctx }) => { await ctx.read('session'); return ${marker} ? { resumeText: 'done' } : false; }`;

  it('supersedes the unfinished default-slot wait and durably fences its live continuation', () => {
    const { ledger } = fixture();
    const first = ledger.registerWait(
      { program: programOf('false'), intervalMs: 1000 },
      'session',
      'user',
      100
    );
    expect(first.superseded).toEqual([]);
    const second = ledger.registerWait(
      { program: programOf('false') + ' ', intervalMs: 1000 },
      'session',
      'user',
      101
    );
    expect(second.superseded.map((wait) => wait.id)).toEqual([first.wait.id]);
    expect(ledger.wait(first.wait.id)?.state).toBe('superseded');
    expect(ledger.wait(second.wait.id)?.state).toBe('waiting');

    ledger.updateWait(second.wait.id, 'waiting', { state: 'checking' }, 102);
    const matched = required(ledger.finishWait(second.wait, { resumeText: 'CI failed' }, 103));
    const receiptId = required(matched.invocationId);
    const third = ledger.registerWait(
      { program: programOf('false') + '  ', intervalMs: 1000 },
      'session',
      'user',
      104
    );
    expect(third.superseded.map((wait) => wait.id)).toEqual([second.wait.id]);
    expect(ledger.wait(second.wait.id)?.state).toBe('superseded');
    expect(ledger.receipt(receiptId)).toMatchObject({
      state: 'superseded',
      reason: 'guard:slot_superseded',
    });

    const keyed = ledger.registerWait(
      { program: programOf('false'), key: 'deploy', intervalMs: 1000 },
      'session',
      'user',
      105
    );
    expect(keyed.superseded).toEqual([]);
    expect(ledger.wait(third.wait.id)?.state).toBe('waiting');
    expect(ledger.wait(keyed.wait.id)?.state).toBe('waiting');
  });

  it('keeps byte-identical registration deduplicating inside one slot', () => {
    const { ledger } = fixture();
    const first = ledger.registerWait(
      { program: programOf('false'), key: 'ci', intervalMs: 1000 },
      'session',
      'user',
      100
    );
    const retry = ledger.registerWait(
      { program: programOf('false'), key: 'ci', intervalMs: 1000 },
      'session',
      'user',
      101
    );
    expect(retry.wait.id).toBe(first.wait.id);
    expect(retry.superseded).toEqual([]);
  });

  it('closes the one-shot rule when its continuation reaches a terminal state', async () => {
    const { ledger } = fixture();
    const { wait } = ledger.registerWait(
      { program: '() => false', intervalMs: 1000 },
      'session',
      'user',
      0
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* Automations;
          yield* runtime.pass;
          expect(ledger.rule(wait.id)?.enabled).toBe(true);
          const invocationId = required(ledger.wait(wait.id)?.invocationId);
          yield* runtime.cancel(invocationId);
          expect(ledger.receipt(invocationId)?.state).toBe('cancelled');
          expect(ledger.rule(wait.id)?.enabled).toBe(false);
        }).pipe(
          Effect.provide(
            Automations.layer(ledger).pipe(
              Layer.provide(conditionHost(() => Effect.succeed({ resumeText: 'Continue' })))
            )
          )
        )
      )
    );
  });

  it('keeps the supersession fence reason when runtime cancel converges the withdrawal', async () => {
    const { ledger } = fixture();
    const cancelled: Array<{ state: string; reason?: string }> = [];
    const first = ledger.registerWait(
      { program: '() => false', intervalMs: 1000 },
      'session',
      'user',
      0
    );
    ledger.updateWait(first.wait.id, 'waiting', { state: 'checking' }, 1);
    const matched = required(ledger.finishWait(first.wait, { resumeText: 'Continue' }, 2));
    const receiptId = required(matched.invocationId);
    const receipt = required(ledger.receipt(receiptId));
    ledger.update(receipt.id, receipt.state, { state: 'queued' }, 3);
    const second = ledger.registerWait(
      { program: '() => true', intervalMs: 1000 },
      'session',
      'user',
      4
    );
    expect(second.superseded.map((wait) => wait.id)).toEqual([first.wait.id]);
    expect(ledger.receipt(receiptId)).toMatchObject({
      state: 'cancelling',
      reason: 'guard:slot_superseded',
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* Automations;
          yield* runtime.cancel(receiptId);
          expect(cancelled).toEqual([{ state: 'cancelling', reason: 'guard:slot_superseded' }]);
          expect(ledger.receipt(receiptId)).toMatchObject({
            state: 'superseded',
            reason: 'guard:slot_superseded',
          });
        }).pipe(
          Effect.provide(
            Automations.layer(ledger).pipe(
              Layer.provide(
                Layer.succeed(AutomationHost, {
                  evaluate: () => Effect.succeed(false),
                  authorize: () => Effect.succeed({ value: 'yes', reason: 'authorized' }),
                  condition: () => Effect.succeed({ value: 'yes', reason: 'current' }),
                  prepare: (receipt) =>
                    Effect.succeed({
                      state: 'resolved' as const,
                      sessionId: receipt.sessionId,
                      prepared: {},
                    }),
                  submit: () => Effect.succeed({ state: 'queued' as const }),
                  reconcile: () => Effect.succeed({ state: 'queued' as const }),
                  cancel: (receipt) =>
                    Effect.sync(() => {
                      cancelled.push({ state: receipt.state, reason: receipt.reason });
                      return { state: 'superseded' as const };
                    }),
                  report: () => Effect.void,
                })
              )
            )
          )
        )
      )
    );
  });

  it('fails a result produced without any observation on first evaluation', async () => {
    const { ledger } = fixture();
    const { wait } = ledger.registerWait(
      {
        program: 'async ({ ctx }) => ctx.now >= 0 ? { resumeText: "time is up" } : false',
        intervalMs: 1000,
      },
      'session',
      'user',
      0
    );
    const realEvaluate = (candidate: import('@lody/shared/automations').AutomationWait) =>
      evaluateProgram(
        candidate.program ?? '',
        { sessionId: candidate.sessionId, workspaceId: 'workspace', now: Date.now() },
        () => Effect.fail(new Error('no reads in this test')),
        false
      );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* Automations;
          yield* runtime.pass;
          expect(ledger.wait(wait.id)).toMatchObject({ state: 'failed' });
          expect(ledger.wait(wait.id)?.lastError).toContain('WITHOUT_OBSERVATION');
          const failedWait = required(ledger.wait(wait.id));
          const receipt = required(
            failedWait.invocationId && ledger.receipt(failedWait.invocationId)
          );
          expect(receipt.event.type).toBe('automation.condition.failed');
        }).pipe(
          Effect.provide(
            Automations.layer(ledger).pipe(
              Layer.provide(conditionHost((candidate) => realEvaluate(candidate)))
            )
          )
        )
      )
    );
  });

  it('admits a terminal failure continuation through the same wait-ready condition as a match', async () => {
    const { ledger } = fixture();
    const deps = {
      ledger,
      lody: undefined,
      manager: undefined,
      authority: undefined,
      machineId: 'machine',
      logger: undefined,
    } as never as Parameters<typeof evaluateAutomationCondition>[0];
    const admit = async (waitId: string, receiptId: string) =>
      evaluateAutomationCondition(deps, { kind: 'automation.wait.ready', parameters: { waitId } }, {
        id: receiptId,
      } as never);
    const { wait } = ledger.registerWait(
      { program: '() => false', intervalMs: 1000 },
      'session',
      'user',
      100
    );
    // A matched outcome admits its continuation.
    const claimed = required(ledger.updateWait(wait.id, 'waiting', { state: 'checking' }, 100));
    const matched = required(ledger.finishWait(claimed, { resumeText: 'done' }, 101));
    const matchReceipt = required(matched.invocationId && ledger.receipt(matched.invocationId));
    await expect(admit(wait.id, matchReceipt.id)).resolves.toMatchObject({ value: 'yes' });

    // A failed outcome admits its own failure continuation; before the fix the
    // 'matched'-only check rejected it as wait_revoked, dead-looping delivery.
    const { wait: broken } = ledger.registerWait(
      { program: '() => maybe', key: 'broken', intervalMs: 1000 },
      'session',
      'user',
      102
    );
    ledger.updateWait(broken.id, 'waiting', { state: 'checking' }, 102);
    const failed = required(ledger.failWait(broken, 'check error', 1, 103));
    const failureReceipt = required(failed.invocationId && ledger.receipt(failed.invocationId));
    expect(failureReceipt.event.type).toBe('automation.condition.failed');
    await expect(admit(broken.id, failureReceipt.id)).resolves.toMatchObject({ value: 'yes' });

    // Supersession and foreign receipts still revoke admission.
    const { superseded } = ledger.registerWait(
      { program: '() => repaired', key: 'broken', intervalMs: 1000 },
      'session',
      'user',
      104
    );
    expect(superseded.map((old) => old.id)).toContain(broken.id);
    await expect(admit(broken.id, failureReceipt.id)).resolves.toMatchObject({
      value: 'no',
      reason: 'wait_revoked',
    });
    await expect(admit(wait.id, failureReceipt.id)).resolves.toMatchObject({
      value: 'no',
      reason: 'wait_revoked',
    });
  });

  it('cancelling a failed wait retires the outcome card and its continuation', async () => {
    const { ledger } = fixture();
    const { wait } = ledger.registerWait(
      { program: '() => false', intervalMs: 1000 },
      'session',
      'user',
      100
    );
    ledger.updateWait(wait.id, 'waiting', { state: 'checking' }, 100);
    const failed = required(ledger.failWait(wait, 'check error', 1, 101));
    const receipt = required(failed.invocationId && ledger.receipt(failed.invocationId));
    const cancelled = required(ledger.cancelWait(wait.id, 102));
    expect(cancelled.state).toBe('cancelled');
    expect(ledger.wait(wait.id)?.state).toBe('cancelled');
    // The ledger only retires the wait; the in-flight continuation belongs to the
    // runtime owner, which the cancel command fences and settles separately.
    expect(ledger.receipt(receipt.id)?.state).not.toBe('cancelled');
  });

  it('fails fast on an invalid ctx.exec input instead of burning five retries', async () => {
    const { ledger } = fixture();
    const { wait } = ledger.registerWait(
      {
        program: 'async ({ ctx }) => { await ctx.exec("gh pr view"); return false; }',
        intervalMs: 1000,
      },
      'session',
      'user',
      0
    );
    const realEvaluate = (candidate: import('@lody/shared/automations').AutomationWait) =>
      evaluateProgram(
        candidate.program ?? '',
        { sessionId: candidate.sessionId, workspaceId: 'workspace', now: Date.now() },
        () => Effect.fail(new Error('no reads in this test')),
        false,
        () => Effect.succeed({ exitCode: 0, signal: null, stdout: '', stderr: '' })
      );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* Automations;
          yield* runtime.pass;
          // One pass suffices: the frozen input shape can never heal under retries.
          expect(ledger.wait(wait.id)).toMatchObject({ state: 'failed', consecutiveErrors: 1 });
          expect(ledger.wait(wait.id)?.lastError).toContain('AUTOMATION_CHECK_INPUT_INVALID');
          const failedWait = required(ledger.wait(wait.id));
          const receipt = required(
            failedWait.invocationId && ledger.receipt(failedWait.invocationId)
          );
          expect(receipt.event.type).toBe('automation.condition.failed');
        }).pipe(
          Effect.provide(
            Automations.layer(ledger).pipe(
              Layer.provide(conditionHost((candidate) => realEvaluate(candidate)))
            )
          )
        )
      )
    );
  });
  it('evaluates real JavaScript conditions with host observations through the program runner', async () => {
    const context = { sessionId: 'session', workspaceId: 'workspace', now: 100 };
    const result = await evaluateAutomationProgram(
      'async ({ ctx }) => { const { value } = await ctx.read("events"); return value.ready === true ? { resumeText: "ready" } : false; }',
      context,
      async () => ({ value: { ready: true }, observedAt: 100 })
    );
    expect(result).toEqual({ resumeText: 'ready' });
    const pending = await evaluateAutomationProgram(
      'async ({ ctx }) => { const { value } = await ctx.read("events"); return value.ready === true ? { resumeText: "ready" } : false; }',
      context,
      async () => ({ value: { ready: false }, observedAt: 100 })
    );
    expect(pending).toBe(false);
  });

  it('prunes terminal waits past retention with their rules, never live continuations', () => {
    const { ledger } = fixture();
    const { wait: cancelled } = ledger.registerWait(
      { program: programOf('false'), key: 'old', intervalMs: 1000 },
      'session',
      'user',
      100
    );
    ledger.cancelWait(cancelled.id, 200);
    const { wait: live } = ledger.registerWait(
      { program: programOf('false'), key: 'live', intervalMs: 1000 },
      'session',
      'user',
      100
    );
    ledger.updateWait(live.id, 'waiting', { state: 'checking' }, 200);
    const matched = required(ledger.finishWait(live, { resumeText: 'done' }, 300));
    const cutoff = 48 * 3_600_000 + 1000;
    expect(ledger.pruneTerminalWaits(cutoff)).toBe(1);
    expect(ledger.wait(cancelled.id)).toBeUndefined();
    expect(ledger.wait(live.id)).toBeDefined();
    const receipt = required(ledger.receipt(required(matched.invocationId)));
    ledger.update(receipt.id, receipt.state, { state: 'settled' }, 500);
    expect(ledger.pruneTerminalWaits(400)).toBe(0);
    expect(ledger.wait(live.id)).toBeDefined();
    expect(ledger.pruneTerminalWaits(cutoff)).toBe(1);
    expect(ledger.wait(live.id)).toBeUndefined();
    expect(ledger.rule(live.id)).toBeUndefined();
    expect(ledger.receipt(receipt.id)).toBeDefined();
  });
});
