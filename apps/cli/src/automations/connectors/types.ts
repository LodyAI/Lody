import type {
  BotConnectionConfig,
  BotConnectionRuntimeStatus,
  ConnectorCapability,
  ConnectorDeliveryMode,
  ConnectorPluginId,
  ConnectorPluginManifest,
  ConnectorPluginStatus,
  ConnectorTriggerConfig,
  ExternalConversationMessage,
  ExternalQuotedMessage,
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
    scope?: string
  ): Promise<ResolvedConnectorCredential | null>;
  invalidateCredential(
    authKind: ConnectorAuthKind,
    scope: string,
    credential: ResolvedConnectorCredential
  ): void;
  listWorkspaceHints(): Promise<ConnectorWorkspaceHints>;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Discriminated input contract separating untrusted event triggers from
 * sender-identified interactive channel conversations.
 *
 * - `'event'`: routed through the Trigger pipeline (`<untrusted_external_events>`).
 * - `'conversation'`: routed through the Channel pipeline (identity verification /
 *   pairing gate -> persistent `contextKind: 'channel'` Bot context -> outbound reply).
 */
export interface ExternalCardActionEvent {
  readonly pluginId: ConnectorPluginId;
  readonly connectionId: string;
  readonly eventId?: string;
  readonly tenantKey: string;
  readonly operatorId: string;
  readonly messageId?: string;
  readonly chatId?: string;
  /** Opaque server-issued token echoed back from the clicked interactive button. */
  readonly actionToken: string;
  readonly occurredAt: number;
}

export interface ExternalCardActionResponse {
  readonly toast?: {
    readonly type: 'success' | 'info' | 'warning' | 'error';
    readonly content: string;
  };
  /** Optional updated card rendered in-place immediately on the clicked message card. */
  readonly updatedCard?: ConnectorOutboundRichCard;
}

export type ConnectorInput =
  | {
      readonly kind: 'event';
      readonly events: readonly NormalizedTriggerEvent[];
      readonly immediateFlush?: boolean;
    }
  | {
      readonly kind: 'conversation';
      readonly message: ExternalConversationMessage;
    }
  | {
      readonly kind: 'card_action';
      readonly action: ExternalCardActionEvent;
    };

export type ConnectorOutboundCardTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';
export type ConnectorOutboundButtonTone = 'primary' | 'default' | 'danger';

export interface ConnectorOutboundLink {
  readonly label: string;
  readonly url: string;
}

export interface ConnectorOutboundCallbackButton {
  /** Opaque server-issued token identifying this button action (never raw prompts). */
  readonly token: string;
  readonly label: string;
  readonly tone?: ConnectorOutboundButtonTone;
  readonly disabled?: boolean;
}

/**
 * Provider-neutral rich/Markdown outbound card specification.
 * IM providers that support cards (e.g. Feishu Card JSON 2.0) render it natively;
 * simpler providers ignore `card` and deliver `text`.
 */
export interface ConnectorOutboundRichCard {
  readonly title?: string;
  readonly subtitle?: string;
  readonly tone?: ConnectorOutboundCardTone;
  readonly markdown: string;
  readonly links?: readonly ConnectorOutboundLink[];
  readonly buttons?: readonly ConnectorOutboundCallbackButton[];
  readonly footer?: string;
}

/**
 * Reusable outbound reply transport exposed by bidirectional IM Connector Connections
 * (Feishu, Slack, Telegram, Discord, etc.).
 */
export interface ConnectorMessenger {
  sendMessage(args: {
    chatId: string;
    text: string;
    card?: ConnectorOutboundRichCard;
    idempotencyKey?: string;
  }): Promise<{ messageId?: string }>;
  replyMessage(args: {
    messageId: string;
    text: string;
    card?: ConnectorOutboundRichCard;
    replyInThread?: boolean;
    idempotencyKey?: string;
  }): Promise<{ messageId?: string }>;
  /** Optional best-effort lookup for a human-readable group/channel title. */
  getChatTitle?(chatId: string): Promise<string | undefined>;
  /** Optional best-effort discovery of group chats the remote bot belongs to. */
  listChats?(): Promise<ReadonlyArray<{ readonly chatId: string; readonly title?: string }>>;
  /** Optional best-effort lookup for a referenced/quoted message by provider message ID. */
  getMessage?(messageId: string): Promise<ExternalQuotedMessage | undefined>;
  /** Optional best-effort emoji reaction on an inbound message (e.g. Feishu `OnIt`). */
  addReaction?(args: { messageId: string; emoji: string }): Promise<{ reactionId?: string }>;
}

