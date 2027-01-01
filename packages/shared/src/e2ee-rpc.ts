import { isPluginMachineRequest } from './plugins/machine-rpc';
/** Narrow dispatch intent; the target validates inputConfig with its existing turn codec. */
export type E2eeDispatchInput = {
  sessionId: string;
  userTurnId: string;
  userId: string;
  timestamp: string;
  inputConfig: unknown;
};
/** Public original ciphertext receipt. No key or execution authority crosses the host boundary. */
export type E2eePreparedDispatch = {
  requestId: string;
  targetMachineId: string;
  frameHex: string;
  /** Feature requests only: ordered, individually signed chunks of one original. */
  frames?: string[];
  /** Ed25519 transport key used by authorization and interaction bindings. */
  requesterDevice: string;
  /** Verified content-frame signer (ledger device ID) for Streams replies. */
  requesterDeviceId: string;
  expiresAt: number;
  /** Dispatch only: the signed execution intent the caller stores with the turn or queue
   * item in the same commit (`e2ee-execution-intent.ts`). */
  e2eeIntent?: string;
};
/** Delivery receipt only. Actual execution remains behind the shared agent-start claim. */
export type E2eeDispatchAck = {
  type: 'session/dispatch-turn_response';
  sessionId: string;
  userTurnId: string;
  accepted: boolean;
  disposition: 'accepted' | 'duplicate' | 'already-terminal' | 'not-owned' | 'error';
};

import { z } from 'zod';
import { LocalMachineRpcRequestSchema, type LocalMachineRpcRequest } from './local-machine-rpc';

/** Same-machine IPC only: never admitted on the encrypted feature channel. Dispatch has
 * its own signed channel. */
type E2eeLocalOnlyMethod =
  | 'ios-simulator/agent-control'
  | 'android-emulator/agent-control'
  | 'mcp/list-tools'
  | 'mcp/authentication'
  | 'session/call-tool'
  | 'session/get-active-invocation-context'
  | 'file/resolve-local'
  | 'session/dispatch-turn'
  | 'session/preview-endpoint-acquire'
  | 'session/preview-endpoint-release'
  | 'code-collab/v3-context';
export type E2eeAdmittedMethod = Exclude<LocalMachineRpcRequest['method'], E2eeLocalOnlyMethod>;
/**
 * `read` needs no execution journal; `write` claims one. Scope decides who may sign
 * ([contract](AGENTS.md#encrypted-feature-rpc)). `remoteControl` needs the target's
 * `e2eeRemoteControl` capability.
 */
export type E2eeRpcPolicy = {
  readonly lane: 'read' | 'write';
  readonly scope: 'machine' | 'session-read' | 'session' | 'project';
  readonly remoteControl?: true;
  /**
   * Machine owner's own membership only — Sorbet stores and host settings are
   * the owner's: a shared member never reads its credential catalog or rewrites
   * its host defaults, whatever the lane.
   */
  readonly ownerOnly?: true;
};
const machineRead = { lane: 'read', scope: 'machine' } as const;
const machineWrite = { lane: 'write', scope: 'machine' } as const;
const sessionRead = { lane: 'read', scope: 'session-read' } as const;
const projectRead = { lane: 'read', scope: 'project' } as const;
const sessionControl = { lane: 'write', scope: 'session', remoteControl: true } as const;
/** E2EE authorization table for all 5 Code Collab v3 remote methods (spec §3). */
export const CODE_COLLAB_V3_E2EE_METHOD_POLICIES = {
  'code-collab/v3-query': machineRead,
  'code-collab/v3-read': machineRead,
  'code-collab/v3-diff': sessionRead,
  'code-collab/v3-diff-read': sessionRead,
  'code-collab/v3-save': machineWrite,
} as const satisfies Record<CodeCollabV3E2eeMethod, E2eeRpcPolicy>;

