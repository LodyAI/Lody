import type {
  ConnectorDeliveryMode,
  ConnectorPluginId,
  ConnectorPluginManifest,
  ConnectorPluginStatus,
  ConnectorTriggerConfig,
  NormalizedTriggerEvent,
} from '@lody/shared';

export type ConnectorAuthKind = ConnectorPluginManifest['authKind'];

export interface ResolvedConnectorCredential {
  readonly token: string;
  readonly source?: string;
  /** Opaque provider-owned payload passed back on `invalidateCredential`. */
  readonly raw?: unknown;
}

export interface ConnectorCredentialProvider {
  readonly authKind: ConnectorAuthKind;
  resolve(scope: string): Promise<ResolvedConnectorCredential | null>;
  invalidate?(scope: string, credential: ResolvedConnectorCredential): void;
}

export interface ConnectorWorkspaceHints {
  readonly suggestedRepos: string[];
}

export interface ConnectorHostContext {
  readonly workspaceId: string;
  readonly machineId: string;
  readonly userId: string;
  resolveCredential(
    authKind: ConnectorAuthKind,
    scope: string
  ): Promise<ResolvedConnectorCredential | null>;
  invalidateCredential(
    authKind: ConnectorAuthKind,
    scope: string,
    credential: ResolvedConnectorCredential
  ): void;
  listWorkspaceHints(): Promise<ConnectorWorkspaceHints>;
  readonly fetchImpl?: typeof fetch;
}

export interface ConnectorPollResult<TCursor = Record<string, unknown>> {
  readonly events: NormalizedTriggerEvent[];
  readonly nextCursor: TCursor;
}

export interface ConnectorPushHandle {
  dispose(): void | Promise<void>;
}

export interface ConnectorPushStartArgs<TConfig extends ConnectorTriggerConfig> {
  readonly triggerId: string;
  readonly ctx: ConnectorHostContext;
  readonly config: TConfig;
  readonly emit: (
    events: readonly NormalizedTriggerEvent[],
    options?: { immediateFlush?: boolean }
  ) => Promise<number>;
}

export interface ConnectorPluginRuntime<
  TConfig extends ConnectorTriggerConfig = ConnectorTriggerConfig,
  TCursor = Record<string, unknown>,
> {
  readonly pluginId: ConnectorPluginId;
  readonly deliveryMode: ConnectorDeliveryMode;
  /**
   * When true, each triggered run uses a fresh one-shot hidden background context
   * that is archived immediately upon turn settlement (e.g. recurring schedules).
   */
  readonly ephemeralContext?: boolean;
  /** Optional plugin-specific semantic validation run when saving a trigger config. */
  validateConfig?(config: TConfig): void;
  /** Polling cadence for fixed-interval poll/hybrid plugins. */
  getPollIntervalMs?(config: TConfig): number;
  /**
   * Exact next wall-clock timestamp (ms) when this plugin should next be evaluated
   * (e.g. cron/interval/once schedule slots), or `null` when no future slot exists.
   * When provided, takes precedence over fixed `getPollIntervalMs`.
   */
  getNextPollAt?(config: TConfig, cursor: TCursor | null, now: number): number | null;
  checkAuth(
    ctx: ConnectorHostContext,
    hints?: ConnectorWorkspaceHints
  ): Promise<ConnectorPluginStatus>;
  seedCursor(config: TConfig, now: number): TCursor;
  /** Pull-based delta fetch for poll/hybrid plugins. */
  pollDelta?(
    ctx: ConnectorHostContext,
    config: TConfig,
    cursor: TCursor | null,
    now: number,
    options?: { forceManual?: boolean }
  ): Promise<ConnectorPollResult<TCursor>>;
  /** Push-based event filter & deduplication when external events arrive via `ingestEvents`. */
  filterPushEvents?(
    config: TConfig,
    events: readonly NormalizedTriggerEvent[],
    cursor: TCursor | null,
    now: number
  ): ConnectorPollResult<TCursor>;
  /** Optional persistent subscription hook (e.g. Socket Mode / SSE / local listener) for live push plugins. */
  startPush?(
    args: ConnectorPushStartArgs<TConfig>
  ): Promise<ConnectorPushHandle> | ConnectorPushHandle;
}
