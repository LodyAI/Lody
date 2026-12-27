import type {
  AllowedSessionImageMimeType,
  BotConnectionConfig,
  BotConnectionRuntimeStatus,
  ConnectorCapability,
  ConnectorDeliveryMode,
  ConnectorPluginId,
  ConnectorPluginManifest,
  ConnectorPluginStatus,
  ConnectorTriggerConfig,
  ExternalConversationMessage,
  ExternalMessageAttachmentRef,
  ExternalQuotedMessage,
  NormalizedTriggerEvent,
  SessionFilePayload,
  SessionId,
  SessionImagePayload,
} from '@lody/shared';

export type { AllowedSessionImageMimeType };

export type ConnectorMediaErrorCode =
  | 'permission_denied'
  | 'too_large'
  | 'unsupported_format'
  | 'download_failed'
  | 'upload_failed';

export class ConnectorMediaError extends Error {
  readonly code: ConnectorMediaErrorCode;
  /** Optional provider-authored user-facing remediation hint (e.g. missing platform scope). */
  readonly userHint?: string;

  constructor(
    code: ConnectorMediaErrorCode,
    message: string,
    options?: { cause?: unknown; userHint?: string }
  ) {
    super(message, options);
    this.name = 'ConnectorMediaError';
    this.code = code;
    if (options?.userHint) {
      this.userHint = options.userHint;
    }
  }
}

/**
 * True for media errors that cannot succeed by falling back from anchored reply to direct chat send.
 */
export function isNonFallbackableMediaError(error: unknown): error is ConnectorMediaError {
  return (
    error instanceof ConnectorMediaError &&
    (error.code === 'permission_denied' || error.code === 'too_large')
  );
}

/** Canonical persisted attachment reference shared across dispatch, delivery, and media store. */
export type ChannelAttachment =
  | { readonly kind: 'image'; readonly payload: SessionImagePayload }
  | { readonly kind: 'file'; readonly payload: SessionFilePayload };

/** Discriminated payload downloaded from an external IM provider before host persistence. */
export type ConnectorDownloadedMedia =
  | {
      readonly kind: 'image';
      readonly bytes: Buffer;
      readonly mimeType: AllowedSessionImageMimeType;
      readonly fileName: string;
      readonly width?: number;
      readonly height?: number;
    }
  | {
      readonly kind: 'file';
      readonly bytes: Buffer;
      readonly mimeType: string;
      readonly fileName: string;
    };

/**
 * Total host-side media store for bidirectional IM channels.
 * Keeps plaintext local-blob + backfill vs E2EE encrypted-attachment invariants in one place.
 */
export interface BotChannelMediaStore {
  storeInbound(input: {
    readonly sessionId: SessionId;
    readonly media: ConnectorDownloadedMedia;
  }): Promise<ChannelAttachment>;
  readOutbound(args: {
    readonly sessionId: SessionId;
    readonly attachment: ChannelAttachment;
    readonly maxBytes?: number;
  }): Promise<{
    readonly bytes: Buffer;
    readonly mimeType: string;
    readonly fileName: string;
  }>;
}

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
 * Discriminated input contract for inbound messages and interactive card callbacks
 * arriving over a persistent channel connection.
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
 * Discriminated outbound delivery destination. Every target carries its owning `chatId`
 * so channel-scoped REST APIs (Discord `/channels/{id}/messages`) and message-scoped
 * APIs (Feishu `/messages/{id}/reply`) share one uniform contract.
 */
export type ConnectorDeliveryTarget =
  | { readonly kind: 'chat'; readonly chatId: string; readonly threadId?: string }
  | {
      readonly kind: 'reply';
      readonly chatId: string;
      readonly messageId: string;
      readonly threadId?: string;
      readonly replyInThread?: boolean;
      /** Fall back to a direct send in `chatId` if the provider rejects an anchored reply (e.g. deleted parent). */
      readonly fallbackToChat?: boolean;
    };

