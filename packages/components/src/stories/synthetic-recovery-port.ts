import type { RecoveryPort } from '@/components/settings/e2ee/recovery-port';

const never = () => new Promise<never>(() => {});

/** A recovery host for stories: it opens no prompt, saves nothing, and never answers what a
 * story does not. */
export const syntheticRecoveryPort = (
  answers: Pick<RecoveryPort, 'plan'> & Partial<RecoveryPort>
): RecoveryPort => ({
  securityEvents: async () => [],
  passkeyAvailable: async () => true,
  create: never,
  createWithPasskey: never,
  createWithPassword: never,
  restore: never,
  setupWorkspace: never,
  setupWorkspaces: never,
  passkeyDefaultLabel: never,
  addPasskey: never,
  listPasskeys: never,
  removePasskey: never,
  checkFile: null,
  replacement: null,
  ...answers,
});
