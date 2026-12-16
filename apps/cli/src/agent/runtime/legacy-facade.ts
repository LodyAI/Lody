/**
 * Temporary Promise compatibility facade over L3 `AgentSessionRuntime`
 * (`runtime/legacy-facade.ts`).
 *
 * @deprecated Consumers: `AgentClient` and `Session`.
 * Delete this facade once L4/L5 compose `AgentSessionRuntime` Effects directly.
 */

import type { AcpCommandSummary } from '@lody/shared';
import {
  INITIAL_SESSION_ACTIVITY_SNAPSHOT,
  rootSessionScope,
  type AgentDomainEvent,
  type AgentWireSessionId,
  type EntityStoreTransition,
  type IdleSessionActivitySnapshot,
  type RootSessionScope,
  type SessionActivitySnapshot,
  type SessionScope,
  type SubmissionOutcome,
} from '@lody/shared/agent-domain';
import { Cause, Effect, Exit, Layer, ManagedRuntime, Scheduler, SubscriptionRef } from 'effect';
import {
  AgentOperationTimeoutError,
  AgentPromptRejectedBeforeInsertError,
  AgentPromptTransportAmbiguousError,
  AgentRuntimeClosedError,
  AgentSessionRuntime,
  AgentTurnAbortedError,
  AgentTurnAlreadyActiveError,
  AgentWireOperationError,
  withAgentTransportRetry,
  withBoundedAgentOperation,
  withSlowOperationWarning,
  type AgentRuntimeDiagnostics,
  type RuntimeShutdownHooks,
} from './session-runtime';

export {
  AgentPromptRejectedBeforeInsertError,
  AgentPromptTransportAmbiguousError,
  AgentRuntimeClosedError,
  AgentTurnAbortedError,
  AgentTurnAlreadyActiveError,
  AgentWireOperationError,
};

const EMPTY_CHILD_ACTIVITY_SNAPSHOTS: ReadonlyMap<AgentWireSessionId, SessionActivitySnapshot> =
  new Map();

/**
 * Error thrown at the legacy Promise boundary when an ACP operation exceeds its deadline.
 * Preserves the exact class shape expected by existing `SessionExecutionService` and
 * startup analytics classifiers.
 */
export class AcpTimeoutError extends Error {
  constructor(
    public readonly operationName: string,
    public readonly timeoutMs: number,
    public readonly sessionId: string
  ) {
    super(
      `[ACP_TIMEOUT] Operation "${operationName}" timed out after ${Math.round(timeoutMs / 1000)}s`
    );
    this.name = 'AcpTimeoutError';
  }
}

const toCommandSummaries = (
  commands:
    | readonly {
        readonly kind?: 'command' | 'skill';
        readonly name: string;
        readonly description: string;
        readonly inputHint?: string | null;
      }[]
    | undefined
): AcpCommandSummary[] | undefined =>
  commands?.map(({ kind, name, description, inputHint }) => ({
    name,
    ...(description ? { description } : {}),
    ...(kind === 'skill' ? { kind } : {}),
    ...(inputHint ? { inputHint } : {}),
  }));

/**
 * @deprecated Registered Promise boundary over `AgentSessionRuntime` for unmigrated
 * L4/L5 callers.
 */
export class AgentSessionRuntimeLegacy {
  private readonly managed: ManagedRuntime.ManagedRuntime<AgentSessionRuntime, never>;
  private readonly lodySessionId: string;
  private readonly diagnostics?: AgentRuntimeDiagnostics;
  private shutdownPromise: Promise<void> | null = null;
  private disposed = false;

  constructor(options: {
    readonly lodySessionId: string;
    readonly diagnostics?: AgentRuntimeDiagnostics;
    readonly extraLayer?: Layer.Layer<never>;
  }) {
    this.lodySessionId = options.lodySessionId;
    this.diagnostics = options.diagnostics;
    const schedulerLayer = Layer.succeed(Scheduler.Scheduler, new Scheduler.MixedScheduler('sync'));
    const baseLayer = AgentSessionRuntime.layer({
      lodySessionId: options.lodySessionId,
      diagnostics: options.diagnostics,
    }).pipe(Layer.provideMerge(schedulerLayer));
    this.managed = ManagedRuntime.make(
      options.extraLayer ? baseLayer.pipe(Layer.provideMerge(options.extraLayer)) : baseLayer
    );
  }

