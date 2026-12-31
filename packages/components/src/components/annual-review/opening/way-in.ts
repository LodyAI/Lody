import { createContext } from 'react';

/** How far the way in has come, for whatever would stall it. Without a dive it is always over. */
export type WayIn = 'sinking' | 'sunk' | 'over';

export const WayInContext = createContext<WayIn>('over');
