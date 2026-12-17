import type { AsyncEntry, EntryOptions } from '@napi-rs/keyring';

export const DEFAULT_KEYRING_TIMEOUT_MS = 30_000;

const KEYRING_OPTIONS: EntryOptions = { linux: { store: 'secret-service' } };

export interface SystemKeyringVault {
  get(account: string, signal?: AbortSignal): Promise<string | undefined>;
  set(account: string, value: string, signal?: AbortSignal): Promise<void>;
  delete(account: string, signal?: AbortSignal): Promise<boolean>;
}

/** Opens an OS credential entry lazily; Linux requires durable Secret Service. */
export async function openSystemKeyringEntry(
  service: string,
  account: string
): Promise<AsyncEntry> {
  const { AsyncEntry } = await import('@napi-rs/keyring');
  return new AsyncEntry(service, account, KEYRING_OPTIONS);
}

function keyringSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Creates a timeout-bounded, lazy-loading OS keyring vault scoped to `service`. */
export function createSystemKeyringVault(
  service: string,
  timeoutMs: number = DEFAULT_KEYRING_TIMEOUT_MS
): SystemKeyringVault {
  return {
    get: async (account, signal) =>
      (await openSystemKeyringEntry(service, account)).getPassword(
        keyringSignal(timeoutMs, signal)
      ),
    set: async (account, value, signal) => {
      await (
        await openSystemKeyringEntry(service, account)
      ).setPassword(value, keyringSignal(timeoutMs, signal));
    },
    delete: async (account, signal) =>
      (await openSystemKeyringEntry(service, account)).deleteCredential(
        keyringSignal(timeoutMs, signal)
      ),
  };
}
