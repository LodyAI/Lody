import path from 'node:path';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { PrivateSecretStore, redactedStorageErrorDetails } from '@/lib/private-secret-store';
import { getLogger } from '@/utils/logger';

export interface CodexCredentialVault {
  get(id: string): Promise<string | undefined>;
  set(id: string, value: string): Promise<void>;
  delete(id: string): Promise<void>;
}

/** Private owner-only file-backed credential vault for Codex API keys. */
export class FileCodexCredentialVault implements CodexCredentialVault {
  private readonly store: PrivateSecretStore;

  constructor(
    directory: string | (() => string) = () =>
      path.join(getLodyDataDir(), 'codex-profiles', 'credentials')
  ) {
    this.store = new PrivateSecretStore(directory);
  }

  async get(id: string): Promise<string | undefined> {
    try {
      return await this.store.read(id);
    } catch (error) {
      getLogger().error('Codex credential vault read failed', redactedStorageErrorDetails(error));
      throw new Error('The local credential store is unavailable', { cause: error });
    }
  }

  async set(id: string, value: string): Promise<void> {
    try {
      await this.store.write(id, value);
    } catch (error) {
      getLogger().error('Codex credential vault write failed', redactedStorageErrorDetails(error));
      throw new Error('Could not save the credential in the local credential store', {
        cause: error,
      });
    }
  }

  async delete(id: string): Promise<void> {
    try {
      await this.store.remove(id);
    } catch (error) {
      getLogger().error('Codex credential vault delete failed', redactedStorageErrorDetails(error));
      throw new Error('Could not remove the credential from the local credential store', {
        cause: error,
      });
    }
  }
}
