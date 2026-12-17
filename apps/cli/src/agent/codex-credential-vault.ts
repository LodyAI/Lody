import { createSystemKeyringVault } from '../lib/keyring-vault';

export interface CodexCredentialVault {
  get(id: string): Promise<string | undefined>;
  set(id: string, value: string): Promise<void>;
  delete(id: string): Promise<void>;
}

/** The daemon owns the OS credential entry; Linux requires durable Secret Service. */
export class SystemCodexCredentialVault implements CodexCredentialVault {
  private readonly vault = createSystemKeyringVault('Lody Codex Profiles');

  async get(id: string): Promise<string | undefined> {
    try {
      return await this.vault.get(id);
    } catch {
      throw new Error('The system credential store is unavailable or locked');
    }
  }

  async set(id: string, value: string): Promise<void> {
    try {
      await this.vault.set(id, value);
    } catch {
      throw new Error('Could not save the credential in the system credential store');
    }
  }

  async delete(id: string): Promise<void> {
    try {
      await this.vault.delete(id);
    } catch {
      throw new Error('Could not remove the credential from the system credential store');
    }
  }
}