/**
 * Reusable outbound reply transport exposed by bidirectional IM Connector Connections
 * (Feishu, Discord, Slack, Telegram, etc.).
 */
export interface ConnectorMessenger {
  /** Maximum single outbound attachment size supported by this provider (e.g. Feishu 30 MB, Discord 10 MB). */
  readonly maxOutboundMediaBytes?: number;
  send(args: {
    readonly target: ConnectorDeliveryTarget;
    readonly text: string;
    readonly card?: ConnectorOutboundRichCard;
    readonly idempotencyKey?: string;
  }): Promise<{ messageId?: string }>;
  /** Optional best-effort lookup for a human-readable group/channel title. */
  getChatTitle?(chatId: string): Promise<string | undefined>;
  /** Optional best-effort discovery of group chats / channels the remote bot belongs to. */
  listChats?(): Promise<ReadonlyArray<{ readonly chatId: string; readonly title?: string }>>;
  /** Optional DM channel opener for providers where DM channels are created on demand (e.g. Discord). */
  openDm?(externalUserId: string): Promise<string | undefined>;
  /** Optional best-effort lookup for a referenced/quoted message by channel + message ID. */
  getMessage?(args: {
    readonly chatId: string;
    readonly messageId: string;
  }): Promise<ExternalQuotedMessage | undefined>;
  /** Optional download for an inbound message image, video, audio, or file resource. */
  downloadMedia?(args: {
    readonly chatId?: string;
    readonly ref: ExternalMessageAttachmentRef;
    readonly maxBytes?: number;
  }): Promise<ConnectorDownloadedMedia>;
  /** Optional outbound media (image, video, audio, or document) delivery to a chat or reply target. */
  sendMedia?(args: {
    readonly target: ConnectorDeliveryTarget;
    readonly bytes: Buffer;
    readonly mimeType: string;
    readonly fileName: string;
    readonly idempotencyKey?: string;
  }): Promise<{ messageId?: string }>;
  /** Optional best-effort emoji reaction on an inbound message (e.g. Feishu `OnIt`, Discord `👀`). */
  addReaction?(args: {
    readonly chatId: string;
    readonly messageId: string;
    readonly emoji: string;
  }): Promise<{ reactionId?: string }>;
}

export interface ConnectorConnectionTestResult {
  readonly ok: boolean;
  readonly remoteBotName?: string;
  readonly remoteBotId?: string;
  readonly error?: string;
}

