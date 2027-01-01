import { Result } from 'effect';
import { parsePairingString } from '@lody/e2ee-core/protocol';

/** Checks a typed or scanned code locally, before any network request; the host
 * parses it again and owns the secret. The decoded bytes are wiped at once. */
export function localCodeError(input: string): string | null {
  const parsed = parsePairingString(input);
  if (Result.isSuccess(parsed)) {
    parsed.success.fill(0);
    return null;
  }
  return `e2ee.accountPair.code.${parsed.failure.code}`;
}