export const E2EE_RPC_POLICIES = {
  ...CODE_COLLAB_V3_E2EE_METHOD_POLICIES,
  'plugin/control': machineWrite,
  'plugin/catalog': machineWrite,
  'plugin/session-create': machineWrite,
  'plugin/query': machineWrite,
  'plugin/mutate': machineWrite,
  'plugin/attachment-search': machineWrite,
  'plugin/attachment-resolve': machineWrite,
  'session/live-status': sessionRead,
  'session/list-interactions': sessionRead,
  'session/respond-interaction': sessionControl,
  'code-collab/open-diff-manifest': sessionRead,
  'code-collab/read-blob': sessionRead,
  'machine/status': machineRead,
  'machine/ping': machineRead,
  'machine/resolve-fork-claim': machineRead,
  'machine/list-fork-conflicts': { ...machineRead, ownerOnly: true },
  'machine/acp-binary-status': machineRead,
  'file/preview': machineRead,
  'file/download-chunk': machineRead,
  'file/list-dir': { ...machineRead, remoteControl: true },
  'code-collab/open-text': machineRead,
  'code-collab/refresh-text': machineRead,
  'code-collab/search-files': machineRead,
  'code-collab/list-dir': machineRead,
  'code-collab/check-paths': machineRead,
  'code-collab/lsp-definition': machineRead,
  'code-collab/lsp-references': machineRead,
  'local-project/list-branches': projectRead,
  'local-project/git-state': { ...projectRead, remoteControl: true },
  'project/probe-local-member': { ...projectRead, remoteControl: true },
  'session/fork': { lane: 'write', scope: 'session' },
  'session/generate-title': { lane: 'write', scope: 'session' },
  'session/cancel': sessionControl,
  'session/terminate': sessionControl,
  'session/steer': sessionControl,
  'session/goal': sessionControl,
  'session/withdraw-input': sessionControl,
  'session/edit-and-resend': machineWrite,
  'ios-simulator/control': { ...machineWrite, remoteControl: true },
  'android-emulator/control': { ...machineWrite, remoteControl: true },
  'session/preview-create': { lane: 'write', scope: 'session' },
  'session/preview-revoke': { lane: 'write', scope: 'session' },
  'session/preview-status': { lane: 'write', scope: 'session' },
  'machine/acp-interaction': machineWrite,
  'machine/agent-config': machineWrite,
  'sorbet/credentials-list': { ...machineWrite, ownerOnly: true },
  'sorbet/credentials-logout': { ...machineWrite, ownerOnly: true },
  'sorbet/providers-list': { ...machineWrite, ownerOnly: true },
  'sorbet/providers-create': { ...machineWrite, ownerOnly: true },
  'sorbet/providers-update': { ...machineWrite, ownerOnly: true },
  'sorbet/providers-delete': { ...machineWrite, ownerOnly: true },
  'sorbet/providers-refresh': { ...machineWrite, ownerOnly: true },
  'sorbet/models-list': { ...machineWrite, ownerOnly: true },
  'sorbet/provider-endpoints-list': { ...machineWrite, ownerOnly: true },
  'sorbet/provider-endpoints-set': { ...machineWrite, ownerOnly: true },
  'sorbet/provider-endpoints-reset': { ...machineWrite, ownerOnly: true },
  'sorbet/provider-accounts-list': { ...machineWrite, ownerOnly: true },
  'sorbet/provider-accounts-create': { ...machineWrite, ownerOnly: true },
  'sorbet/provider-accounts-update': { ...machineWrite, ownerOnly: true },
  'sorbet/provider-accounts-delete': { ...machineWrite, ownerOnly: true },
  'sorbet/local-providers-probe': { ...machineWrite, ownerOnly: true },
  'sorbet/host-settings-get': { ...machineWrite, ownerOnly: true },
  'sorbet/host-settings-update': { ...machineWrite, ownerOnly: true },
  'sorbet/plugins-scan': { ...machineWrite, ownerOnly: true },
  'sorbet/plugins-config-get': { ...machineWrite, ownerOnly: true },
  'sorbet/plugins-config-update': { ...machineWrite, ownerOnly: true },
  'sorbet/plugins-entry-configure': { ...machineWrite, ownerOnly: true },
  'code-collab/get-file-index': machineWrite,
  'code-collab/save-text': machineWrite,
  'code-collab/open-current-diff': machineWrite,
  'code-collab/open-all-changes-diff': machineWrite,
  'code-collab/open-turn-diff': machineWrite,
  'code-collab/init-directory': machineWrite,
  'local-project/control': { ...machineWrite, remoteControl: true },
  'machine/memory': { ...machineWrite, remoteControl: true },
  'machine/memory-repo': { ...machineWrite, remoteControl: true, ownerOnly: true },
  'machine/git-host-control': { ...machineWrite, remoteControl: true },
  'machine/bot-triggers': { ...machineWrite, remoteControl: true, ownerOnly: true },
  'machine/pi-extensions': { ...machineWrite, remoteControl: true },
  'machine/acp-binary-install': { ...machineWrite, remoteControl: true },
  'machine/provider-rate-limits-refresh': { ...machineWrite, remoteControl: true },
} as const satisfies { readonly [M in E2eeAdmittedMethod]: E2eeRpcPolicy };

