import { accountPairingErrorCode } from '@lody/platform';
import { requestFailureCode } from './e2ee-actionable-failure';

/** What the service or the host refused about a pairing request. Null for an outage and
 * everything else that says nothing about the request itself. */
export const refusalOf = (cause: unknown) =>
  accountPairingErrorCode(cause) ?? accountPairingErrorCode({ code: requestFailureCode(cause) });
