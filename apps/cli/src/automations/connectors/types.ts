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
  ExternalMessageAttachmentRef,
  ExternalQuotedMessage,
  NormalizedTriggerEvent,
  SESSION_IMAGE_ALLOWED_MIME_TYPES,
  SessionFilePayload,
  SessionId,
  SessionImagePayload,
} from '@lody/shared';

export type AllowedSessionImageMimeType = (typeof SESSION_IMAGE_ALLOWED_MIME_TYPES)[number];

export type ConnectorMediaErrorCode =
  | 'permission_denied'
  | 'too_large'
  | 'unsupported_format'
  | 'download_failed'
  | 'upload_failed';

export class ConnectorMediaError extends Error {
  readonly code: ConnectorMediaErrorCode;

  constructor(code: ConnectorMediaErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ConnectorMediaError';
    this.code = code;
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

export type ChannelInboundMediaInput =
  | {
      readonly kind: 'image';
      readonly sessionId: SessionId;
      readonly bytes: Buffer;
      readonly mimeType: AllowedSessionImageMimeType;
      readonly fileName: string;
      readonly width?: number;
      readonly height?: number;
    }
  | {
      readonly kind: 'file';
      readonly sessionId: SessionId;
      readonly bytes: Buffer;
      readonly mimeType: string;
      readonly fileName: string;
    };

/**
 * Total host-side media store for bidirectional IM channels.
 * Keeps plaintext local-blob + backfill vs E2EE encrypted-attachment invariants in one place.
 */
export interface BotChannelMediaStore {
  storeInbound(input: ChannelInboundMediaInput): Promise<ChannelAttachment>;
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
 * Discriminated outbound delivery destination. Makes unanchored `replyInThread`
 * or missing reply message IDs unrepresentable at the type level.
 */
export type ConnectorDeliveryTarget =
  | { readonly kind: 'chat'; readonly chatId: string }
  | {
      readonly kind: 'reply';
      readonly messageId: string;
      readonly replyInThread?: boolean;
      /** Direct chat destination used if the provider rejects an anchored reply (e.g. deleted parent). */
      readonly fallbackChatId?: string;
    };

/**
 * Reusable outbound reply transport exposed by bidirectional IM Connector Connections
 * (Feishu, Slack, Telegram, Discord, etc.).
 */
export interface ConnectorMessenger {
  /** Maximum single outbound attachment size supported by this provider (e.g. Feishu 30 MB). */
  readonly maxOutboundMediaBytes?: number;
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
  /** Optional download for an inbound message image, video, audio, or file resource. */
  downloadMedia?(args: {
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
