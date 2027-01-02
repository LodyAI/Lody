import { preferredRecoveryUnlock } from './preferred-recovery-unlock';
import type { RecoveryPlan, RecoveryUnlockMethod } from './recovery-port';

/** Every way this device can open the backup, the one to offer first leading. Without a
 * method list, a passkey may not exist yet; the file always did. */
export function recoveryUnlockMethods(
  methods: RecoveryPlan['methods'],
  passkey: boolean
): readonly RecoveryUnlockMethod[] {
  const usable: readonly RecoveryUnlockMethod[] = [
    ...(passkey && methods?.hasPasskey !== false ? (['passkey'] as const) : []),
    ...(!methods || methods.hasFile ? (['file'] as const) : []),
    ...(methods?.hasPassword ? (['password'] as const) : []),
  ];
  const lead = preferredRecoveryUnlock(methods, passkey) ?? (methods ? undefined : 'file');
  return lead ? [lead, ...usable.filter((method) => method !== lead)] : usable;
}
