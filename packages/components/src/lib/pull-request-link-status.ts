import { formatPullRequestUrl, type PrDisplayStatus } from '@lody/shared';

/**
 * How often mounted chips are collected. A chip is asked about only once it
 * outlives a full interval, so the half-typed URLs of a streaming reply and rows
 * flung past while scrolling never reach GitHub.
 */
export const PULL_REQUEST_LINK_SETTLE_MS = 150;

export function pullRequestLinkKey(repoFullName: string, number: number): string {
  return formatPullRequestUrl({ provider: 'github', repoFullName, number }).toLowerCase();
}

/**
 * Meeting point of the pull request chips on screen and the one host that
 * resolves them. Chips say which PR they show and read its status; the host reads
 * the collected set, so a PR linked many times is one question.
 */
export class PullRequestLinkStatusStore {
  private readonly mounted = new Map<string, number>();
  private readonly statuses = new Map<string, PrDisplayStatus>();
  private readonly statusListeners = new Set<() => void>();
  private readonly requestListeners = new Set<() => void>();
  private seen: ReadonlySet<string> = new Set();
  private requested: readonly string[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  readonly getStatus = (key: string): PrDisplayStatus | null => this.statuses.get(key) ?? null;

  readonly getRequested = (): readonly string[] => this.requested;

  readonly subscribeStatus = (listener: () => void): (() => void) => {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  };

  readonly subscribeRequested = (listener: () => void): (() => void) => {
    this.requestListeners.add(listener);
    return () => this.requestListeners.delete(listener);
  };

  /** Declare one mounted chip; the returned function retires it. */
  request(key: string): () => void {
    this.mounted.set(key, (this.mounted.get(key) ?? 0) + 1);
    this.schedule();
    return () => {
      const remaining = (this.mounted.get(key) ?? 0) - 1;
      if (remaining > 0) this.mounted.set(key, remaining);
      else this.mounted.delete(key);
      this.schedule();
    };
  }

  /**
   * Record resolved statuses. A PR missing here keeps its last known status, so a
   * failed refresh or a scrolled-back row does not blink to the plain icon.
   */
  publish(resolved: ReadonlyMap<string, PrDisplayStatus>): void {
    let changed = false;
    for (const [key, status] of resolved) {
      if (this.statuses.get(key) === status) continue;
      this.statuses.set(key, status);
      changed = true;
    }
    if (changed) this.statusListeners.forEach((listener) => listener());
  }

  /** Forget every status; another workspace or account may not read them. */
  clear(): void {
    if (this.statuses.size === 0) return;
    this.statuses.clear();
    this.statusListeners.forEach((listener) => listener());
  }

  private schedule(): void {
    this.timer ??= setTimeout(() => {
      this.timer = null;
      this.collect();
    }, PULL_REQUEST_LINK_SETTLE_MS);
  }

  private collect(): void {
    const current = new Set(this.requested);
    const next = [...this.mounted.keys()].filter((key) => current.has(key) || this.seen.has(key));
    this.seen = new Set(this.mounted.keys());
    if (next.length < this.mounted.size) this.schedule();
    if (next.length === current.size && next.every((key) => current.has(key))) return;
    this.requested = next;
    this.requestListeners.forEach((listener) => listener());
  }
}

export const pullRequestLinkStatusStore = new PullRequestLinkStatusStore();
