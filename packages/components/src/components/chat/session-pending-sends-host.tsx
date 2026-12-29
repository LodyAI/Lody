import { useLayoutEffect, useRef } from 'react';
import { useSetAtom } from 'jotai';
import { getSessionRoomId, type SessionMeta } from '@lody/shared';
import { pendingSendSessionMetasAtom, setDocMetaByRoomIdAtom } from '@/atoms/doc-meta';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import { sessionSendStatusesAtom } from '@/atoms/session-send-status';
import type { PendingSessionSend } from '@/lib/session-pending-sends';
import { deriveSessionSendStatuses } from '@/lib/session-send-status';

/**
 * Projects the runtime's in-memory held sends into workspace UI: placeholder
 * metadata for new conversations that are not written yet, the sidebar send
 * status, and a leave confirmation. Held sends are lost when the page goes
 * away, so that confirmation is their only protection. Renders nothing.
 */
export function SessionPendingSendsHost({ runtime }: { runtime: WorkspaceRuntime | null }) {
  const setPendingMetas = useSetAtom(pendingSendSessionMetasAtom);
  const setDocMeta = useSetAtom(setDocMetaByRoomIdAtom);
  const setSendStatuses = useSetAtom(sessionSendStatusesAtom);
  const placeholders = useRef<Record<string, SessionMeta>>({});
  const handingOver = useRef(new Map<string, SessionMeta>());

  // Subscribe directly to `pendingSends` so enqueuing a new conversation writes
  // its placeholder meta and status into Jotai synchronously before navigation
  // mounts `SessionDetail`, avoiding a first-frame loading/not-found flash.
  useLayoutEffect(() => {
    const pending = runtime?.pendingSends;
    let active = true;
    let listeningBeforeUnload = false;

    const confirmLeave = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
      console.warn('[Renderer] Unload blocked', { category: 'pending-sends' });
    };

    const setBeforeUnload = (enabled: boolean) => {
      if (enabled === listeningBeforeUnload) return;
      listeningBeforeUnload = enabled;
      if (enabled) window.addEventListener('beforeunload', confirmLeave);
      else window.removeEventListener('beforeunload', confirmLeave);
    };

    const publish = () => {
      const next = { ...Object.fromEntries(handingOver.current), ...placeholders.current };
      setPendingMetas((current) =>
        JSON.stringify(current) === JSON.stringify(next) ? current : next
      );
    };

    const sync = (sends: readonly PendingSessionSend[]) => {
      const next = Object.fromEntries(
        sends.flatMap((send) =>
          send.creation ? [[getSessionRoomId(send.sessionId), send.creation] as const] : []
        )
      );
      const previous = placeholders.current;
      placeholders.current = next;
      // A placeholder that left the queue was either written or canceled. A
      // written one hands over to its repo metadata before it disappears, so an
      // open conversation never flashes "not found" while the meta watch catches up.
      for (const roomId of Object.keys(previous)) {
        if (roomId in next || handingOver.current.has(roomId)) continue;
        handingOver.current.set(roomId, previous[roomId]!);
        void Promise.resolve(runtime?.repo.getDocMeta(roomId))
          .then((found) => {
            const meta = found?.meta as SessionMeta | undefined;
            if (active && meta?.id) setDocMeta(roomId, meta);
          })
          .catch(() => undefined)
          .finally(() => {
            if (!active) return;
            handingOver.current.delete(roomId);
            publish();
          });
      }
      publish();
      setSendStatuses(deriveSessionSendStatuses(sends));
      setBeforeUnload(sends.some((send) => !send.persisted));
    };

    if (!pending) {
      placeholders.current = {};
      handingOver.current.clear();
      setPendingMetas({});
      setSendStatuses({});
      return () => {
        active = false;
        setBeforeUnload(false);
      };
    }

    sync(pending.getSnapshot());
    const unsubscribe = pending.subscribe(() => {
      if (active) sync(pending.getSnapshot());
    });

    return () => {
      active = false;
      unsubscribe();
      setBeforeUnload(false);
      placeholders.current = {};
      handingOver.current.clear();
      setPendingMetas({});
      setSendStatuses({});
    };
  }, [runtime, setDocMeta, setPendingMetas, setSendStatuses]);

  return null;
}
