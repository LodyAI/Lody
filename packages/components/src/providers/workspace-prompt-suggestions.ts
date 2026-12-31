import { EphemeralStore } from 'loro-crdt';
import {
  base64ToBytes,
  type LoroStreamsWebSocketOptions,
  type MachineId,
  type SessionId,
} from '@lody/shared';
import {
  PROMPT_SUGGESTION_TTL_MS,
  readPromptSuggestion,
  toPromptSuggestionStreamUrl,
} from '@lody/shared/prompt-suggestions';
import type { LocalLoroDataPlaneConnection } from '@lody/shared/local-loro-transport';
import {
  EphemeralRoomTransport,
  type EphemeralRoomAuthCallback,
  type EphemeralRoomBaseOptions,
  type EphemeralRoomStoreLike,
  type EphemeralRoomTransportLike,
} from './ephemeral-room-transport';

type Options = EphemeralRoomBaseOptions & {
  resolvePlane: (machineId: MachineId) => 'local' | 'cloud' | null;
  createStore?: () => EphemeralRoomStoreLike;
  createTransport?: (args: {
    streamUrl: string;
    auth: EphemeralRoomAuthCallback;
    store: EphemeralRoomStoreLike;
    webSocket?: LoroStreamsWebSocketOptions;
  }) => EphemeralRoomTransportLike;
};
type Subscription = {
  machineId: MachineId;
  sessionId: SessionId;
  listener: (text: string | null) => void;
};

export class WorkspacePromptSuggestions extends EphemeralRoomTransport<
  EphemeralRoomStoreLike,
  Options
> {
  protected readonly warnPrefix = 'WorkspacePromptSuggestions';
  protected readonly roomLabel = 'prompt suggestion room';
  private readonly subscribers = new Set<Subscription>();
  private localStore: EphemeralStore | null = null;
  private releaseLocal: (() => void) | null = null;

  attachLocal(connection: LocalLoroDataPlaneConnection): void {
    this.detachLocal();
    const store = new EphemeralStore(PROMPT_SUGGESTION_TTL_MS);
    this.localStore = store;
    const unsubscribe = connection.onMessage((message) => {
      if (message.type !== 'prompt-suggestions' || message.workspaceId !== this.options.workspaceId)
        return;
      try {
        store.apply(base64ToBytes(message.dataBase64));
      } catch {
        this.options.onWarning?.('Invalid prompt suggestion frame');
        return;
      }
      this.refreshRoutes();
    });
    this.releaseLocal = () => {
      unsubscribe();
      store.destroy();
    };
  }

  detachLocal(): void {
    this.releaseLocal?.();
    this.releaseLocal = null;
    this.localStore = null;
    this.refreshRoutes();
  }

  subscribeSession(
    machineId: MachineId,
    sessionId: SessionId,
    listener: (text: string | null) => void
  ): () => void {
    const subscription = { machineId, sessionId, listener };
    this.subscribers.add(subscription);
    this.emit(subscription);
    return () => {
      this.subscribers.delete(subscription);
    };
  }

  shouldRestartOnExternalWake(): boolean {
    const state = this.getSyncState();
    return state !== 'idle' && state !== 'synced';
  }

  refreshRoutes(): void {
    for (const subscriber of this.subscribers) this.emit(subscriber);
  }
  protected createStore(): EphemeralRoomStoreLike {
    return this.options.createStore?.() ?? new EphemeralStore(PROMPT_SUGGESTION_TTL_MS);
  }
  protected override createTransport(args: {
    streamUrl: string;
    auth: EphemeralRoomAuthCallback;
    store: EphemeralRoomStoreLike;
    webSocket?: LoroStreamsWebSocketOptions;
  }): EphemeralRoomTransportLike {
    return this.options.createTransport?.(args) ?? super.createTransport(args);
  }
  protected tagStreamUrl(url: string): string {
    return toPromptSuggestionStreamUrl(url);
  }
  protected onStoreChange(): void {
    this.refreshRoutes();
  }
  private emit(subscription: Subscription): void {
    const plane = this.options.resolvePlane(subscription.machineId);
    const source = plane === 'local' ? this.localStore : plane === 'cloud' ? this.store : null;
    subscription.listener(
      source
        ? readPromptSuggestion(
            source.getAllStates(),
            subscription.machineId,
            subscription.sessionId
          )
        : null
    );
  }
}