export const e2eeRpcPolicy = (method: string): E2eeRpcPolicy | undefined =>
  Object.hasOwn(E2EE_RPC_POLICIES, method)
    ? E2EE_RPC_POLICIES[method as E2eeAdmittedMethod]
    : undefined;
export const isE2eeFeatureMethod = (method: string): boolean => !!e2eeRpcPolicy(method);
export const isE2eeRemoteControlMethod = (method: string): boolean =>
  e2eeRpcPolicy(method)?.remoteControl === true;
export const isE2eeProjectScopedMethod = (method: string): boolean =>
  e2eeRpcPolicy(method)?.scope === 'project';

export type E2eeFeatureTarget =
  | { kind: 'machine' }
  | { kind: 'session-read' | 'session'; sessionId: string }
  | { kind: 'project'; localProjectId: string };
export const isE2eeSharedPluginRequest = (request: LocalMachineRpcRequest): boolean =>
  isPluginMachineRequest(request) &&
  request.method !== 'plugin/control' &&
  (!('scope' in request.params) || request.params.scope !== 'machine');

export function e2eeFeatureTarget(request: LocalMachineRpcRequest): E2eeFeatureTarget {
  const scope = e2eeRpcPolicy(request.method)?.scope ?? 'machine';
  const params: object = request.params;
  if (scope === 'project' && 'localProjectId' in params)
    return { kind: 'project', localProjectId: String(params.localProjectId) };
  if (scope === 'session' || scope === 'session-read') {
    const sessionId =
      'sourceSessionId' in params
        ? params.sourceSessionId
        : 'sessionId' in params
          ? params.sessionId
          : undefined;
    if (typeof sessionId === 'string') return { kind: scope, sessionId };
  }
  return { kind: 'machine' };
}
const V3_LIST_COMMON_KEYS = new Set([
  'sessionId',
  'rootId',
  'hostInstance',
  'capabilityGeneration',
  'limit',
  'cursor',
  'ifRevision',
]);

export function isE2eeV3ListQuery(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  const extraKey =
    record.kind === 'dir'
      ? 'path'
      : record.kind === 'search'
        ? 'q'
        : record.kind === 'check'
          ? 'paths'
          : null;
  if (!extraKey) return false;
  for (const key of Object.keys(record)) {
    if (key !== 'kind' && key !== extraKey && !V3_LIST_COMMON_KEYS.has(key)) return false;
  }
  return true;
}

export function isE2eeV3ListDiff(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'source' && !V3_LIST_COMMON_KEYS.has(key)) return false;
  }
  return true;
}

export const E2eeFeatureInputSchema = z
  .object({
    requestId: z.string().regex(/^[0-9a-f]{32}$/),
    request: LocalMachineRpcRequestSchema.refine((request) => isE2eeFeatureMethod(request.method)),
  })
  .strict();
export type E2eeFeatureInput = { requestId: string; request: LocalMachineRpcRequest };

export type E2eeReadQueryMethod = {
  [M in E2eeAdmittedMethod]: (typeof E2EE_RPC_POLICIES)[M]['lane'] extends 'read' ? M : never;
}[E2eeAdmittedMethod];
/** Closed set of reads with no machine writes or execution claims. */
export const E2EE_READ_QUERY_METHODS = (
  Object.keys(E2EE_RPC_POLICIES) as E2eeAdmittedMethod[]
).filter((method) => E2EE_RPC_POLICIES[method].lane === 'read') as readonly E2eeReadQueryMethod[];
/** In-process ordinary-method adapter intent, never an encrypted wire payload. */
export type E2eeQueryInput = { queryId: string; method: E2eeReadQueryMethod; params: unknown };
/** Encrypted method outcome; raw host exceptions never cross this boundary. */
export type E2eeQueryResult =
  | { result: unknown; error?: never }
  | { error: { code: string; message: string; data?: unknown }; result?: never };

