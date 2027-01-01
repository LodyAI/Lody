import type {
  RecoveryPort,
  RecoveryRestoreResult,
  RecoveryUnlockMethod,
} from '@/components/settings/e2ee/recovery-port';
import { recoveryErrorKey } from '@/components/settings/e2ee/recovery-error-key';
import { requestFailureCode } from '@/lib/e2ee-actionable-failure';

/** The host's answer per workspace, or why there is none: a locale key, or null when the
 * person dismissed the system prompt, which is a choice and not a failure. */
export type RestoreOutcome =
  /** `running`: the host is still restoring others. */
  | { results: readonly RecoveryRestoreResult[]; running?: true }
  | { results?: undefined; error: string | null };

/** One row per workspace. Its earlier memberships are tried, too: once it opened, their
 * failures say nothing. */
function perWorkspace(rows: readonly RecoveryRestoreResult[]) {
  const last = new Map<string | symbol, RecoveryRestoreResult>();
  for (const row of rows) {
    const key = row.workspaceId ?? Symbol();
    if (last.get(key)?.outcome !== 'Committed') last.set(key, row);
  }
  return [...last.values()];
}

/** `onProgress` hears of every workspace as soon as the host is done with it. */
export async function restoreFromBackup(
  restore: RecoveryPort['restore'],
  method: RecoveryUnlockMethod,
  password: string | undefined,
  onProgress: (soFar: RestoreOutcome) => void
): Promise<RestoreOutcome> {
  const rows: RecoveryRestoreResult[] = [];
  try {
    const restored = await restore(
      method,
      password === undefined ? undefined : { password },
      (row) => {
        rows.push(row);
        onProgress({ results: perWorkspace(rows), running: true });
      }
    );
    return restored.outcome === 'restored'
      ? { results: perWorkspace(restored.results) }
      : { error: null };
  } catch (cause) {
    const soFar = perWorkspace(rows);
    // What opened stays open, whatever stopped the others.
    if (soFar.some((row) => row.outcome === 'Committed')) return { results: soFar };
    const code = requestFailureCode(cause) ?? (cause instanceof Error ? cause.message : '');
    if (code.includes('e2ee_recovery_cancelled')) return { error: null };
    if (code.includes('e2ee_recovery_missing')) return { error: 'e2ee.lostAll.missing' };
    const key = recoveryErrorKey(code, method);
    return { error: key === 'e2ee.recovery.wrongPassword' ? 'e2ee.away.typed.wrong' : key };
  }
}