  private assertNotDisposed(operationName: string): void {
    if (this.disposed) {
      throw new AgentRuntimeClosedError({
        sessionId: this.lodySessionId,
        operationName,
      });
    }
  }

  /** Run a Promise-producing wire call under the runtime's Effect `Clock` timeout & warning loop. */
  async runBounded<T>(
    thunk: (signal: AbortSignal) => Promise<T>,
    operationName: string,
    timeoutMs: number,
    warningIntervalMs = 10_000
  ): Promise<T> {
    this.assertNotDisposed(operationName);
    const program = withBoundedAgentOperation(
      Effect.tryPromise({
        try: (signal) => Promise.resolve().then(() => thunk(signal)),
        catch: (cause) => cause,
      }),
      {
        sessionId: this.lodySessionId,
        operationName,
        timeoutMs,
        warningIntervalMs,
        diagnostics: this.diagnostics,
      }
    );
    const exit = await this.managed.runPromiseExit(program);
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    const squashed = Cause.squash(exit.cause);
    if (squashed instanceof AgentOperationTimeoutError) {
      throw new AcpTimeoutError(squashed.operationName, squashed.timeoutMs, squashed.sessionId);
    }
    throw squashed;
  }

  /** Run an unbounded Promise-producing call with Effect `Clock` periodic slow-operation warnings. */
  async runSlowWarning<T>(
    thunk: (signal: AbortSignal) => Promise<T>,
    operationName: string,
    warningIntervalMs = 60_000
  ): Promise<T> {
    this.assertNotDisposed(operationName);
    const program = withSlowOperationWarning(
      Effect.tryPromise({
        try: (signal) => Promise.resolve().then(() => thunk(signal)),
        catch: (cause) => cause,
      }),
      {
        sessionId: this.lodySessionId,
        operationName,
        warningIntervalMs,
        diagnostics: this.diagnostics,
      }
    );
    const exit = await this.managed.runPromiseExit(program);
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    throw Cause.squash(exit.cause);
  }

  /** Run a Promise-producing wire call with Effect `Clock` linear transport-error backoff. */
  async runTransportRetry<T>(
    thunk: (signal: AbortSignal) => Promise<T>,
    operationName: string,
    maxRetries = 2
  ): Promise<T | undefined> {
    this.assertNotDisposed(operationName);
    const program = withAgentTransportRetry(
      Effect.tryPromise({
        try: (signal) => Promise.resolve().then(() => thunk(signal)),
        catch: (cause) => cause,
      }),
      {
        sessionId: this.lodySessionId,
        operationName,
        maxRetries,
        diagnostics: this.diagnostics,
      }
    );
    return await this.managed.runPromise(program);
  }

  /** Track a raw Promise execution (such as V1 `session/prompt`) in `lifecycleRef` for drain-on-shutdown. */
  async runRawExecution<T>(
    thunk: (signal: AbortSignal) => Promise<T>,
    operationName = 'trackRawExecution'
  ): Promise<T> {
    this.assertNotDisposed(operationName);
    const program = Effect.flatMap(AgentSessionRuntime, (rt) =>
      rt.trackRawExecution(
        Effect.tryPromise({
          try: (signal) => Promise.resolve().then(() => thunk(signal)),
          catch: (cause) => cause,
        })
      )
    );
    const exit = await this.managed.runPromiseExit(program);
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    throw Cause.squash(exit.cause);
  }

  async resetSessionStartup(): Promise<void> {
    if (this.disposed) return;
    await this.managed.runPromise(
      Effect.flatMap(AgentSessionRuntime, (rt) => rt.resetSessionStartup)
    );
  }

