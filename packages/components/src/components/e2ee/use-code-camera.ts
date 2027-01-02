import { useRef, useState } from 'react';
import { localCodeError } from '@/lib/e2ee-local-code-error';
import { useQrCamera } from '../pages/e2ee-ledger-verification';

/** The camera, pointed at the code another device shows. It stays on after each code, which
 * may turn out to be the wrong one. */
export function useCodeCamera(active: boolean, busy: boolean, onCode: (code: string) => void) {
  /** The camera reads the same code many times a second; each one is answered once. */
  const read = useRef<string | null>(null);
  /** The last code, while it is none of Lody's. */
  const [unknown, setUnknown] = useState<string | null>(null);
  const { video, state, retry } = useQrCamera(active, (text) => {
    if (busy || text === read.current) return false;
    read.current = text;
    const wrong = localCodeError(text) !== null;
    setUnknown(wrong ? text : null);
    if (!wrong) onCode(text.trim());
    return false;
  });
  return {
    video,
    state,
    retry,
    blocked: state === 'denied' || state === 'unavailable',
    unknown,
    reset: () => {
      read.current = null;
      setUnknown(null);
    },
  };
}
