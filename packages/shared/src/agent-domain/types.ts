/**
 * Protocol-neutral core value types for Lody's V2-native Agent Domain.
 *
 * This module has zero runtime or type dependencies on `@agentclientprotocol/sdk`
 * or `acp-extension-core`. Wire drivers (`drivers/v2` and `drivers/v1`) translate
 * protocol frames into these canonical structures at the boundary.
 */

/** Negotiated major ACP protocol version for a connection. */
export type AgentProtocolVersion = 1 | 2;

/** Opaque session identifier assigned by the upstream ACP agent on the wire. */
export type AgentWireSessionId = string;

/**
 * Hierarchical session coordinates within a session tree.
 * Root sessions set `sessionId === rootSessionId` and `parentSessionId === null`.
 * Child subagent sessions reference both their immediate parent and root session.
 */
export interface SessionScope {
  readonly rootSessionId: AgentWireSessionId;
  readonly sessionId: AgentWireSessionId;
  readonly parentSessionId: AgentWireSessionId | null;
}

/** Construct a root `SessionScope` for a top-level wire session. */
export const rootSessionScope = (sessionId: AgentWireSessionId): SessionScope => ({
  rootSessionId: sessionId,
  sessionId,
  parentSessionId: null,
});

/** Construct a child `SessionScope` nested under a parent scope. */
export const childSessionScope = (
  parent: SessionScope,
  childSessionId: AgentWireSessionId
): SessionScope => ({
  rootSessionId: parent.rootSessionId,
  sessionId: childSessionId,
  parentSessionId: parent.sessionId,
});

/**
 * Explicit three-state field patch matching ACP v2 entity upsert semantics:
 * - `keep`: field omitted on the wire (`undefined`); retain stored value.
 * - `clear`: field explicitly set to `null`; clear optional stored value.
 * - `set`: field provided with a concrete value; replace stored value.
 */
export type Patch<T> =
  | { readonly kind: 'keep' }
  | { readonly kind: 'clear' }
  | { readonly kind: 'set'; readonly value: T };

const KEEP_PATCH: Patch<never> = Object.freeze({ kind: 'keep' });
const CLEAR_PATCH: Patch<never> = Object.freeze({ kind: 'clear' });

/** Singleton `keep` patch (`undefined` on wire). */
export const keepPatch = <T = never>(): Patch<T> => KEEP_PATCH;

/** Singleton `clear` patch (`null` on wire). */
export const clearPatch = <T = never>(): Patch<T> => CLEAR_PATCH;

/** Construct a `set` patch with `value`. */
export const setPatch = <T>(value: T): Patch<T> => ({ kind: 'set', value });

/**
 * Lift a JSON-RPC optional/nullable wire property into a `Patch<T>`:
 * `undefined` -> `keep`, `null` -> `clear`, otherwise `set(value)`.
 */
export const patchFromWire = <T>(value: T | null | undefined): Patch<T> => {
  if (value === undefined) return KEEP_PATCH;
  if (value === null) return CLEAR_PATCH;
  return { kind: 'set', value };
};

/**
 * Lift a required or non-nullable optional wire property into a `Patch<T>`:
 * `undefined` -> `keep`, otherwise `set(value)`.
 */
export const patchFromOptional = <T>(value: T | undefined): Patch<T> =>
  value === undefined ? KEEP_PATCH : { kind: 'set', value };

/** Apply a `Patch<T>` to a nullable/optional field value. */
export const applyNullablePatch = <T>(current: T | null, patch: Patch<T>): T | null => {
  switch (patch.kind) {
    case 'keep':
      return current;
    case 'clear':
      return null;
    case 'set':
      return patch.value;
  }
};

/** Apply a `Patch<T>` to an optional field value (`clear` maps to `undefined`). */
export const applyOptionalPatch = <T>(current: T | undefined, patch: Patch<T>): T | undefined => {
  switch (patch.kind) {
    case 'keep':
      return current;
    case 'clear':
      return undefined;
    case 'set':
      return patch.value;
  }
};

/** Apply a `Patch<T>` to a required field with fallback when `clear` arrives. */
export const applyRequiredPatch = <T>(current: T, patch: Patch<T>, fallbackOnClear: T): T => {
  switch (patch.kind) {
    case 'keep':
      return current;
    case 'clear':
      return fallbackOnClear;
    case 'set':
      return patch.value;
  }
};

/**
 * Apply ACP v2 top-level key-level `_meta` patch semantics:
 * - `incoming === undefined`: keep `current` unchanged.
 * - `incoming === null`: clear the entire `_meta` dictionary to `null`.
 * - `incoming` is an object: each own key with value `null` removes that top-level
 *   key; each own key with a defined value replaces that top-level key whole (no
 *   deep merge); omitted top-level keys from `current` are preserved.
 */