export function isE2eeReadQuery(method: string, _params: unknown): method is E2eeReadQueryMethod {
  return e2eeRpcPolicy(method)?.lane === 'read';
}

/**
 * Closed set of Code Collab v3 methods carried over E2EE Feature RPC (spec §2, §3, §6).
 * Reads and saves share the single-frame budget.
 * `code-collab/v3-context` is strictly local-only and never appears here.
 */
export const CODE_COLLAB_V3_E2EE_METHODS = [
  'code-collab/v3-query',
  'code-collab/v3-read',
  'code-collab/v3-diff',
  'code-collab/v3-diff-read',
  'code-collab/v3-save',
] as const;
export type CodeCollabV3E2eeMethod = (typeof CODE_COLLAB_V3_E2EE_METHODS)[number];

export function isCodeCollabV3E2eeMethod(method: string): method is CodeCollabV3E2eeMethod {
  return (CODE_COLLAB_V3_E2EE_METHODS as readonly string[]).includes(method);
}

/** E2EE plane capability keys (spec §6). Exact version `1` required; never inferred from CLI version. */
export const CODE_COLLAB_V3_E2EE_CAPABILITIES = {
  browse: 'codeCollabV3E2eeBrowse',
  diffList: 'codeCollabV3E2eeDiffList',
  files: 'codeCollabV3E2eeFiles',
  diff: 'codeCollabV3E2eeDiff',
  save: 'codeCollabV3E2eeSave',
} as const;
export type CodeCollabV3E2eeCapabilityKey =
  (typeof CODE_COLLAB_V3_E2EE_CAPABILITIES)[keyof typeof CODE_COLLAB_V3_E2EE_CAPABILITIES];

/** Exact E2EE Feature RPC single-chunk/single-terminal-frame budget constants (spec §2). */
export const E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES = 262_144;
/** Compact `{id,frame}` JSON with a 32-hex id and empty frame: `{"id":"<32hex>","frame":""}` = 52 bytes. */
export const E2EE_CODE_COLLAB_V3_STREAMS_ENVELOPE_OVERHEAD_BYTES = 52;
/** Largest sealed content-v1 frame whose hex `{id,frame}` envelope fits in 262,144 UTF-8 bytes. */
export const E2EE_CODE_COLLAB_V3_MAX_SEALED_FRAME_BYTES = 131_046;
/** Content-v1 frame overhead: 39-byte prefix + 24-byte nonce + 16-byte AEAD tag + 96-byte P-384 sig. */
export const E2EE_CODE_COLLAB_V3_CONTENT_FRAME_OVERHEAD_BYTES = 175;
/** Purpose-8 RPC request header without method string: 1 + 16 + 8 + 2 + 4 = 31 bytes. */
export const E2EE_CODE_COLLAB_V3_REQUEST_HEADER_BASE_BYTES = 31;
/** Purpose-9 RPC response header: 1 + 16 + 32 + 1 + 4 + 4 = 58 bytes. */
export const E2EE_CODE_COLLAB_V3_RESPONSE_HEADER_BYTES = 58;
/** Feature part/page framing header: 4-byte index/totalPages + 4-byte count/totalBytes = 8 bytes. */
export const E2EE_CODE_COLLAB_V3_PART_HEADER_BYTES = 8;
/** Exact `{"ok":true,"result":}` outer LocalMachineRpcResponse wrapper bytes. */
export const E2EE_CODE_COLLAB_V3_OUTCOME_OK_OVERHEAD_BYTES = 21;
/** Maximum UTF-8 JSON bytes of `LocalMachineRpcResponse` fitting in one E2EE v3 response envelope. */
export const E2EE_CODE_COLLAB_V3_MAX_RESPONSE_OUTCOME_BYTES =
  E2EE_CODE_COLLAB_V3_MAX_SEALED_FRAME_BYTES -
  E2EE_CODE_COLLAB_V3_CONTENT_FRAME_OVERHEAD_BYTES -
  E2EE_CODE_COLLAB_V3_RESPONSE_HEADER_BYTES -
  E2EE_CODE_COLLAB_V3_PART_HEADER_BYTES;
