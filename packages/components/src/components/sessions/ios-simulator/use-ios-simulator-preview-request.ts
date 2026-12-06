import { useEffect, useRef } from 'react';

const seen = (s: Storage, k: string, id: string): boolean => {
  try {
    if (s.getItem(k) === id) return true;
    s.setItem(k, id);
  } catch {}
  return false;
};

export function useIosSimulatorPreviewRequest(
  sessionId: string | undefined,
  requestId: string | undefined,
  enabled: boolean,
  onOpen: (() => void) | undefined,
  persistence: 'tab' | 'device' = 'tab'
) {
  const consumed = useRef(new Map<string, string>());
  useEffect(() => {
    if (!enabled || !sessionId || !requestId || !onOpen) return;
    if (consumed.current.get(sessionId) === requestId) return;
    consumed.current.set(sessionId, requestId);
    const key = `lody:simulator-preview-request:${sessionId}`;
    if (persistence === 'device' && seen(localStorage, key, requestId)) return;
    if (!seen(sessionStorage, key, requestId)) onOpen();
  }, [sessionId, requestId, enabled, onOpen, persistence]);
}
