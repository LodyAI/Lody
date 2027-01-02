import type { RecoveryPlan, RecoveryUnlockMethod } from './recovery-port';

export function preferredRecoveryUnlock(
  methods: RecoveryPlan['methods'],
  passkey: boolean
): RecoveryUnlockMethod | undefined {
  if (!methods) return undefined;
  if (passkey && methods.hasPasskey === true) return 'passkey';
  if (methods.hasFile) return 'file';
  if (methods.hasPassword) return 'password';
  return passkey && methods.hasPasskey !== false ? 'passkey' : undefined;
}
