import { useCallback, useSyncExternalStore } from 'react';
import type { WorkspaceRuntime } from '@/atoms/runtime';

/** Verified ledger role of the active encrypted workspace, or `null` before it is read. */
export function useProtectedMemberRole(role: WorkspaceRuntime['protectedMemberRole'] | undefined) {
  return useSyncExternalStore(
    useCallback((listener) => role?.subscribe(listener) ?? (() => undefined), [role]),
    () => role?.get() ?? null
  );
}