export interface ConnectorConnectionHandle {
  readonly messenger: ConnectorMessenger;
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

export interface ConnectorSetupCardStep {
  /** Stable step ID referenced by the plugin's setup skill and `lody_bot_connector`. */
  readonly id: string;
  /** Short human-readable title shown in catalog & tool replies. */
  readonly title: string;
  /** Concise description telling the Agent when to present this preset GenUI card. */
  readonly summary: string;
  /**
   * Static `.genui` template source (bundled via `?raw`).
   * Rendered with a strictly non-secret `const CTX = <json>;` prelude injected by the daemon.
   * Credential entry and pairing buttons invoke `lody.openConnectorSetup({ pluginId, mode, connectionId })`
   * so secrets never enter GenUI state, LLM context, or conversation history.
   */
  readonly genuiTemplate: string;
}

export interface ConnectorSetupKit {
  /** Plugin-owned setup & troubleshooting skill Markdown (bundled via `?raw`). */
  readonly skillMarkdown: string;
  /** Optional additional reference Markdown files mounted under `references/<pluginId>/<name>`. */
  readonly references?: Readonly<Record<string, string>>;
  /** Ordered preset GenUI step cards owned and maintained by this plugin. */
  readonly steps: readonly ConnectorSetupCardStep[];
}

interface ConnectorPluginBase {
  readonly pluginId: ConnectorPluginId;
  /** Declarative plugin manifest published to clients for schema-driven catalog & form UI. */
  readonly manifest?: ConnectorPluginManifest;
  /** Human-readable provider name used in generic runtime messages and WorkItem labels. */
  readonly displayName: string;
  /** Optional plugin-owned interactive setup kit (bundled Skill + preset `.genui` step cards). */
  readonly setupKit?: ConnectorSetupKit;
}

/**
 * Push-based bidirectional IM channel plugin (e.g. Feishu, Discord).
 * Type-enforces all persistent-connection hooks without dummy poll-trigger stubs.
 */
export interface ChannelConnectorPlugin<
  TConnConfig extends BotConnectionConfig = BotConnectionConfig,
> extends ConnectorPluginBase {
  readonly kind: 'channel';
  readonly deliveryMode: 'push';
  readonly capabilities?: readonly ConnectorCapability[];
  /** Secret keys required in the local credential vault for persistent connections (e.g. `['appSecret']`, `['botToken']`). */
  readonly requiredSecretKeys: readonly string[];
  /** Optional provider-native emoji code attached immediately on accepted inbound channel messages. */
  readonly ackReactionEmoji?: string;
  /** Provider-specific guidance when media download or upload fails with `permission_denied`. */
  formatMediaPermissionHint(args: {
    readonly direction: 'inbound' | 'outbound';
    readonly bucket: 'image' | 'file';
  }): string;
  validateConnectionConfig(config: TConnConfig): void;
  formatConnectionSummary(config: TConnConfig): string | undefined;
  /**
   * Normalized account/app key (e.g. `feishu:cli_xxx`, `discord:12345`) used to deduplicate
   * retried saves for the same Bot and prevent duplicate active connections across Bots.
   */
  getConnectionAccountKey(config: TConnConfig, remoteBotId?: string): string | undefined;
  testConnection(
    ctx: ConnectorHostContext,
    config: TConnConfig,
    secrets: Readonly<Record<string, string>>
  ): Promise<ConnectorConnectionTestResult>;
  startConnection(
    args: ConnectorConnectionStartArgs<TConnConfig>
  ): Promise<ConnectorConnectionHandle> | ConnectorConnectionHandle;
}

/**
 * Poll or hybrid trigger plugin (e.g. GitHub, Schedule).
 * Type-enforces auth, cursor seeding, and delta polling without connection stubs.
 */
export interface TriggerConnectorPlugin<
  TConfig extends ConnectorTriggerConfig = ConnectorTriggerConfig,
  TCursor = Record<string, unknown>,
> extends ConnectorPluginBase {
  readonly kind: 'trigger';
  readonly deliveryMode: Extract<ConnectorDeliveryMode, 'poll' | 'hybrid'>;
  readonly capabilities?: readonly ConnectorCapability[];
  /**
   * When true, each triggered run uses a fresh one-shot hidden background context
   * that is archived immediately upon turn settlement (e.g. recurring schedules).
   */
  readonly ephemeralContext?: boolean;
  validateConfig?(config: TConfig): void;
  getPollIntervalMs?(config: TConfig): number;
  getNextPollAt?(config: TConfig, cursor: TCursor | null, now: number): number | null;
  checkAuth(
    ctx: ConnectorHostContext,
    hints?: ConnectorWorkspaceHints
  ): Promise<ConnectorPluginStatus>;
  seedCursor(config: TConfig, now: number): TCursor;
  pollDelta(
    ctx: ConnectorHostContext,
    config: TConfig,
    cursor: TCursor | null,
    now: number,
    options?: { forceManual?: boolean }
  ): Promise<ConnectorPollResult<TCursor>>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTriggerConnectorPlugin = TriggerConnectorPlugin<any, any>;

export type AnyConnectorPlugin = ChannelConnectorPlugin | AnyTriggerConnectorPlugin;

export function isChannelConnectorPlugin(
  plugin: AnyConnectorPlugin | undefined
): plugin is ChannelConnectorPlugin {
  return plugin?.kind === 'channel';
}

export function isTriggerConnectorPlugin(
  plugin: AnyConnectorPlugin | undefined
): plugin is AnyTriggerConnectorPlugin {
  return plugin?.kind === 'trigger';
}
