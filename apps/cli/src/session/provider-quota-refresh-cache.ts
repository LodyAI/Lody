const SUCCESS_TTL_MS = 15_000;
const FAILURE_BACKOFF_MS = 5_000;
const MAX_SETTLED_ENTRIES = 256;

type CacheEntry =
  | { readonly kind: 'pending'; readonly fingerprint: string; readonly promise: Promise<boolean> }
  | { readonly kind: 'succeeded'; readonly fingerprint: string; readonly completedAt: number }
  | { readonly kind: 'failed'; readonly fingerprint: string; readonly completedAt: number }
  | { readonly kind: 'quarantined'; readonly error: unknown };

/** Daemon-local ownership: caller disconnects do not retire in-flight raw ACP work. */
export class ProviderQuotaRefreshCache {
  private readonly entries = new Map<string, CacheEntry>();
  constructor(
    private readonly now: () => number = Date.now,
    private readonly canRetry: (error: unknown) => boolean = () => true
  ) {}

  /**
   * Drop a settled success TTL after local work may have consumed quota.
   * Pending coalescing, failure backoff, and cleanup quarantine stay intact.
   */
  invalidate(key: string): void {
    if (this.entries.get(key)?.kind === 'succeeded') this.entries.delete(key);
  }

  async run(key: string, fingerprint: string, query: () => Promise<boolean>): Promise<boolean> {
    const existing = this.entries.get(key);
    if (existing?.kind === 'quarantined') return false;
    if (existing?.kind === 'pending') {
      if (existing.fingerprint === fingerprint) return existing.promise;
      await existing.promise;
      return this.run(key, fingerprint, query);
    }
    if (existing && existing.fingerprint === fingerprint) {
      const ttl = existing.kind === 'succeeded' ? SUCCESS_TTL_MS : FAILURE_BACKOFF_MS;
      if (this.now() - existing.completedAt < ttl) return existing.kind === 'succeeded';
    }
    let quarantinedError: unknown;
    let isQuarantined = false;
    const promise = Promise.resolve()
      .then(query)
      .catch((error) => {
        if (!this.canRetry(error)) {
          isQuarantined = true;
          quarantinedError = error;
        }
        return false;
      })
      .then((success) => {
        const settled: CacheEntry = isQuarantined
          ? { kind: 'quarantined', error: quarantinedError }
          : {
              kind: success ? 'succeeded' : 'failed',
              fingerprint,
              completedAt: this.now(),
            };
        this.entries.set(key, settled);
        // Bound settled metadata without ever evicting an in-flight or quarantined owner.
        for (const [oldKey, old] of this.entries) {
          if (this.entries.size <= MAX_SETTLED_ENTRIES) break;
          if ((old.kind === 'succeeded' || old.kind === 'failed') && oldKey !== key) {
            this.entries.delete(oldKey);
          }
        }
        return success;
      });
    this.entries.set(key, { kind: 'pending', fingerprint, promise });
    return promise;
  }
}