export interface ConnectorConnectionTestResult {
  readonly ok: boolean;
  readonly remoteBotName?: string;
  readonly remoteBotId?: string;
  readonly error?: string;
}

export interface ConnectorConnectionHandle {
  readonly messenger?: ConnectorMessenger;
  readonly remoteBotName?: string;
  readonly remoteBotId?: string;
  getRuntimeStatus(): BotConnectionRuntimeStatus;
  dispose(): void | Promise<void>;
}

export interface ConnectorConnectionStartArgs<
  TConnConfig extends BotConnectionConfig = BotConnectionConfig,
> {
  readonly connectionId: string;
  readonly config: TConnConfig;
  readonly secrets: Readonly<Record<string, string>>;
  readonly ctx: ConnectorHostContext;
  /** Previously verified remote bot identity, avoiding redundant blocking discovery calls on connect. */
  readonly knownRemoteBot?: {
    readonly name?: string;
    readonly id?: string;
  };
  readonly onInput: (input: ConnectorInput) => Promise<ExternalCardActionResponse | void>;
  readonly onStatusChange?: (status: BotConnectionRuntimeStatus) => void;
}

export interface ConnectorPollResult<TCursor = Record<string, unknown>> {
  readonly events: NormalizedTriggerEvent[];
  readonly nextCursor: TCursor;
  readonly retryAfterMs?: number;
  readonly partialError?: string;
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
  TConnConfig extends BotConnectionConfig = BotConnectionConfig,
> {
  readonly pluginId: ConnectorPluginId;
  /** Human-readable provider name used in generic runtime messages and WorkItem labels. */
  readonly displayName?: string;
  readonly deliveryMode: ConnectorDeliveryMode;
  readonly capabilities?: readonly ConnectorCapability[];
  /** Secret keys required in the local credential vault for persistent connections (e.g. `['appSecret']`). */
  readonly requiredSecretKeys?: readonly string[];
  /** Optional provider-native emoji code attached immediately on accepted inbound channel messages (e.g. Feishu `'OnIt'`). */
  readonly ackReactionEmoji?: string;
  /**
   * When true, each triggered run uses a fresh one-shot hidden background context
   * that is archived immediately upon turn settlement (e.g. recurring schedules).
   */
  readonly ephemeralContext?: boolean;
  /** Optional plugin-specific semantic validation run when saving a trigger config. */
  validateConfig?(config: TConfig): void;
  /** Optional plugin-specific validation run when saving a connection config. */
  validateConnectionConfig?(config: TConnConfig): void;
  /** Optional non-sensitive single-line account/app label derived from connection config. */
  formatConnectionSummary?(config: TConnConfig): string | undefined;
  /**
   * Optional normalized account/app key (e.g. `feishu:cli_xxx`) used to deduplicate retried
   * saves for the same Bot and prevent duplicate active connections for the same app across Bots.
   */
  getConnectionAccountKey?(config: TConnConfig): string | undefined;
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
  /** Pull-based delta fetch for poll/hybrid trigger plugins. */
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
  /** Optional per-trigger push subscription hook for connectionless push triggers. */
  startPush?(
    args: ConnectorPushStartArgs<TConfig>
  ): Promise<ConnectorPushHandle> | ConnectorPushHandle;
  /** Validates credentials and resolves remote app/bot identity for persistent Connections. */
  testConnection?(
    ctx: ConnectorHostContext,
    config: TConnConfig,
    secrets: Readonly<Record<string, string>>
  ): Promise<ConnectorConnectionTestResult>;
  /**
   * Starts a single persistent Connection (e.g. Feishu WebSocket long-connection) shared
   * across bidirectional Channel conversations and Triggers for one Bot.
   */
  startConnection?(
    args: ConnectorConnectionStartArgs<TConnConfig>
  ): Promise<ConnectorConnectionHandle> | ConnectorConnectionHandle;
}