/** Maximum UTF-8 JSON bytes of a v3 result object inside `{"ok":true,"result":...}` on E2EE. */
export const E2EE_CODE_COLLAB_V3_MAX_RESPONSE_RESULT_BYTES =
  E2EE_CODE_COLLAB_V3_MAX_RESPONSE_OUTCOME_BYTES - E2EE_CODE_COLLAB_V3_OUTCOME_OK_OVERHEAD_BYTES;

/** Exact UTF-8 bytes of compact `{"id":"<32hex>","frame":"<hex>"}` for a sealed frame byte length. */
export function e2eeCodeCollabV3SealedEnvelopeBytes(sealedFrameBytes: number): number {
  return E2EE_CODE_COLLAB_V3_STREAMS_ENVELOPE_OVERHEAD_BYTES + 2 * sealedFrameBytes;
}

/** Exact maximum UTF-8 JSON bytes of `E2eeFeatureInput` for a single-chunk E2EE v3 request. */
export function e2eeCodeCollabV3MaxRequestInputBytes(method: string): number {
  return (
    E2EE_CODE_COLLAB_V3_MAX_SEALED_FRAME_BYTES -
    E2EE_CODE_COLLAB_V3_CONTENT_FRAME_OVERHEAD_BYTES -
    E2EE_CODE_COLLAB_V3_REQUEST_HEADER_BASE_BYTES -
    method.length -
    E2EE_CODE_COLLAB_V3_PART_HEADER_BYTES
  );
}

/** Exact final `{id,frame}` envelope UTF-8 bytes for a single-chunk E2EE v3 request. */
export function e2eeCodeCollabV3RequestEnvelopeBytes(
  method: string,
  inputJsonUtf8Bytes: number
): number {
  const sealedBytes =
    E2EE_CODE_COLLAB_V3_CONTENT_FRAME_OVERHEAD_BYTES +
    E2EE_CODE_COLLAB_V3_REQUEST_HEADER_BASE_BYTES +
    method.length +
    E2EE_CODE_COLLAB_V3_PART_HEADER_BYTES +
    inputJsonUtf8Bytes;
  return e2eeCodeCollabV3SealedEnvelopeBytes(sealedBytes);
}

/** Exact final `{id,frame}` envelope UTF-8 bytes for a single-terminal-frame E2EE v3 response. */
export function e2eeCodeCollabV3ResponseEnvelopeBytes(outcomeJsonUtf8Bytes: number): number {
  const sealedBytes =
    E2EE_CODE_COLLAB_V3_CONTENT_FRAME_OVERHEAD_BYTES +
    E2EE_CODE_COLLAB_V3_RESPONSE_HEADER_BYTES +
    E2EE_CODE_COLLAB_V3_PART_HEADER_BYTES +
    outcomeJsonUtf8Bytes;
  return e2eeCodeCollabV3SealedEnvelopeBytes(sealedBytes);
}

const E2EE_V3_FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const E2eeV3CapabilitiesMapSchema = z.preprocess(
  (value, ctx) => {
    if (value && typeof value === 'object') {
      for (const key of E2EE_V3_FORBIDDEN_KEYS) {
        if (Object.prototype.hasOwnProperty.call(value, key)) {
          ctx.addIssue({ code: 'custom', message: 'Reserved capability key is not allowed' });
          return z.NEVER;
        }
      }
    }
    return value;
  },
  z.record(
    z.string().regex(/^[\x21-\x7e]{1,256}$/u),
    z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
  )
);

/** Trusted remote E2EE Code Collab v3 context snapshot (spec §6). Never fetched via `v3-context`. */
export const E2eeCodeCollabV3ContextSnapshotSchema = z
  .object({
    hostInstance: z.string().regex(/^[0-9a-f]{32}$/u),
    capabilityGeneration: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    capabilities: E2eeV3CapabilitiesMapSchema,
  })
  .strict();
export type E2eeCodeCollabV3ContextSnapshot = z.infer<typeof E2eeCodeCollabV3ContextSnapshotSchema>;

