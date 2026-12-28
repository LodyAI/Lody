import { isPluginMachineRequest } from '@lody/shared/plugins/machine-rpc';
import { Clock, Deferred, Effect } from 'effect';
import { e2eeFeatureTarget, e2eeRpcPolicy, isE2eeReadQuery } from '@lody/shared/e2ee-rpc';
import type { makeE2eeRpcNative } from '@lody/loro-streams-rpc/e2ee-native';
import { makeEncryptedStreamsEnvelopeDelivery } from '@lody/loro-streams-rpc/e2ee-streams';
import type { LoroStreamsJsonStreamClient } from '@lody/loro-streams-rpc';
import type {
  LocalMachineRpcRequest,
  LocalMachineRpcResponse,
} from '@lody/shared/local-machine-rpc';
import type { AuthorizeEncryptedExecution } from './agent-execution';
import { RealtimeJournal, type RealtimeStartPermit } from './realtime-journal';
import type { EncryptedReplySink } from './realtime-rpc';
import type { makeCliE2eeExecutionAuthorization } from './execution-authorization';

/** Shared authorization wiring for Streams and sink-carrying Iroh receivers.
 * Resolve the actual session target on every check, including before publication. */
export function makeEncryptedFeatureAuthorization(options: {
  authorization: Pick<
    Effect.Success<ReturnType<typeof makeCliE2eeExecutionAuthorization>>,
    | 'authorizeOwnedExecution'
    | 'authorizeRead'
    | 'authorizeExecution'
    | 'authorizeSessionRead'
    | 'authoritySignal'
  >;
  executionAuthoritySignal: () => AbortSignal;
  resolveHistoryTarget?: (
    sessionId: string
  ) => Promise<{ rootSessionId: string; sessionOwnerUserId?: string; localProjectId?: string }>;
  /** Every local project a session's execution can reach, resolved on this machine. */
  resolveSessionExecutionScope?: (sessionId: string) => Promise<readonly string[]>;
  /** The verified signer's account and execution identity, from the ledger. */
  privateAccess?: (session: string, requester: string) => Effect.Effect<boolean, unknown>;
  requesterIdentity?: (
    requesterDevice: string
  ) => Effect.Effect<EncryptedFeatureRequester | undefined, unknown>;
}) {
  const { authorization, resolveHistoryTarget, resolveSessionExecutionScope } = options;
  return {
    /** Work on one session with the same sharing authority as sending to it: the owner,
     * or a member allowed on this machine and on every project the session reaches. */
    authorizeSessionExecution: Effect.fnUntraced(function* (
      workspaceId: string,
      requester: string,
      sessionId: string,
      boundProjectId?: string,
      requireFresh = false
    ) {
      if (
        sessionId.startsWith('ps1_') &&
        (!options.privateAccess || !(yield* options.privateAccess(sessionId, requester)))
      )
        return { _tag: 'Denied' as const, reason: 'not-authorized' as const };
      if (!resolveSessionExecutionScope)
        return { _tag: 'Denied' as const, reason: 'not-authorized' as const };
      const scope = yield* Effect.tryPromise({
        try: () => resolveSessionExecutionScope(sessionId),
        catch: (cause) => cause,
      });
      if (boundProjectId && !scope.includes(boundProjectId))
        return { _tag: 'Denied' as const, reason: 'e2ee_machine_not_shared' as const };
      const targets: readonly (string | undefined)[] = scope.length
        ? [...new Set(scope)]
        : [undefined];
      const fences: (() => boolean)[] = [];
      let owner = true;
      for (const target of targets) {
        const result = yield* authorization.authorizeExecution(
          workspaceId,
          requester,
          target,
          requireFresh
        );
        if (result._tag !== 'Authorized') return result;
        if (requireFresh && !result.isCurrent)
          return { _tag: 'Denied' as const, reason: 'not-authorized' as const };
        if (result.isCurrent) fences.push(result.isCurrent);
        if (result.principal !== 'owner') owner = false;
      }
      return {
        _tag: 'Authorized' as const,
        isCurrent: () => fences.every((current) => current()),
        ...(owner ? { principal: 'owner' as const } : {}),
      };
    }),
    ...(options.requesterIdentity ? { requesterIdentity: options.requesterIdentity } : {}),
    authorize: (workspaceId: string, requesterDevice: string) =>
      authorization.authorizeOwnedExecution(workspaceId, requesterDevice),
    authorizeProjectExecution: authorization.authorizeExecution,
    authorizePluginProject: (workspaceId: string, device: string, projectId?: string) =>
      authorization.authorizeExecution(workspaceId, device, projectId, true),
    authorizePluginOwner: (workspaceId: string, device: string) =>
      authorization.authorizeOwnedExecution(workspaceId, device, true),
    authorizeRead: authorization.authorizeRead,
    authorizeHistoryRead: Effect.fnUntraced(function* (
      workspaceId: string,
      requester: string,
      sessionId: string
    ) {
      if (!resolveHistoryTarget)
        return { _tag: 'Denied' as const, reason: 'not-authorized' as const };
      // An unknown, deleted or foreign Session is a denial, never an unanswered request.
      const target = yield* Effect.tryPromise({
        try: () => resolveHistoryTarget(sessionId),
        catch: (cause) => cause,
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (!target) return { _tag: 'Denied' as const, reason: 'not-authorized' as const };
      for (const id of [sessionId, target.rootSessionId]) {
        if (
          id.startsWith('ps1_') &&
          (!options.privateAccess || !(yield* options.privateAccess(id, requester)))
        )
          return { _tag: 'Denied' as const, reason: 'not-authorized' as const };
      }
      const editing = yield* authorization.authorizeExecution(
        workspaceId,
        requester,
        target.localProjectId
      );
      if (editing._tag === 'Authorized') return editing;
      return yield* authorization.authorizeSessionRead(
        workspaceId,
        requester,
        target.rootSessionId,
        target.sessionOwnerUserId
      );
    }),
    authoritySignal: () =>
      AbortSignal.any([options.executionAuthoritySignal(), authorization.authoritySignal]),
  };
}

/** A reply sink that owns its stream: `end` finishes it once no reply will follow. */
export type EncryptedFeatureReplySink = EncryptedReplySink & { end(): Promise<void> };

const attempt = <A>(body: () => A) => Effect.try({ try: body, catch: (cause) => cause });
/** Who signed a request, from the verified ledger; never from request parameters. */
export type EncryptedFeatureRequester = {
  personalDevice?: boolean;
  /** The signer's account, which a request's `requestedByUserId` must name. */
  accountId: string;
  /** The identity execution runs under: the machine owner's account or `e2ee-member:`. */
  executionUserId: string;
};
export type EncryptedFeatureContext = {
  requestId: string;
  requesterDevice: string;
  expiresAt: number;
  signal: AbortSignal;
  authority?: { isCurrent(): boolean; signal: AbortSignal };
  /** Only the ledger authorization decision may identify this machine's owner. */
  grantSignature?: string;
  /** True only when the verified ledger names the signer this machine's own membership.
   * Owner-only methods (`E2eeRpcPolicy.ownerOnly`) must gate on this, never on request fields. */
  machineOwner?: boolean;
  pluginMachineOwner?: boolean;
  pluginScope?: { projectId?: string; sessionId?: string };
  /** Set for Session and project work (`e2eeFeatureTarget`) after its scope authorization. */
  requester?: EncryptedFeatureRequester;
};
export type EncryptedFeatureHandler = (
  request: LocalMachineRpcRequest,
  context: EncryptedFeatureContext
) => Promise<LocalMachineRpcResponse>;

type PendingFeatureWrite = { permit: RealtimeStartPermit; frames: Uint8Array[] };
// Both transports borrow the same workspace journal. A live claim is not crash
// evidence; keep its completion signal and sealed retry frames across receivers.
const featureAdmission = new WeakMap<object, { reads: number; writes: number }>();
const featureWrites = new WeakMap<
  RealtimeJournal,
  {
    pending: Map<string, PendingFeatureWrite>;
    active: Map<string, Deferred.Deferred<void>>;
  }
>();

/** One codec and channel; pure reads use read authority/originals, effects use
 * write authority and their execution journal. Raw work keeps its own task until settlement. */
export const makeEncryptedFeatureReceiver = Effect.fnUntraced(function* (options: {
  workspaceId: string;
  genesis: string;
  machineId: string;
  native: ReturnType<typeof makeE2eeRpcNative>;
  journal: () => RealtimeJournal;
  authorize: AuthorizeEncryptedExecution;
  authorizeRead: AuthorizeEncryptedExecution;
  authorizePluginOwner?: AuthorizeEncryptedExecution;
  authorizePluginProject?: (
    workspaceId: string,
    device: string,
    projectId?: string
  ) => ReturnType<AuthorizeEncryptedExecution>;
  /** Storage-independent exact-session authority for `session-read` feature methods.
   * Other methods never borrow this revocable authority. */
  authorizeHistoryRead?: (
    workspaceId: string,
    requesterDevice: string,
    sessionId: string
  ) => ReturnType<AuthorizeEncryptedExecution>;
  /** Session work (`e2eeFeatureTarget` kind `session`): owner or shared member, per project. */
  authorizeSessionExecution?: (
    workspaceId: string,
    requesterDevice: string,
    sessionId: string,
    boundProjectId?: string,
    requireFresh?: boolean
  ) => ReturnType<AuthorizeEncryptedExecution>;
  authorizeProjectExecution?: (
    workspaceId: string,
    requesterDevice: string,
    localProjectId?: string
  ) => ReturnType<AuthorizeEncryptedExecution>;
  requesterIdentity?: (
    requesterDevice: string
  ) => Effect.Effect<EncryptedFeatureRequester | undefined, unknown>;
  authoritySignal?: () => AbortSignal;
  isOpen: () => boolean;
  handle: EncryptedFeatureHandler;
  /** Streams replies; absent for a receiver that only serves sink-carrying routes. */
  client?: LoroStreamsJsonStreamClient;
}) {
  const scope = yield* Effect.scope;
  const delivery = options.client ? makeEncryptedStreamsEnvelopeDelivery(options.client) : null;
  const admission = featureAdmission.get(options.native) ?? { reads: 0, writes: 0 };
  featureAdmission.set(options.native, admission);
  const reads = new Set<string>(),
    writes = new Set<string>();
  const receive = Effect.fnUntraced(function* (
    envelope: { id: string; frame: string },
    sink: EncryptedFeatureReplySink | undefined,
    state: { forked: boolean }
  ) {
    if (!options.isOpen()) return true;
    const opened = yield* options.native.openFeature(options.machineId, envelope.frame);
    if (opened === null) return false;
    if (!opened) return true;
    if (opened.requestId !== envelope.id)
      return yield* Effect.fail(new Error('e2ee_rpc_request_binding'));
    const read = isE2eeReadQuery(opened.input.request.method, opened.input.request.params);
    const active = read ? reads : writes;
    const lane = read ? 'reads' : 'writes';
    if (active.has(envelope.id) || admission[lane] >= 32) return true;
    admission[lane]++;
    active.add(envelope.id);
    const target = e2eeFeatureTarget(opened.input.request);
    const devicePreview =
      opened.input.request.method === 'ios-simulator/control' ||
      opened.input.request.method === 'android-emulator/control';
    const sharedWork = target.kind === 'session' || target.kind === 'project';
    const policy = e2eeRpcPolicy(opened.input.request.method);
    const ownerOnlyRead = read && policy?.ownerOnly === true;
    const ownerOnlyWrite = !read && policy?.ownerOnly === true;
    const refused = Effect.succeed({ _tag: 'Denied' as const, reason: 'not-authorized' as const });
    const plugin = isPluginMachineRequest(opened.input.request) ? opened.input.request : undefined;
    const invocation = plugin && 'scope' in plugin.params ? plugin.params : undefined;
    const authorize: AuthorizeEncryptedExecution =
      plugin && (invocation?.scope === 'machine' || plugin.method === 'plugin/control')
        ? (workspace, device) =>
            options.authorizePluginOwner?.(workspace, device) ??
            Effect.succeed({ _tag: 'Denied' as const, reason: 'not-authorized' as const })
        : plugin
          ? (workspace, device) => {
              const denied = Effect.succeed({
                _tag: 'Denied' as const,
                reason: 'not-authorized' as const,
              });
              if (invocation?.scope === 'session')
                return invocation.target.sessionId
                  ? (options.authorizeSessionExecution?.(
                      workspace,
                      device,
                      invocation.target.sessionId,
                      invocation.target.projectId,
                      true
                    ) ?? denied)
                  : denied;
              if (invocation && (!invocation.target.projectId || invocation.target.sessionId))
                return denied;
              return (
                options.authorizePluginProject?.(workspace, device, invocation?.target.projectId) ??
                denied
              );
            }
          : target.kind === 'session-read'
            ? (workspaceId, requesterDevice) =>
                options.authorizeHistoryRead?.(workspaceId, requesterDevice, target.sessionId) ??
                refused
            : target.kind === 'session'
              ? (workspaceId, requesterDevice) =>
                  options.authorizeSessionExecution?.(
                    workspaceId,
                    requesterDevice,
                    target.sessionId
                  ) ?? refused
              : target.kind === 'project'
                ? (workspaceId, requesterDevice) =>
                    options.authorizeProjectExecution?.(
                      workspaceId,
                      requesterDevice,
                      target.localProjectId
                    ) ?? refused
                : read
                  ? ownerOnlyRead
                    ? (workspaceId, requesterDevice) =>
                        options
                          .authorizeRead(workspaceId, requesterDevice)
                          .pipe(
                            Effect.map((result) =>
                              result._tag === 'Authorized' && result.principal === 'member'
                                ? ({ _tag: 'Denied', reason: 'e2ee_machine_not_owned' } as const)
                                : result
                            )
                          )
                    : options.authorizeRead
                  : options.authorize;
    let requester: EncryptedFeatureRequester | undefined;
    let machineOwner = false;
    let pluginMachineOwner = false;
    let pluginScope: EncryptedFeatureContext['pluginScope'];
    const invoke = (authority: { isCurrent(): boolean; signal: AbortSignal } | undefined) =>
      Effect.acquireUseRelease(
        Effect.sync(() => ({
          controller: new AbortController(),
          raw: undefined as Promise<LocalMachineRpcResponse> | undefined,
        })),
        (owner) => {
          const work = Effect.tryPromise({
            try: () => {
              if (
                devicePreview &&
                (!authority || authority.signal.aborted || !authority.isCurrent())
              )
                throw new Error('e2ee_feature_authority_withdrawn');
              return (owner.raw = options.handle(opened.input.request, {
                requestId: opened.requestId,
                requesterDevice: opened.requesterDevice,
                ...(plugin?.method === 'plugin/control' &&
                plugin.params.action === 'manage-workflow-grant'
                  ? { grantSignature: Buffer.from(opened.frame).toString('hex') }
                  : {}),
                expiresAt: opened.expiresAt,
                signal: owner.controller.signal,
                authority,
                machineOwner,
                ...(requester ? { requester } : {}),
                ...(plugin ? { pluginMachineOwner, pluginScope } : {}),
              }));
            },
            catch: (cause) => cause,
          });
          return read
            ? Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;
                return yield* work.pipe(
                  Effect.timeout(Math.min(45_000, Math.max(1, opened.expiresAt - now))),
                  Effect.catch(() =>
                    Effect.succeed({
                      ok: false,
                      code: 'e2ee_query_failed',
                      error: 'Query failed or exceeded its deadline.',
                    } as const)
                  )
                );
              })
            : work;
        },
        (owner) =>
          Effect.promise(async () => {
            owner.controller.abort();
            await owner.raw?.catch(() => undefined);
          })
      );
    const task = Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const authority = yield* authorize(options.workspaceId, opened.requesterDevice);
      const authoritySignal = options.authoritySignal?.();
      // Owner-only writes arrive Authorized for shared members: sharing granted machine
      // write, but the policy table, never the request, still refuses them like an
      // owner-only read.
      const ownerOnlyDenied =
        ownerOnlyWrite === true &&
        authority._tag === 'Authorized' &&
        authority.principal !== 'owner';
      if (
        (((sharedWork || plugin || ownerOnlyRead) &&
          authority._tag === 'Denied' &&
          (authority.reason === 'e2ee_machine_not_shared' ||
            ((plugin?.method === 'plugin/control' || ownerOnlyRead) &&
              authority.reason === 'e2ee_machine_not_owned'))) ||
          ownerOnlyDenied) &&
        options.isOpen() &&
        (yield* Clock.currentTimeMillis) < opened.expiresAt
      ) {
        // A verified member refused by the sharing policy (machine or project) or an
        // owner-only read gets a definite answer instead of waiting out its deadline.
        yield* options.native.retainFeatureRequest(options.machineId, opened);
        const ownerRefusal = ownerOnlyRead || ownerOnlyWrite;
        const refusal = yield* options.native.sealFeatureResult(options.machineId, opened, {
          ok: false,
          code: ownerRefusal
            ? 'e2ee_machine_not_owned'
            : plugin?.method === 'plugin/control'
              ? 'forbidden'
              : 'e2ee_machine_not_shared',
          error:
            ownerRefusal || plugin?.method === 'plugin/control'
              ? 'Machine owner required'
              : 'This machine or one of its projects is not shared with you.',
        });
        yield* options.native.verifyFeatureRequest(opened);
        if (!sink && !delivery) return yield* Effect.fail(new Error('e2ee_rpc_unavailable'));
        const stream = options.native.responseStream(opened);
        if (!sink) yield* delivery!.ensure(stream);
        for (const frame of refusal) {
          if (!options.isOpen() || (yield* Clock.currentTimeMillis) >= opened.expiresAt)
            return yield* Effect.void;
          yield* sink
            ? Effect.tryPromise({
                try: () => sink.deliver(opened.requestId, frame),
                catch: (cause) => cause,
              })
            : delivery!.deliver(stream, {
                id: opened.requestId,
                frame: Buffer.from(frame).toString('hex'),
              });
        }
        return yield* Effect.void;
      }
      if (
        authority._tag !== 'Authorized' ||
        ((plugin ||
          devicePreview ||
          opened.input.request.method === 'machine/acp-interaction' ||
          opened.input.request.method === 'machine/agent-config' ||
          target.kind === 'session-read') &&
          (!authority.isCurrent ||
            !authoritySignal ||
            authoritySignal.aborted ||
            !authority.isCurrent())) ||
        !options.isOpen() ||
        (yield* Clock.currentTimeMillis) >= opened.expiresAt
      )
        return yield* Effect.void;
      const admittedAuthority =
        authority.isCurrent && authoritySignal
          ? { isCurrent: authority.isCurrent, signal: authoritySignal }
          : undefined;
      const currentAdmission = () =>
        !admittedAuthority || (!admittedAuthority.signal.aborted && admittedAuthority.isCurrent());
      machineOwner = authority.principal === 'owner';
      if (plugin) {
        pluginMachineOwner = machineOwner;
        if (invocation)
          pluginScope = {
            projectId: invocation.scope !== 'machine' ? invocation.target.projectId : undefined,
            sessionId: invocation.scope === 'session' ? invocation.target.sessionId : undefined,
          };
      }
      if (sharedWork || plugin) {
        // Execution identity comes from the verified signer, never from the request.
        requester = options.requesterIdentity
          ? yield* options.requesterIdentity(opened.requesterDevice)
          : undefined;
        if (!requester) return yield* Effect.void;
      }
      yield* options.native.retainFeatureRequest(options.machineId, opened);
      let frames: Uint8Array[];
      if (read) {
        frames = yield* options.native.readFeatureResponse(opened);
        if (!frames.length)
          frames = yield* options.native.sealFeatureResult(
            options.machineId,
            opened,
            yield* invoke(admittedAuthority)
          );
      } else {
        const journal = yield* attempt(options.journal);
        const request = {
          genesis: options.genesis,
          workspaceId: options.workspaceId,
          targetMachineId: options.machineId,
          requestId: opened.requestId,
          requester: opened.requesterDevice,
          expiresAt: opened.expiresAt,
          frame: Uint8Array.from(opened.frame),
        };
        let shared = featureWrites.get(journal);
        if (!shared) {
          shared = { pending: new Map(), active: new Map() };
          featureWrites.set(journal, shared);
        }
        const { pending, active } = shared;
        const writeKey = JSON.stringify([
          options.genesis,
          options.workspaceId,
          options.machineId,
          opened.requestId,
        ]);
        const uncertain = () =>
          options.native.sealFeatureResult(options.machineId, opened, {
            ok: false,
            code: 'e2ee_outcome_uncertain',
            error:
              'Previous execution of this request was interrupted before completion and will not be replayed automatically.',
          });
        const response = yield* Effect.acquireUseRelease(
          attempt(() => {
            // Validate exact retry bytes and publish ownership without a yield
            // between the durable claim and the process-local completion signal.
            const retained = journal.receive(request);
            const running = active.get(writeKey);
            if (running) return { kind: 'join' as const, done: running };
            if (retained.state === 'completed') return { kind: 'completed' as const };
            const owned = pending.get(writeKey);
            if (!owned && retained.state === 'uncertain') return { kind: 'uncertain' as const };
            if (active.size >= 32 || (!owned && pending.size >= 32))
              return { kind: 'busy' as const };
            const claim = owned ? undefined : journal.claim(request);
            if (!owned && claim?.state !== 'claimed')
              return {
                kind:
                  claim?.state === 'existing' && claim.record.state === 'uncertain'
                    ? ('uncertain' as const)
                    : ('busy' as const),
              };
            const done = Deferred.makeUnsafe<void>();
            active.set(writeKey, done);
            return {
              kind: 'owner' as const,
              done,
              owned,
              permit: owned?.permit ?? (claim?.state === 'claimed' ? claim.permit : undefined),
            };
          }),
          (admission) =>
            Effect.gen(function* () {
              if (admission.kind === 'busy') return undefined;
              if (admission.kind === 'uncertain') return yield* uncertain();
              if (admission.kind === 'join') {
                const completed = yield* Deferred.await(admission.done).pipe(
                  Effect.as(true),
                  Effect.timeout(Math.max(1, opened.expiresAt - (yield* Clock.currentTimeMillis))),
                  Effect.catch(() => Effect.succeed(false))
                );
                if (!completed) return undefined;
              }
              if (admission.kind === 'owner') {
                if (!options.isOpen() || !admission.permit) return undefined;
                const owned = admission.owned ?? {
                  permit: admission.permit,
                  frames: yield* options.native.sealFeatureResult(
                    options.machineId,
                    opened,
                    yield* invoke(admittedAuthority)
                  ),
                };
                pending.set(writeKey, owned);
                for (const [index, frame] of owned.frames.entries())
                  yield* attempt(() => journal.retainResponse(owned.permit, { index, frame }));
                yield* attempt(() =>
                  journal.finish(owned.permit, Uint8Array.of(owned.frames.length))
                );
                pending.delete(writeKey);
              }
              const complete = yield* attempt(() => journal.receive(request));
              if (complete.state !== 'completed') {
                // A failed persistence attempt retains sealed originals for retry.
                // Only a settled owner without those frames has an unknown outcome.
                return pending.has(writeKey) ? undefined : yield* uncertain();
              }
              const count = complete.outcome[0];
              if (!count || count > 128)
                return yield* Effect.fail(new Error('e2ee_feature_response_missing'));
              const frames: Uint8Array[] = [];
              for (let index = 0; index < count; index++) {
                const frame = yield* attempt(() => journal.readResponse(request, index));
                if (!frame) return yield* Effect.fail(new Error('e2ee_feature_response_missing'));
                frames.push(frame);
              }
              return frames;
            }),
          (admission) =>
            Effect.sync(() => {
              if (admission.kind !== 'owner') return;
              active.delete(writeKey);
              Deferred.doneUnsafe(admission.done, Effect.void);
            })
        );
        if (!response) return yield* Effect.void;
        frames = response;
      }
      const current = yield* authorize(options.workspaceId, opened.requesterDevice);
      if (
        current._tag !== 'Authorized' ||
        !currentAdmission() ||
        !options.isOpen() ||
        (yield* Clock.currentTimeMillis) >= opened.expiresAt
      )
        return yield* Effect.void;
      yield* options.native.verifyFeatureRequest(opened);
      if (!sink && !delivery) return yield* Effect.fail(new Error('e2ee_rpc_unavailable'));
      const stream = options.native.responseStream(opened);
      if (!sink) yield* delivery!.ensure(stream);
      for (const frame of frames) {
        // Metadata can change without a ledger/policy revision (for example an
        // assigned owner transfer). Re-resolve actual target access after stream I/O.
        const latest =
          target.kind === 'session-read'
            ? yield* authorize(options.workspaceId, opened.requesterDevice)
            : current;
        if (
          latest._tag !== 'Authorized' ||
          (latest.isCurrent && !latest.isCurrent()) ||
          !options.isOpen() ||
          !currentAdmission() ||
          (yield* Clock.currentTimeMillis) >= opened.expiresAt
        )
          return yield* Effect.void;
        const admit = () => {
          if (
            !options.isOpen() ||
            !currentAdmission() ||
            (latest.isCurrent && !latest.isCurrent()) ||
            clock.currentTimeMillisUnsafe() >= opened.expiresAt
          )
            throw new Error('e2ee_history_authority_withdrawn');
        };
        yield* sink
          ? Effect.tryPromise({
              try: async () => {
                admit();
                await sink.deliver(opened.requestId, frame);
              },
              catch: (cause) => cause,
            })
          : delivery!.deliver(
              stream,
              { id: opened.requestId, frame: Buffer.from(frame).toString('hex') },
              admit
            );
      }
      return yield* Effect.void;
    }).pipe(
      Effect.catch(() => Effect.void),
      Effect.ensuring(
        Effect.sync(() => {
          active.delete(envelope.id);
          admission[lane]--;
        }).pipe(
          Effect.andThen(
            sink ? Effect.promise(() => sink.end().catch(() => undefined)) : Effect.void
          )
        )
      )
    );
    state.forked = true;
    yield* Effect.forkIn(task, scope);
    return true;
  });
  // A claimed request's sink is always finished: by the forked task, or here when
  // it ends without one (duplicate, refused or failed early). `false` hands the
  // still-open sink back to the caller for the dispatch receiver.
  return (envelope: { id: string; frame: string }, sink?: EncryptedFeatureReplySink) => {
    const state = { forked: false };
    return receive(envelope, sink, state).pipe(
      Effect.onExit((exit) =>
        sink && !state.forked && !(exit._tag === 'Success' && exit.value === false)
          ? Effect.promise(() => sink.end().catch(() => undefined))
          : Effect.void
      )
    );
  };
});
