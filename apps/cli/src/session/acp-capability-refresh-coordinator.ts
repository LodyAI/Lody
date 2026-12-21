import type { AgentConfigId } from '@lody/shared';

export type AcpRefreshGeneration = { value: number };

type ConfigRefreshState = {
  /** Monotonic order allocated before the cache read. */
  requestOrder: number;
  /** Latest probe order; older generations are superseded by a newer request or edit. */
  latestGeneration: number;
  /** Fingerprint behind this process's last accepted capability entry. Memory only. */
  launchFingerprint?: string;
  /** Fingerprint of a persisted entry that may display but must not be served from cache. */
  invalidatedFingerprint?: string;
  /** Serializes capability/auth writes and fingerprint updates for this config. */
  commitTail?: Promise<void>;
};

/**
 * In-memory request-order and launch-fingerprint state for ACP capability refreshes.
 *
 * Invariants:
 * - Request order is allocated before any cache I/O; newer requests always win.
 * - A probe generation is equal to its latest contributing request order, and
 *   only the latest generation may commit or update the fingerprint.
 * - Launch fingerprints are hashed and never persisted or logged.
 * - Rejected degraded probes revoke cache reuse while retaining launch identity.
 */
export class AcpCapabilityRefreshCoordinator {
  private readonly configs = new Map<AgentConfigId, ConfigRefreshState>();

  private state(configId: AgentConfigId): ConfigRefreshState {
    let state = this.configs.get(configId);
    if (!state) {
      state = { requestOrder: 0, latestGeneration: 0 };
      this.configs.set(configId, state);
    }
    return state;
  }

  /** Allocate the next request order before reading the cache. */
  nextRequestOrder(configId: AgentConfigId): number {
    const state = this.state(configId);
    state.requestOrder += 1;
    return state.requestOrder;
  }

  /** Begin a new probe at `requestOrder`, superseding older generations. */
  beginProbeGeneration(configId: AgentConfigId, requestOrder: number): AcpRefreshGeneration {
    const state = this.state(configId);
    state.latestGeneration = Math.max(state.latestGeneration, requestOrder);
    return { value: requestOrder };
  }

  /** Let a newer deduplicated caller share the probe's commit generation. */
  adoptRequestOrder(
    configId: AgentConfigId,
    generation: AcpRefreshGeneration,
    requestOrder: number
  ): void {
    const state = this.state(configId);
    if (requestOrder <= generation.value) return;
    generation.value = requestOrder;
    state.latestGeneration = Math.max(state.latestGeneration, requestOrder);
  }

  isGenerationCurrent(configId: AgentConfigId, generation: AcpRefreshGeneration): boolean {
    return this.state(configId).latestGeneration === generation.value;
  }

  /** A launcher edit increments both order and generation and revokes the old fingerprint. */
  noteLaunchConfigChanged(configId: AgentConfigId): void {
    const state = this.state(configId);
    state.requestOrder += 1;
    state.latestGeneration = state.requestOrder;
    delete state.launchFingerprint;
    delete state.invalidatedFingerprint;
  }

  recordedLaunchFingerprint(configId: AgentConfigId): string | undefined {
    return this.state(configId).launchFingerprint;
  }

  launchInputsChanged(configId: AgentConfigId, launchFingerprint: string): boolean {
    const recorded = this.recordedLaunchFingerprint(configId);
    return recorded !== undefined && recorded !== launchFingerprint;
  }

  wasReuseInvalidated(configId: AgentConfigId, launchFingerprint: string): boolean {
    return this.state(configId).invalidatedFingerprint === launchFingerprint;
  }

  /** Reject keeps the last valid launch identity; only its cache reuse is revoked. */
  invalidateReuseIfMatching(configId: AgentConfigId, launchFingerprint: string): void {
    const state = this.state(configId);
    if (state.launchFingerprint === launchFingerprint) {
      state.invalidatedFingerprint = launchFingerprint;
    }
  }

  recordAcceptedLaunch(configId: AgentConfigId, launchFingerprint: string): void {
    const state = this.state(configId);
    state.launchFingerprint = launchFingerprint;
    delete state.invalidatedFingerprint;
  }

  serializeCommit<T>(configId: AgentConfigId, operation: () => Promise<T>): Promise<T> {
    const state = this.state(configId);
    const previous = state.commitTail ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    state.commitTail = tail;
    void tail.then(() => {
      if (this.configs.get(configId)?.commitTail === tail) {
        delete this.configs.get(configId)?.commitTail;
      }
    });
    return next;
  }
}
