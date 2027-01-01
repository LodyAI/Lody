import {
  createEd25519CodeCollabV3IdentityProofSigner,
  createPlainStreamsCodeCollabV3Transport,
  type PlainStreamsCodeCollabV3RpcClientLike,
} from '@lody/loro-streams-rpc';
import type { PlatformIdentity, SessionAccessPort, SessionAccessView } from '@lody/platform';
import type { MachineId } from '@lody/shared';
import {
  CodeCollabV3TrustedRemoteContextSchema,
  resolveSupportedCodeCollabV3StreamsCapabilities,
  type CodeCollabV3DiffReadRequest,
  type CodeCollabV3DiffRequest,
  type CodeCollabV3QueryRequest,
  type CodeCollabV3ReadRequest,
  type CodeCollabV3SaveRequest,
} from '@lody/shared/code-collab-v3';
import { acquireSessionAccessStore } from '@/lib/session-access-store';
import { jsonValueEqual } from '@/lib/json-value-equal';
import type { CodeCollabV3RemotePlaneAdapter } from './workspace-machine-rpc-facade';

export type StreamsReadAccess = {
  readonly session: PlatformIdentity['session'];
  readonly port: SessionAccessPort;
};

export async function issueStreamsRpcIdentity(
  tokenEndpoint: string,
  loginToken: string,
  input: { readonly workspaceId: string; readonly callerDeviceId: string; readonly popPublicKey: string },
  signal: AbortSignal
): Promise<unknown> {
  const url = new URL('/api/rpc/identity', tokenEndpoint);
  if (url.protocol !== 'https:' || signal.aborted) return null;
  const response = await fetch(url, {
    method: 'POST',
    signal,
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + loginToken },
    body: JSON.stringify(input),
  });
  if (response.status !== 200) return null;
  const result: unknown = await response.json();
  if (
    result &&
    typeof result === 'object' &&
    (('grantToken' in result && result.grantToken === loginToken) ||
      ('authGeneration' in result && result.authGeneration === loginToken))
  ) {
    return null;
  }
  return result;
}

