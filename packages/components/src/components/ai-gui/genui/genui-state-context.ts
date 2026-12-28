import { createContext } from 'react';
import type { GenuiSurfaceStateReport } from './genui-state-feedback';

/**
 * Host hook for user-modified ` ```genui ` surface state. A surface calls this
 * only after a user interaction mutates one or more state slots, so the next
 * turn can see the reader's chosen parameters without repeating untouched defaults.
 */
export const GenuiStateContext = createContext<((report: GenuiSurfaceStateReport) => void) | null>(
  null
);
