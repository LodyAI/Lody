import { cliStreamsHost } from '@/utils/streams-attribution';
import { createStreamsAttribution } from '@lody/shared/streams-attribution';
import {
  PromptSuggestionStore,
  toPromptSuggestionStreamUrl,
} from '@lody/shared/prompt-suggestions';
import {
  EphemeralStoreAdaptor,
  EphemeralStreamCrdt,
  type TransportSubscription,
} from '@loro-dev/streams-crdt/loro';
import {
  LORO_STREAMS_BUCKET_ID,
  createLoroStreamUrl,
  createLoroStreamsWebSocketAuth,
  getLoroMetaStreamId,
  getLoroStreamsPresenceBaseUrl,
  loroStreamsWebSocketOptions,
  type WorkspaceId,
} from '@lody/shared';
import { resolveCliLoroStreamsWebSocketEnabled } from '@/platform/presence';
import type { Logger } from '@/utils/logger';
import type { CliMachineMonitorStreamsOptions } from './machine-monitor';

const JOIN_RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;

const retryDelayWithJitterMs = (attempt: number, random: () => number): number => {
  const base = JOIN_RETRY_DELAYS_MS[Math.min(attempt, JOIN_RETRY_DELAYS_MS.length - 1)] ?? 30_000;
  return Math.max(100, Math.round(base * (0.85 + random() * 0.3)));
};

/** Workspace-owned advisory state, independent of prompt/history and presence lifetimes. */
export class CliPromptSuggestions {
  readonly state = new PromptSuggestionStore();
  private transport: EphemeralStreamCrdt | null = null;
  private subscription: TransportSubscription | null = null;
  private joinRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private joinFailureLogged = false;
  private pendingAttachOptions: CliMachineMonitorStreamsOptions | null = null;
  private closing: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly workspaceId: WorkspaceId,
    private readonly logger: Logger,
    private readonly random: () => number = Math.random
  ) {}

  attachStreams(options: CliMachineMonitorStreamsOptions): void {
    if (this.stopped) return;
    if (this.closing) {
      this.pendingAttachOptions = options;
      return;
    }
    if (this.transport) return;
    const adaptor = EphemeralStoreAdaptor(this.state.store);
    const presenceUrl = getLoroStreamsPresenceBaseUrl(
      options.streamsBaseUrl,
      undefined,
      options.shardHostSuffix
    );
    const transport = new EphemeralStreamCrdt({
      streamUrl: toPromptSuggestionStreamUrl(
        createLoroStreamUrl({
          bucketId: LORO_STREAMS_BUCKET_ID,
          streamId: getLoroMetaStreamId(this.workspaceId),
          baseUrl: presenceUrl,
        })
      ),
      fetch: createStreamsAttribution(cliStreamsHost, {
        target: presenceUrl,
        wsTarget: options.streamsBaseUrl,
      }).fetch,
      auth: options.auth,
      ...loroStreamsWebSocketOptions(
        resolveCliLoroStreamsWebSocketEnabled(
          options.webSocketEnabled,
          process.env.LODY_LORO_STREAMS_WS_ENABLED
        ),
        options.streamsBaseUrl,
        this.workspaceId,
        options.webSocketAuth ?? createLoroStreamsWebSocketAuth(options.auth)
      ),
      // This source publishes only. Never import remote text into the local-origin snapshot.
      adaptor: { ...adaptor, applyRemoteUpdates: () => {} },
    });
    this.transport = transport;
    this.joinFailureLogged = false;
    this.joinWithRetry(transport, 0);
  }

  private joinWithRetry(transport: EphemeralStreamCrdt, attempt: number): void {
    if (this.stopped || this.transport !== transport) return;
    void transport
      .join({
        onStatusChange: (status) => {
          if (status !== 'joined' || this.transport !== transport || this.stopped) return;
          this.joinFailureLogged = false;
          this.clearJoinRetryTimer();
          // Reconcile values produced while the optional cloud bridge was detached.
          for (const [key, value] of Object.entries(this.state.store.getAllStates())) {
            this.state.store.set(key, value);
          }
        },
      })
      .then((result) => {
        if (this.stopped || this.transport !== transport) {
          if (result.ok) result.value.unsubscribe();
          return;
        }
        if (result.ok) {
          this.subscription = result.value;
          this.joinFailureLogged = false;
          this.clearJoinRetryTimer();
          return;
        }
        this.scheduleJoinRetry(transport, attempt);
      })
      .catch(() => {
        this.scheduleJoinRetry(transport, attempt);
      });
  }

  private scheduleJoinRetry(transport: EphemeralStreamCrdt, attempt: number): void {
    if (this.stopped || this.transport !== transport) return;
    if (!this.joinFailureLogged) {
      this.joinFailureLogged = true;
      this.logger.warn('Prompt suggestion channel could not join');
    }
    this.clearJoinRetryTimer();
    this.joinRetryTimer = setTimeout(
      () => {
        this.joinRetryTimer = null;
        this.joinWithRetry(transport, attempt + 1);
      },
      retryDelayWithJitterMs(attempt, this.random)
    );
    this.joinRetryTimer.unref?.();
  }

  private clearJoinRetryTimer(): void {
    if (!this.joinRetryTimer) return;
    clearTimeout(this.joinRetryTimer);
    this.joinRetryTimer = null;
  }

  detachStreams(): Promise<void> {
    this.pendingAttachOptions = null;
    this.clearJoinRetryTimer();
    if (this.closing) return this.closing;
    const transport = this.transport;
    const subscription = this.subscription;
    this.subscription = null;
    if (!transport) {
      subscription?.unsubscribe();
      return Promise.resolve();
    }
    this.transport = null;
    subscription?.unsubscribe();
    this.closing = transport.disposeLegacy().finally(() => {
      this.closing = null;
      const pending = this.pendingAttachOptions;
      this.pendingAttachOptions = null;
      if (pending && !this.stopped && !this.transport) {
        this.attachStreams(pending);
      }
    });
    return this.closing;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.pendingAttachOptions = null;
    await this.detachStreams();
    this.state.destroy();
  }
}
