import os from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Sorbet's own store location: `SORBET_DATA_DIR`, then `~/.sorbet`, matching
 * `@sorbetai/control` and `@sorbetai/acp`. Lody never supplies a custom Sorbet data
 * directory or migrates legacy `<LodyDataDir>/sorbet` stores, so the user's Sorbet
 * state is shared with standalone Sorbet and across every Lody workspace on this machine.
 */
export function getSorbetDataDirectory(): string {
  return resolve(process.env.SORBET_DATA_DIR ?? join(os.homedir(), '.sorbet'));
}
