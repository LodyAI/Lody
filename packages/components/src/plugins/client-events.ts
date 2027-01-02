import type {
  ClientHostEventMap,
  ClientHostEventType,
  ClientPluginRegistry,
} from '@lody/plugin-sdk/client';

// The workspace is part of dispatch, not a predicate supplied by plugin code.
export class ClientPluginEvents {
  private readonly target = new EventTarget();
  private readonly lifetime = new AbortController();
  private readonly draftHasTextBySession = new Map<string, boolean>();
  private activeSubscriptions = 0;
  private owner: object | null = null;

  bindOwner(owner: object): void {
    this.owner = owner;
  }

  hasOwner(): boolean {
    return this.owner !== null;
  }

  isEmpty(): boolean {
    return this.activeSubscriptions === 0 && this.draftHasTextBySession.size === 0;
  }

  setDraftHasText(sessionId: string, hasText: boolean): boolean {
    if ((this.draftHasTextBySession.get(sessionId) ?? false) === hasText) return false;
    if (hasText) this.draftHasTextBySession.set(sessionId, true);
    else this.draftHasTextBySession.delete(sessionId);
    return true;
  }

  publish<K extends ClientHostEventType>(type: K, detail: ClientHostEventMap[K]): void {
    if (this.lifetime.signal.aborted) return;
    this.target.dispatchEvent(new CustomEvent(type, { detail }));
  }

  subscribe(
    workspaceId: string,
    signal: AbortSignal,
    report: (error: unknown) => void,
    onEmpty?: () => void
  ): ClientPluginRegistry['events'] {
    return {
      on: <K extends ClientHostEventType>(
        type: K,
        handler: (event: ClientHostEventMap[K]) => void | Promise<void>
      ) => {
        if (signal.aborted || this.lifetime.signal.aborted) return () => {};
        let active = true;
        this.activeSubscriptions++;
        const releaseCount = () => {
          if (!active) return;
          active = false;
          this.activeSubscriptions = Math.max(0, this.activeSubscriptions - 1);
          onEmpty?.();
        };
        const receive = (event: Event) => {
          const payload = (event as CustomEvent<ClientHostEventMap[K]>).detail;
          if (payload.workspace.workspaceId !== workspaceId) return;
          queueMicrotask(() => {
            if (!active || signal.aborted || this.lifetime.signal.aborted) return;
            void Promise.resolve()
              .then(() => {
                if (active && !signal.aborted && !this.lifetime.signal.aborted) {
                  return handler(structuredClone(payload));
                }
              })
              .catch(report);
          });
        };
        const combined = AbortSignal.any([signal, this.lifetime.signal]);
        this.target.addEventListener(type, receive, { signal: combined });
        combined.addEventListener('abort', releaseCount, { once: true });
        return () => {
          combined.removeEventListener('abort', releaseCount);
          releaseCount();
          this.target.removeEventListener(type, receive);
        };
      },
    };
  }

  dispose(): void {
    this.lifetime.abort();
    this.draftHasTextBySession.clear();
    this.activeSubscriptions = 0;
    this.owner = null;
  }
}

const buses = new Map<string, ClientPluginEvents>();

export function acquireWorkspacePluginEvents(
  workspaceId: string,
  owner: object
): ClientPluginEvents {
  const existing = buses.get(workspaceId);
  if (existing && !existing.hasOwner()) {
    existing.bindOwner(owner);
    return existing;
  }
  const bus = new ClientPluginEvents();
  bus.bindOwner(owner);
  buses.set(workspaceId, bus);
  return bus;
}

export function releaseWorkspacePluginEvents(workspaceId: string, bus: ClientPluginEvents): void {
  if (buses.get(workspaceId) === bus) {
    buses.delete(workspaceId);
  }
  bus.dispose();
}

export function getWorkspacePluginEvents(workspaceId: string): ClientPluginEvents {
  let bus = buses.get(workspaceId);
  if (!bus) {
    bus = new ClientPluginEvents();
    buses.set(workspaceId, bus);
  }
  return bus;
}

export function peekWorkspacePluginEvents(workspaceId: string): ClientPluginEvents | undefined {
  return buses.get(workspaceId);
}

export const clientPluginEvents = {
  publish<K extends ClientHostEventType>(type: K, detail: ClientHostEventMap[K]): void {
    peekWorkspacePluginEvents(detail.workspace.workspaceId)?.publish(type, detail);
  },
  subscribe(
    workspaceId: string,
    signal: AbortSignal,
    report: (error: unknown) => void
  ): ClientPluginRegistry['events'] {
    const bus = getWorkspacePluginEvents(workspaceId);
    return bus.subscribe(workspaceId, signal, report, () => {
      if (!bus.hasOwner() && bus.isEmpty() && buses.get(workspaceId) === bus) {
        buses.delete(workspaceId);
      }
    });
  },
};