export type ResolvedCodeCollabV3E2eeCapabilities = {
  codeCollabV3E2eeBrowse?: 1;
  codeCollabV3E2eeDiffList?: 1;
  codeCollabV3E2eeFiles?: 1;
  codeCollabV3E2eeDiff?: 1;
  codeCollabV3E2eeSave?: 1;
};

/** Exact-v1 E2EE Code Collab v3 capability resolution; ignores unknown keys and non-1 versions. */
export function resolveSupportedCodeCollabV3E2eeCapabilities(
  capabilities: Readonly<Record<string, number>> | null | undefined,
  options?: { readonly saveExecutionReady?: boolean }
): ResolvedCodeCollabV3E2eeCapabilities {
  if (!capabilities) return {};
  const files = capabilities[CODE_COLLAB_V3_E2EE_CAPABILITIES.files] === 1;
  const browse = files || capabilities[CODE_COLLAB_V3_E2EE_CAPABILITIES.browse] === 1;
  const diff = capabilities[CODE_COLLAB_V3_E2EE_CAPABILITIES.diff] === 1;
  const diffList = diff || capabilities[CODE_COLLAB_V3_E2EE_CAPABILITIES.diffList] === 1;
  // Spec §6: Save depends on same-plane Files AND verified execution registration/budget readiness.
  const save =
    files &&
    capabilities[CODE_COLLAB_V3_E2EE_CAPABILITIES.save] === 1 &&
    options?.saveExecutionReady === true;
  return {
    ...(browse ? { codeCollabV3E2eeBrowse: 1 as const } : {}),
    ...(diffList ? { codeCollabV3E2eeDiffList: 1 as const } : {}),
    ...(files ? { codeCollabV3E2eeFiles: 1 as const } : {}),
    ...(diff ? { codeCollabV3E2eeDiff: 1 as const } : {}),
    ...(save ? { codeCollabV3E2eeSave: 1 as const } : {}),
  };
}

/**
 * Checks whether a trusted remote E2EE context snapshot authorizes invoking `capability`
 * on the E2EE Feature RPC plane. Never enables v3 without a valid snapshot.
 */
export function supportsCodeCollabV3E2eeCapability(
  snapshot: E2eeCodeCollabV3ContextSnapshot | null | undefined,
  capability: CodeCollabV3E2eeCapabilityKey,
  options?: { readonly saveExecutionReady?: boolean }
): boolean {
  if (!snapshot) return false;
  const parsed = E2eeCodeCollabV3ContextSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) return false;
  const resolved = resolveSupportedCodeCollabV3E2eeCapabilities(parsed.data.capabilities, options);
  return resolved[capability] === 1;
}

/**
 * Extracts a trusted E2EE Code Collab v3 target context snapshot from encrypted
 * machine metadata. Requires BOTH a valid `codeCollabV3E2eeContext` snapshot AND
 * matching exact-v1 keys in `protocolCapabilities`; capabilities are intersected
 * so unadvertised or mismatched keys are never enabled.
 */
export function parseTrustedE2eeCodeCollabV3SnapshotFromMachineMeta(
  machineMeta:
    | {
        readonly protocolCapabilities?: Readonly<Record<string, number>>;
        readonly codeCollabV3E2eeContext?: unknown;
      }
    | null
    | undefined,
  options?: { readonly saveExecutionReady?: boolean }
): E2eeCodeCollabV3ContextSnapshot | null {
  if (!machineMeta || !machineMeta.protocolCapabilities || !machineMeta.codeCollabV3E2eeContext) {
    return null;
  }
  const parsed = E2eeCodeCollabV3ContextSnapshotSchema.safeParse(
    machineMeta.codeCollabV3E2eeContext
  );
  if (!parsed.success) return null;
  const fromSnapshot = resolveSupportedCodeCollabV3E2eeCapabilities(
    parsed.data.capabilities,
    options
  );
  const fromMeta = resolveSupportedCodeCollabV3E2eeCapabilities(
    machineMeta.protocolCapabilities,
    options
  );
  const intersected: Record<string, number> = {};
  for (const key of Object.values(CODE_COLLAB_V3_E2EE_CAPABILITIES)) {
    if (fromSnapshot[key] === 1 && fromMeta[key] === 1) {
      intersected[key] = 1;
    }
  }
  if (Object.keys(intersected).length === 0) return null;
  return {
    hostInstance: parsed.data.hostInstance,
    capabilityGeneration: parsed.data.capabilityGeneration,
    capabilities: intersected,
  };
}