  setActiveWireSessionSync(wireSessionId: AgentWireSessionId, resetReplay = false): void {
    if (this.disposed) return;
    this.managed.runSync(
      Effect.flatMap(AgentSessionRuntime, (rt) =>
        rt.setActiveWireSession(wireSessionId, resetReplay)
      )
    );
  }

  getActivitySnapshotSync(): SessionActivitySnapshot {
    if (this.disposed || this.managed.cachedContext === undefined) {
      return INITIAL_SESSION_ACTIVITY_SNAPSHOT;
    }
    return this.managed.runSync(
      Effect.flatMap(AgentSessionRuntime, (rt) => SubscriptionRef.get(rt.activityRef))
    );
  }

  getChildActivitySnapshotsSync(): ReadonlyMap<AgentWireSessionId, SessionActivitySnapshot> {
    if (this.disposed || this.managed.cachedContext === undefined) {
      return EMPTY_CHILD_ACTIVITY_SNAPSHOTS;
    }
    return this.managed.runSync(
      Effect.flatMap(AgentSessionRuntime, (rt) => rt.getChildActivitySnapshots)
    );
  }

  async ingestEvents(
    events: readonly AgentDomainEvent[]
  ): Promise<readonly EntityStoreTransition[]> {
    if (this.disposed || events.length === 0) return [];
    return await this.managed.runPromise(
      Effect.flatMap(AgentSessionRuntime, (rt) =>
        Effect.forEach(events, (ev) => rt.ingestEvent(ev))
      )
    );
  }

  async recordSubmittedUserMessageId(
    wireSessionId: AgentWireSessionId,
    messageId: string
  ): Promise<void> {
    if (this.disposed || !messageId) return;
    await this.managed.runPromise(
      Effect.flatMap(AgentSessionRuntime, (rt) =>
        rt.recordSubmittedUserMessageId(wireSessionId, messageId)
      )
    );
  }

  async runUserMessageSubmission(
    wireSessionId: AgentWireSessionId,
    submit: (signal: AbortSignal) => Promise<SubmissionOutcome>,
    signal?: AbortSignal
  ): Promise<SubmissionOutcome> {
    this.assertNotDisposed('session/prompt');
    const program = Effect.flatMap(AgentSessionRuntime, (rt) =>
      rt.submitUserMessage({
        wireSessionId,
        submitEffect: Effect.tryPromise({
          try: (effSignal) => Promise.resolve().then(() => submit(effSignal)),
          catch: (cause) =>
            new AgentWireOperationError({
              operationName: 'session/prompt',
              cause,
            }),
        }),
      })
    );
    const exit = await this.managed.runPromiseExit(program, signal ? { signal } : undefined);
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    const squashed = Cause.squash(exit.cause);
    if (squashed instanceof AgentWireOperationError) {
      throw squashed.cause instanceof Error ? squashed.cause : squashed;
    }
    throw squashed;
  }

  async resolveSessionScope(wireSessionId: AgentWireSessionId): Promise<SessionScope> {
    if (this.disposed) {
      return rootSessionScope(wireSessionId);
    }
    return await this.managed.runPromise(
      Effect.flatMap(AgentSessionRuntime, (rt) => rt.resolveSessionScope(wireSessionId))
    );
  }

  isKnownSessionSync(wireSessionId: AgentWireSessionId): boolean {
    if (this.disposed) return false;
    return this.managed.runSync(
      Effect.flatMap(AgentSessionRuntime, (rt) => rt.isKnownSession(wireSessionId))
    );
  }

  async isChildSession(wireSessionId: AgentWireSessionId): Promise<boolean> {
    if (this.disposed) return false;
    return await this.managed.runPromise(
      Effect.flatMap(AgentSessionRuntime, (rt) => rt.isChildSession(wireSessionId))
    );
  }

  async markSubagentsDisconnected(): Promise<
    readonly Extract<EntityStoreTransition, { kind: 'subagent' }>[]
  > {
    if (this.disposed) return [];
    return await this.managed.runPromise(
      Effect.flatMap(AgentSessionRuntime, (rt) => rt.markSubagentsDisconnected)
    );
  }