export const applyMetaKeyPatch = (
  current: Record<string, unknown> | null,
  incoming: Record<string, unknown> | null | undefined
): Record<string, unknown> | null => {
  if (incoming === undefined) return current;
  if (incoming === null) return null;

  const next: Record<string, unknown> = current ? { ...current } : {};
  let mutated = current === null;

  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    if (value === null) {
      if (Object.hasOwn(next, key)) {
        delete next[key];
        mutated = true;
      }
      continue;
    }
    if (next[key] !== value) {
      next[key] = value;
      mutated = true;
    }
  }

  if (!mutated && current !== null) return current;
  return Object.keys(next).length > 0 ? next : null;
};

/**
 * Read a Lody extension metadata payload from `_meta`, supporting both V2
 * reverse-DNS top-level keys (`ai.lody/<feature>`) and legacy nested `_meta.lody.<legacyKey>`.
 */
export const readLodyExtensionMeta = (
  meta: Record<string, unknown> | null | undefined,
  featureKey: string,
  legacyPropertyKey?: string
): unknown => {
  if (!meta) return undefined;
  const v2Key = `ai.lody/${featureKey}`;
  if (Object.hasOwn(meta, v2Key) && meta[v2Key] !== undefined) {
    return meta[v2Key];
  }
  const legacyNamespace = meta.lody;
  if (legacyNamespace && typeof legacyNamespace === 'object' && !Array.isArray(legacyNamespace)) {
    const prop = legacyPropertyKey ?? featureKey;
    const record = legacyNamespace as Record<string, unknown>;
    if (Object.hasOwn(record, prop)) return record[prop];
  }
  return undefined;
};

/** Optional content block annotations. */
export interface DomainAnnotations {
  readonly audience?: readonly ('assistant' | 'user')[];
  readonly lastModified?: string;
  readonly priority?: number;
  readonly meta?: Record<string, unknown> | null;
}

/** Embedded resource payload inside a `resource` content block. */
export type DomainEmbeddedResource =
  | {
      readonly kind: 'text';
      readonly uri: string;
      readonly text: string;
      readonly mimeType?: string | null;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'blob';
      readonly uri: string;
      readonly blobBase64: string;
      readonly mimeType?: string | null;
      readonly meta?: Record<string, unknown> | null;
    };

/**
 * Canonical content block across prompts, messages, compactions, and tool outputs.
 * Includes ACP v2 native `{ type: 'skill', name }` invocation blocks.
 */
export type DomainContentBlock =
  | {
      readonly type: 'text';
      readonly text: string;
      readonly annotations?: DomainAnnotations;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly type: 'image';
      readonly data: string;
      readonly mimeType: string;
      readonly uri?: string | null;
      readonly annotations?: DomainAnnotations;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly type: 'audio';
      readonly data: string;
      readonly mimeType: string;
      readonly annotations?: DomainAnnotations;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly type: 'resource_link';
      readonly name: string;
      readonly uri: string;
      readonly title?: string | null;
      readonly description?: string | null;
      readonly mimeType?: string | null;
      readonly size?: number | null;
      readonly annotations?: DomainAnnotations;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly type: 'resource';
      readonly resource: DomainEmbeddedResource;
      readonly annotations?: DomainAnnotations;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly type: 'skill';
      readonly name: string;
      readonly argumentsText?: string;
      readonly meta?: Record<string, unknown> | null;
    };

/** Structured per-file change entry in ACP v2 `changes` diffs. */
export type CanonicalFileChange =
  | {
      readonly type: 'create';
      readonly path: string;
      readonly newText: string;
    }
  | {
      readonly type: 'modify';
      readonly path: string;
      readonly oldText: string;
      readonly newText: string;
    }
  | {
      readonly type: 'delete';
      readonly path: string;
      readonly oldText?: string | null;
    }
  | {
      readonly type: 'rename';
      readonly oldPath: string;
      readonly newPath: string;
      readonly oldText?: string | null;
      readonly newText?: string | null;
    }
  | {
      readonly type: 'binary';
      readonly path: string;
      readonly action?: 'create' | 'modify' | 'delete';
    };

/**
 * Canonical structured diff representation.
 * V1 single-file `{ path, oldText, newText }` blocks normalize into a 1-element
 * `changes` variant at the V1 driver boundary.
 */
export type CanonicalDiff =
  | {
      readonly kind: 'changes';
      readonly changes: readonly CanonicalFileChange[];
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'git_patch';
      readonly patch: string;
      readonly rootPath?: string;
      readonly meta?: Record<string, unknown> | null;
    };

/** Semantic tool category. */
export type DomainToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'switch_mode'
  | 'other'
  | 'bash'
  | 'computer'
  | 'write'
  | 'mcp';

