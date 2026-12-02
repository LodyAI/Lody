/**
 * Protocol-neutral core value types for Lody's V2-native Agent Domain.
 *
 * This module has zero runtime or type dependencies on `@agentclientprotocol/sdk`
 * or `acp-extension-core`. Wire drivers (`drivers/v2` and `drivers/v1`) translate
 * protocol frames into these canonical structures at the boundary.
 */

/** Negotiated major ACP protocol version for a connection. */
export type AgentProtocolVersion = 1 | 2;

/** Branded session identifier assigned by the upstream ACP agent on the wire. */
export type AgentWireSessionId = string & { readonly __brand: 'AgentWireSessionId' };

/** Tag an upstream wire session ID string with the `AgentWireSessionId` brand. */
export const asAgentWireSessionId = (id: string): AgentWireSessionId => id as AgentWireSessionId;

/**
 * Hierarchical session coordinates within a session tree.
 * Discriminated by `kind` so root sessions cannot carry a parent and child
 * sessions always carry a concrete `parentSessionId`.
 */
export type SessionScope =
  | {
      readonly kind: 'root';
      readonly rootSessionId: AgentWireSessionId;
      readonly sessionId: AgentWireSessionId;
      readonly parentSessionId: null;
    }
  | {
      readonly kind: 'child';
      readonly rootSessionId: AgentWireSessionId;
      readonly sessionId: AgentWireSessionId;
      readonly parentSessionId: AgentWireSessionId;
    };

/** Construct a root `SessionScope` for a top-level wire session. */
export const rootSessionScope = (sessionId: AgentWireSessionId): SessionScope => ({
  kind: 'root',
  rootSessionId: sessionId,
  sessionId,
  parentSessionId: null,
});

/** Construct a child `SessionScope` nested under a parent scope. */
export const childSessionScope = (
  parent: SessionScope,
  childSessionId: AgentWireSessionId
): SessionScope => ({
  kind: 'child',
  rootSessionId: parent.rootSessionId,
  sessionId: childSessionId,
  parentSessionId: parent.sessionId,
});

/**
 * Explicit patch for arbitrary-JSON fields (`rawInput` / `rawOutput`) where an
 * explicit JSON `null` value must remain distinct from omitting the property.
 * Omitting the field (`undefined`) keeps the stored value unchanged.
 */
export type Patch<T> = { readonly kind: 'clear' } | { readonly kind: 'set'; readonly value: T };

const CLEAR_PATCH: Patch<never> = Object.freeze({ kind: 'clear' });

/** Singleton `clear` patch (`null` on wire). */
export const clearPatch = <T = never>(): Patch<T> => CLEAR_PATCH;

/** Construct a `set` patch with `value`. */
export const setPatch = <T>(value: T): Patch<T> => ({ kind: 'set', value });

/**
 * Lift an optional/nullable wire value into `Patch<T> | undefined`:
 * `undefined` -> `undefined` (keep), `null` -> `clear`, otherwise `set(value)`.
 */
export const patchFromWire = <T>(value: T | null | undefined): Patch<T> | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return CLEAR_PATCH;
  return { kind: 'set', value };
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
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly type: 'image';
      readonly data: string;
      readonly mimeType: string;
      readonly uri?: string | null;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly type: 'audio';
      readonly data: string;
      readonly mimeType: string;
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
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly type: 'resource';
      readonly resource: DomainEmbeddedResource;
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

/** Full V2 tool call lifecycle status. */
export type DomainToolCallStatus =
  | 'pending'
  | 'in_progress'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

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
 * Discriminated by `type` so `boolean` controls carry boolean values without
 * dummy `options` and `select` controls always carry string values and choices.
 */
export type DomainConfigOption =
  | {
      readonly configId: string;
      readonly name: string;
      readonly description?: string;
      readonly category?: string;
      readonly type: 'boolean';
      readonly currentValue: boolean;
      readonly meta?: Record<string, unknown> | null;
    }
  | {
      readonly configId: string;
      readonly name: string;
      readonly description?: string;
      readonly category?: string;
      readonly type: 'select';
      readonly currentValue: string;
      readonly options: readonly DomainConfigSelectChoice[];
      readonly meta?: Record<string, unknown> | null;
    };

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