  async resolveForkCursorId(
    wireSessionId: AgentWireSessionId,
    targetId: string
  ): Promise<string | undefined> {
    if (this.disposed) return undefined;
    return await this.managed.runPromise(
      Effect.flatMap(AgentSessionRuntime, (rt) => rt.resolveForkCursorId(wireSessionId, targetId))
    );
  }

  async withSteerBarrier<T>(thunk: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.assertNotDisposed('withSteerBarrier');
    const program = Effect.flatMap(AgentSessionRuntime, (rt) =>
      rt.withSteerBarrier(
        Effect.tryPromise({
          try: (signal) => Promise.resolve().then(() => thunk(signal)),
          catch: (cause) => cause,
        })
      )
    );
    const exit = await this.managed.runPromiseExit(program);
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    throw Cause.squash(exit.cause);
  }

  async awaitSteerBarrier(): Promise<void> {
    if (this.disposed) return;
    await this.managed.runPromise(
      Effect.flatMap(AgentSessionRuntime, (rt) => rt.awaitSteerBarrier)
    );
  }

  async runForegroundTurn(args: {
    readonly scope: RootSessionScope;
    readonly submit: (signal: AbortSignal) => Promise<SubmissionOutcome>;
    readonly onOutcome?: (outcome: SubmissionOutcome) => void;
    readonly signal?: AbortSignal;
  }): Promise<IdleSessionActivitySnapshot> {
    this.assertNotDisposed('session/prompt');
    const program = Effect.flatMap(AgentSessionRuntime, (rt) =>
      rt.submitForegroundTurn({
        scope: args.scope,
        submitEffect: Effect.tryPromise({
          try: (signal) => Promise.resolve().then(() => args.submit(signal)),
          catch: (cause) =>
            new AgentWireOperationError({
              operationName: 'session/prompt',
              cause,
            }),
        }),
        ...(args.onOutcome
          ? {
              onOutcome: (outcome) =>
                Effect.sync(() => {
                  args.onOutcome?.(outcome);
                }),
            }
          : {}),
      })
    );
    const exit = await this.managed.runPromiseExit(
      program,
      args.signal ? { signal: args.signal } : undefined
    );
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    const squashed = Cause.squash(exit.cause);
    if (squashed instanceof AgentTurnAbortedError) {
      throw squashed.cause instanceof Error ? squashed.cause : squashed;
    }
    if (squashed instanceof AgentWireOperationError) {
      throw squashed.cause instanceof Error ? squashed.cause : squashed;
    }
    throw squashed;
  }

  async abortActiveTurns(cause: unknown): Promise<void> {
    if (this.disposed) return;
    await this.managed.runPromise(
      Effect.flatMap(AgentSessionRuntime, (rt) => rt.abortActiveTurns(cause))
    );
  }

  async waitForAvailableCommands(
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<AcpCommandSummary[] | undefined> {
    if (this.disposed || signal?.aborted) {
      return await this.getAvailableCommands();
    }
    const exit = await this.managed.runPromiseExit(
      Effect.flatMap(AgentSessionRuntime, (rt) => rt.waitForAvailableCommands(timeoutMs)),
      signal ? { signal } : undefined
    );
    if (Exit.isSuccess(exit)) {
      return toCommandSummaries(exit.value);
    }
    return await this.getAvailableCommands();
  }

  async getAvailableCommands(): Promise<AcpCommandSummary[] | undefined> {
    if (this.disposed) return undefined;
    const cmds = await this.managed.runPromise(
      Effect.flatMap(AgentSessionRuntime, (rt) => rt.getAvailableCommands)
    );
    return toCommandSummaries(cmds);
  }

  shutdown(hooks?: RuntimeShutdownHooks): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = (async () => {
      try {
        await this.managed.runPromise(
          Effect.flatMap(AgentSessionRuntime, (rt) => rt.shutdown(hooks))
        );
      } finally {
        this.disposed = true;
        await this.managed.dispose();
      }
    })();
    return this.shutdownPromise;
  }
}