/**
 * Full V2 tool call lifecycle status.
 * Includes V2's `paused` and `cancelled` states alongside the four V1 states.
 */
export type DomainToolCallStatus =
  | 'pending'
  | 'in_progress'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

/** Whether a `DomainToolCallStatus` represents a terminal (settled) state. */
export const isTerminalDomainToolStatus = (status: DomainToolCallStatus): boolean =>
  status === 'completed' || status === 'failed' || status === 'cancelled';

/** File/line location referenced by a tool call. */
export interface DomainToolCallLocation {
  readonly path: string;
  readonly line?: number | null;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly startColumn?: number;
  readonly endColumn?: number;
  readonly meta?: Record<string, unknown> | null;
}

/** Content item carried inside a tool call entity. */
export type DomainToolCallContentBlock =
  | {
      readonly type: 'content';
      readonly content: DomainContentBlock;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly type: 'diff';
      readonly diff: CanonicalDiff;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly type: 'terminal';
      readonly terminalId: string;
      readonly meta?: Record<string, unknown> | null;
    };

/** Exit status of an agent-owned or client-owned terminal execution. */
export interface DomainTerminalExitStatus {
  readonly exitCode?: number | null;
  readonly signal?: string | null;
}

/** Single checklist entry inside an `items` plan. */
export interface DomainPlanEntry {
  readonly id?: string;
  readonly content: string;
  readonly priority: 'high' | 'medium' | 'low';
  readonly status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
  readonly meta?: Record<string, unknown> | null;
}

/** Normalized plan document supporting item lists, markdown plans, and file URI plans. */
export type DomainPlanDocument =
  | {
      readonly type: 'items';
      readonly planId: string;
      readonly entries: readonly DomainPlanEntry[];
    }
  | {
      readonly type: 'markdown';
      readonly planId: string;
      readonly content: string;
      readonly status?: 'delta' | 'completed';
    }
  | {
      readonly type: 'file';
      readonly planId: string;
      readonly uri: string;
    };

/**
 * Available command or Agent Skill advertised by the agent in `available_commands_update`
 * or initial session setup.
 */
export type DomainAvailableCommand =
  | {
      readonly kind: 'command';
      readonly name: string;
      readonly description: string;
      readonly inputHint?: string | null;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly kind: 'skill';
      readonly name: string;
      readonly description: string;
      readonly path?: string | null;
      readonly inputHint?: string | null;
      readonly meta?: Record<string, unknown> | null;
    };

/** Single selectable option inside a `select` `DomainConfigOption`. */
export interface DomainConfigSelectChoice {
  readonly value: string;
  readonly name: string;
  readonly description?: string;
  readonly groupId?: string;
  readonly groupName?: string;
  readonly meta?: Record<string, unknown> | null;
}

/**
 * Protocol-neutral session configuration control.
 * Unifies V1 (`id`, `type: 'select' | 'boolean'`, `group`) and V2 (`configId`,
 * `type: 'id' | 'boolean'`, `groupId`) into one canonical model.
 */
export interface DomainConfigOption {
  readonly configId: string;
  readonly name: string;
  readonly description?: string;
  readonly category?: string;
  readonly type: 'select' | 'boolean';
  readonly currentValue: string | boolean;
  readonly options: readonly DomainConfigSelectChoice[];
  readonly meta?: Record<string, unknown> | null;
}

/** Advertised sign-in method descriptor normalized across V1 and V2 `authMethods`. */
export interface DomainAuthMethod {
  readonly id: string;
  readonly type: 'agent' | 'env_var' | 'terminal' | 'oauth2' | (string & {});
  readonly name: string;
  readonly description?: string;
  readonly args?: readonly string[];
  readonly envVars?: readonly string[];
  readonly meta?: Record<string, unknown> | null;
}

/** Agent authentication snapshot reported by `auth/status` or `auth/status_update`. */
export interface DomainAuthStatusSnapshot {
  readonly state: 'authenticated' | 'unauthenticated' | 'expired' | 'unknown';
  readonly accountLabel?: string;
  readonly methodId?: string;
  readonly methods?: readonly DomainAuthMethod[];
  readonly meta?: Record<string, unknown> | null;
}

/** Per-model token/cost breakdown item. */
export interface DomainModelUsageBreakdown {
  readonly modelId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
  readonly thoughtTokens?: number;
  readonly cost?: { readonly amount: number; readonly currency: string };
}

/** Session/turn token usage and context window telemetry. */
export interface DomainUsageBreakdown {
  readonly contextUsedTokens?: number;
  readonly contextWindowSizeTokens?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
  readonly thoughtTokens?: number;
  readonly totalTokens?: number;
  readonly cost?: { readonly amount: number; readonly currency: string } | null;
  readonly byModel?: readonly DomainModelUsageBreakdown[];
}
