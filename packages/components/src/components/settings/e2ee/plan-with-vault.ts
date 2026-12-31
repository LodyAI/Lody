import type { RecoveryPlan, RecoveryUnlockMethod } from './recovery-port';

/** The plan from the moment a vault exists, without waiting for the next read. */
export const planWithVault = (plan: RecoveryPlan, method: RecoveryUnlockMethod): RecoveryPlan => ({
  ...plan,
  hasVault: true,
  replacing: false,
  methods: {
    hasFile: method === 'file',
    hasPassword: method === 'password',
    hasPasskey: method === 'passkey',
  },
});
