import type { RoostNativeClient } from '@loro-dev/roost-node';
import { reportRoostHistoryFailure } from './roost-history-diagnostics';

export async function closeRoostNativeClient(client: RoostNativeClient): Promise<void> {
  try {
    await client.close();
  } catch (error) {
    const failure = client.failure;
    if (!failure || error !== failure) {
      reportRoostHistoryFailure(error, { stage: 'close' });
      throw error;
    }
    // A failed close can still release the SQLite handle when the worker exits.
    const { code } = await client.exited;
    reportRoostHistoryFailure(error, { stage: 'close', exitCode: code });
  }
}