/**
 * Restricts a trusted E2EE Code Collab v3 context snapshot to list-only capabilities
 * (`codeCollabV3E2eeBrowse` and `codeCollabV3E2eeDiffList`). Never exposes remote
 * content read/write capabilities (`Files`, `Diff`, `Save`) before end-to-end readiness.
 */
export function restrictCodeCollabV3E2eeListSnapshot(
  snapshot: E2eeCodeCollabV3ContextSnapshot | null | undefined
): E2eeCodeCollabV3ContextSnapshot | null {
  if (!snapshot) return null;
  const parsed = E2eeCodeCollabV3ContextSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) return null;
  const resolved = resolveSupportedCodeCollabV3E2eeCapabilities(parsed.data.capabilities, {
    saveExecutionReady: false,
  });
  const listCaps: Record<string, number> = {};
  if (resolved[CODE_COLLAB_V3_E2EE_CAPABILITIES.browse] === 1) {
    listCaps[CODE_COLLAB_V3_E2EE_CAPABILITIES.browse] = 1;
  }
  if (resolved[CODE_COLLAB_V3_E2EE_CAPABILITIES.diffList] === 1) {
    listCaps[CODE_COLLAB_V3_E2EE_CAPABILITIES.diffList] = 1;
  }
  if (Object.keys(listCaps).length === 0) return null;
  return {
    hostInstance: parsed.data.hostInstance,
    capabilityGeneration: parsed.data.capabilityGeneration,
    capabilities: listCaps,
  };
}

/**
 * Restricts a trusted E2EE Code Collab v3 context snapshot to read-only capabilities
 * (`Browse`, `Files`, `DiffList`, `Diff`). Always strips `codeCollabV3E2eeSave`.
 */
export function restrictCodeCollabV3E2eeReadSnapshot(
  snapshot: E2eeCodeCollabV3ContextSnapshot | null | undefined
): E2eeCodeCollabV3ContextSnapshot | null {
  if (!snapshot) return null;
  const parsed = E2eeCodeCollabV3ContextSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) return null;
  const resolved = resolveSupportedCodeCollabV3E2eeCapabilities(parsed.data.capabilities, {
    saveExecutionReady: false,
  });
  const readCaps: Record<string, number> = {};
  for (const key of [
    CODE_COLLAB_V3_E2EE_CAPABILITIES.browse,
    CODE_COLLAB_V3_E2EE_CAPABILITIES.files,
    CODE_COLLAB_V3_E2EE_CAPABILITIES.diffList,
    CODE_COLLAB_V3_E2EE_CAPABILITIES.diff,
  ]) {
    if (resolved[key] === 1) {
      readCaps[key] = 1;
    }
  }
  if (Object.keys(readCaps).length === 0) return null;
  return {
    hostInstance: parsed.data.hostInstance,
    capabilityGeneration: parsed.data.capabilityGeneration,
    capabilities: readCaps,
  };
}
/** Associated data for the separately encrypted, one-shot authentication input. */
export function e2eeAcpInteractionInputContext(input: {
  workspaceId: string;
  machineId: string;
  requesterDevice: string;
  interactionRequestId: string;
  interactionId: string;
}): string {
  return JSON.stringify([
    'lody-e2ee-acp-input-v1',
    input.workspaceId,
    input.machineId,
    input.requesterDevice,
    input.interactionRequestId,
    input.interactionId,
  ]);
}

/** Associated data for progress and results encrypted to the initiating device. */
export function e2eeAcpInteractionResponseContext(input: {
  workspaceId: string;
  machineId: string;
  requesterDevice: string;
  interactionRequestId: string;
  requestId: string;
}): string {
  return JSON.stringify([
    'lody-e2ee-acp-response-v1',
    input.workspaceId,
    input.machineId,
    input.requesterDevice,
    input.interactionRequestId,
    input.requestId,
  ]);
}