export function createStreamsCodeCollabV3ReadAdapter(
  deps: StreamsReadAccess & {
    readonly accountId: string;
    readonly workspaceId: string;
    readonly tokenEndpoint: string;
    readonly signal: AbortSignal;
    readonly getClient: (machineId: MachineId) => Promise<PlainStreamsCodeCollabV3RpcClientLike>;
    readonly now: () => number;
  }
) {
  const listeners = new Set<() => void>();
  const targets = new Map<string, { view: SessionAccessView; epoch: number }>();
  // Once a machine advertises v3, only an authenticated owner advertisement
  // can restore it. A shared row or an absent field cannot restore legacy RPC.
  const withdrawn = new Set<string>();
  let sequence = 0;
  let loginEpoch = 0;
  let token: string | null = null;
  let active: ReturnType<typeof open> | undefined;
  const notify = () => {
    for (const listener of listeners) listener();
  };
  function invalidate() {
    loginEpoch = ++sequence;
    for (const id of targets.keys()) withdrawn.add(id);
    targets.clear();
    notify();
  }
  function retireLogin() {
    const retired = active;
    active = undefined;
    retired?.close();
    invalidate();
  }
  function setToken(next: string | null) {
    if (token === next || (deps.signal.aborted && next)) return;
    token = next;
    retireLogin();
  }
  function authenticated() {
    const session = deps.session.get();
    return session.status === 'authenticated' && session.user.id === deps.accountId;
  }
  function open(loginToken: string) {
    const life = new AbortController();
    const lease = acquireSessionAccessStore(deps.port, deps.accountId, deps.workspaceId);
    let status = lease.store.getSnapshot().listStatus;
    const changed = () => {
      if (life.signal.aborted) return;
      const { views, listStatus } = lease.store.getSnapshot();
      // An empty completed list must also wake legacy targets waiting for admission.
      if (listStatus === 'ready' && listStatus !== status) loginEpoch = ++sequence;
      status = listStatus;
      // A single-machine read in another panel cannot complete this list.
      if (status === 'pending') return;
      if (status === 'failed') {
        invalidate();
        return;
      }
      for (const [machineId, target] of targets) {
        if (!jsonValueEqual(views.get(machineId), target.view)) {
          withdrawn.add(machineId);
          targets.delete(machineId);
        }
      }
      for (const [machineId, view] of views) {
        // On ordinary listSessionAccess rows canManage is the authenticated
        // registration owner check. Neither SessionMeta nor MachineMeta proves it.
        if (
          view.canManage === true &&
          view.codeCollabV3StreamsContext !== undefined &&
          !targets.has(machineId)
        ) {
          withdrawn.delete(machineId);
          targets.set(machineId, { view, epoch: ++sequence });
        }
      }
      notify();
    };
    const unsubscribe = lease.store.subscribe(changed);
    if (status === 'failed') void lease.store.refresh();
    let generation: string | undefined;
    const signProof = createEd25519CodeCollabV3IdentityProofSigner({
      allowSave: true,
      workspaceId: deps.workspaceId,
      now: deps.now,
      signal: life.signal,
      onGeneration: (next) => {
        const renewed = generation !== undefined && generation !== next;
        generation = next;
        if (renewed) {
          for (const target of targets.values()) target.epoch = ++sequence;
          notify();
        }
      },
      issueIdentity: async (input, signal) =>
        authenticated()
          ? await issueStreamsRpcIdentity(deps.tokenEndpoint, loginToken, input, signal)
          : null,
    });
    return {
      signProof,
      listStatus: () => status,
      generation: () => generation,
      changed,
      close() {
        life.abort();
        unsubscribe();
        lease.release();
      },
    };
  }

  const unsubscribe = deps.session.subscribe(() => {
    const session = deps.session.get();
    if (authenticated()) {
      if (!active && token) invalidate();
      return;
    }
    // A temporary auth check can end with the exact same token. Retire its
    // signing material immediately, but keep the token dormant until verified.
    if (
      (session.status === 'loading' &&
        (!session.localAccountId || session.localAccountId === deps.accountId)) ||
      (session.status === 'unauthenticated' && session.uncertain)
    ) {
      if (active) retireLogin();
    } else setToken(null);
  });
  deps.signal.addEventListener(
    'abort',
    () => {
      unsubscribe();
      setToken(null);
      listeners.clear();
    },
    { once: true }
  );

  const access = {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isPending() {
      return !token || !authenticated() || active?.listStatus() === 'pending';
    },
    getEpoch(machineId: MachineId) {
      return targets.get(machineId)?.epoch ?? (withdrawn.has(machineId) ? -loginEpoch : loginEpoch);
    },
  };
  const resolve = (machineId: MachineId) => {
    const view = targets.get(machineId)?.view;
    if (!authenticated() || !token || !view?.canManage || view.machineId !== machineId) return null;
    const parsed = CodeCollabV3TrustedRemoteContextSchema.safeParse(
      view.codeCollabV3StreamsContext
    );
    if (!parsed.success) return null;
    const capabilities = resolveSupportedCodeCollabV3StreamsCapabilities(parsed.data.capabilities);
    if (!Object.keys(capabilities).length) return null;
    return { ...parsed.data, capabilities };
  };
  const adapter: CodeCollabV3RemotePlaneAdapter = {
    async getVerifiedContext({ plane, machineId }) {
      if (plane !== 'streams') return null;
      if (!active && token && authenticated() && !deps.signal.aborted) {
        active = open(token);
        active.changed();
      }
      if (access.isPending()) return null;
      if (active?.listStatus() === 'failed') return { status: 'error', code: 'unavailable' };
      const context = resolve(machineId);
      if (context) return { status: 'ok', ...context };
      if (targets.has(machineId)) return { status: 'error', code: 'unavailable' };
      return withdrawn.has(machineId) ? { status: 'error', code: 'permission_denied' } : null;
    },
    async sendRequest({ plane, machineId, method, params, options }) {
      const login = active;
      const target = targets.get(machineId);
      let signedGeneration: string | undefined;
      const ctx = resolve(machineId);
      const denied = { status: 'error', code: 'permission_denied' } as const;
      if (plane !== 'streams' || !login || !ctx || !target) return denied;
      const canSave = ctx.capabilities.codeCollabV3StreamsSave === 1;
      const write = method === 'code-collab/v3-save';
      if (write && !canSave) return denied;
      const targetEpoch = target.epoch;
      if (
        params.hostInstance !== ctx.hostInstance ||
        params.capabilityGeneration !== ctx.capabilityGeneration
      ) {
        return { status: 'error', code: 'context_mismatch' };
      }
      const isRevoked = () =>
        active !== login ||
        deps.signal.aborted ||
        !authenticated() ||
        targets.get(machineId) !== target ||
        (write && target.epoch !== targetEpoch) ||
        (signedGeneration !== undefined && signedGeneration !== login.generation());
      const client = await deps.getClient(machineId);
      if (isRevoked()) return denied;
      const transport = createPlainStreamsCodeCollabV3Transport({
        client,
        ownerSessionId: options?.ownerSessionId ?? params.sessionId,
        getTrustedRemoteContext: () => (isRevoked() ? null : ctx),
        isRevoked,
        allowSave: canSave,
        signProof: async (request) => {
          if (
            isRevoked() ||
            request.method !== method ||
            request.machineId !== machineId ||
            request.sessionId !== params.sessionId ||
            request.ownerSessionId !== (options?.ownerSessionId ?? params.sessionId)
          )
            return null;
          const proof = await login.signProof(request);
          signedGeneration = proof?.authGeneration;
          return isRevoked() ? null : proof;
        },
        defaultTimeoutMs: options?.timeoutMs,
      });
      switch (method) {
        case 'code-collab/v3-query':
          return transport.query(params as CodeCollabV3QueryRequest);
        case 'code-collab/v3-diff':
          return transport.diff(params as CodeCollabV3DiffRequest);
        case 'code-collab/v3-read':
          return transport.read(params as CodeCollabV3ReadRequest);
        case 'code-collab/v3-diff-read':
          return transport.diffRead(params as CodeCollabV3DiffReadRequest);
        case 'code-collab/v3-save':
          return transport.save(params as CodeCollabV3SaveRequest);
      }
    },
  };
  return { adapter, access, setToken };
}
