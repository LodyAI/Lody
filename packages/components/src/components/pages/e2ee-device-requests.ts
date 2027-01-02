import { createContext, useContext } from 'react';

/** A device waiting for an answer that no window asks for right now. */
export type E2eeWaitingDevice = {
  phone: boolean;
  /** Its request was checked under its code, so it has a name and the workspaces it wants.
   * Before that only the kind of device is known. */
  checked?: { name: string; workspaces: string };
  /** The workspace it was opened for. */
  workspaceName: string;
  /** Opens the question: this device's code for a phone, or asking for the other one's. */
  review: () => void;
  /** Straight to the camera, where this device has one and the code is still to be entered. */
  scan?: () => void;
  /** Straight to typing that code instead. Present with `scan`. */
  type?: () => void;
  /** Absent once it was allowed and only the keys are missing. */
  refuse?: () => void;
};

/** The account's waiting device requests, as the application-level inbox sees them. */
export type E2eeDeviceRequestsUi = {
  count: number;
  /** Opens the single waiting request directly, otherwise the inbox list. */
  review: () => void;
  /** The one to ask about next; absent while none waits or its question is open. */
  waiting?: E2eeWaitingDevice;
  /** Starts letting a phone in from this device. Absent where this device cannot. */
  addPhone?: () => void;
  /** Starts letting a computer in from this device. Absent where this device cannot. */
  addComputer?: () => void;
  /** Browser only: starts moving to the app on this same device. */
  moveToApp?: () => void;
};
export const E2eeDeviceRequestsContext = createContext<E2eeDeviceRequestsUi | null>(null);
/** Null outside the inbox (a host without automatic pairing). */
export const useE2eeDeviceRequests = () => useContext(E2eeDeviceRequestsContext);
