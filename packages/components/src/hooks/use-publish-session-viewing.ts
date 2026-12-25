import { useEffect, useRef } from 'react';
import { useAtomValue } from 'jotai';
import type { SessionId } from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { userAtom } from '@/atoms';

/**
 * Publishes the ephemeral `session-viewing` presence entry while this session
 * view is mounted and the page is visible. Actively cleared on page hide,
 * workspace/user change, and unmount — the presence TTL is only the crash
 * fallback. Switching sessions on the same mounted view replaces the entry in
 * place without an intermediate delete/clear roundtrip. The owning machine's
 * PR poller uses this signal for activity-aware scheduling.
 *
 * Reads `activeWorkspaceRuntimeAtom` (not the raw `runtimeAtom`): during a
 * workspace route switch the raw atom intentionally retains the stale runtime,
 * which would briefly publish the new session id into the old workspace's
 * presence room. The active atom is null until the route's runtime is ready.
 */
export function usePublishSessionViewing(sessionId: SessionId): void {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const currentUser = useAtomValue(userAtom);
  const userId = currentUser?.id ?? null;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  useEffect(() => {
    if (!runtime || !userId) return undefined;
    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        runtime.publishSessionViewing(null);
        return;
      }
      runtime.publishSessionViewing({ sessionId: sessionIdRef.current, userId });
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      runtime.publishSessionViewing(null);
    };
  }, [runtime, userId]);

  useEffect(() => {
    if (!runtime || !userId) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      runtime.publishSessionViewing(null);
      return;
    }
    runtime.publishSessionViewing({ sessionId, userId });
  }, [runtime, sessionId, userId]);
}
