/** Account-bound announcement of a new device's request. Discovery only: approval needs the
 * pairing code the new device shows, which never reaches the relay. */
export type E2eeAutomaticPairingContext = {
  version: 1;
  id: string;
  accountId: string;
  workspaceId: string;
  genesisHash: string;
  deviceName: string;
  expiresAt: number;
};
/** One announced request and its advisory terminal state. No pairing secret reaches the relay. */
export type E2eeAutomaticPairingRecord = {
  context: E2eeAutomaticPairingContext;
  state: 'pending' | 'approved' | 'declined' | 'cancelled';
};
/** One bounded relay command: announce a context, or record a terminal state. */
export type E2eeAutomaticPairingCommand = {
  id: string;
  context?: E2eeAutomaticPairingContext;
  terminal?: 'approved' | 'declined' | 'cancelled';
};
