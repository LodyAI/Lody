import { isRequestUnavailable, requestFailureCode } from './e2ee-actionable-failure';
import { classifyE2eeControlFailure, custodyFailureMessage } from './e2ee-control-failure';
import { refusalOf } from './e2ee-pairing-refusal';

/** The message for a failed pairing step. Only an outage is `outage`; a refusal says what went
 * wrong instead of blaming the connection. */
export function pairingFailureKey(
  cause: unknown,
  /** `connectionRetry` where the next try comes by itself. */
  outage:
    | 'e2ee.accountPair.error.unavailable'
    | 'e2ee.auto.connectionRetry' = 'e2ee.accountPair.error.unavailable'
): string {
  const refusal = refusalOf(cause);
  if (refusal) return `e2ee.accountPair.error.${refusal}`;
  const code = requestFailureCode(cause)?.replace(/^e2ee_/, '');
  if (code === 'pairing-unavailable' || code === 'account_pairing_disabled')
    return 'e2ee.accountPair.error.pairing-unavailable';
  const custody = custodyFailureMessage(classifyE2eeControlFailure(cause).kind);
  if (custody) return custody;
  return code === 'closed' || isRequestUnavailable(cause)
    ? outage
    : 'e2ee.accountPair.error.failed';
}
