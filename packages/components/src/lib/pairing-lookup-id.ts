import { Result } from 'effect';
import {
  derivePairingKeys,
  disposePairingKeys,
  parsePairingString,
} from '@lody/e2ee-core/protocol';
import { bytesToHex } from '@/lib/e2ee-ledger-history';

/** The public request identity of a code, for cancelling exactly the request sent under it. */
export function pairingLookupId(input: string): string | null {
  const secret = parsePairingString(input);
  if (Result.isFailure(secret)) return null;
  const keys = derivePairingKeys(secret.success);
  secret.success.fill(0);
  if (Result.isFailure(keys)) return null;
  const id = bytesToHex(keys.success.lookupId);
  disposePairingKeys(keys.success);
  return id;
}
