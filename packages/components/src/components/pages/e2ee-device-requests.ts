import { createContext, useContext } from 'react';

/** The account's waiting device requests, as the application-level inbox sees them. */
export type E2eeDeviceRequestsUi = {
  count: number;
  /** Opens the inbox list. */
  open: () => void;
  /** Opens the single waiting request directly, otherwise the inbox list. */
  review: () => void;
};
export const E2eeDeviceRequestsContext = createContext<E2eeDeviceRequestsUi | null>(null);
/** Null outside the inbox (a host without automatic pairing). */
export const useE2eeDeviceRequests = () => useContext(E2eeDeviceRequestsContext);
