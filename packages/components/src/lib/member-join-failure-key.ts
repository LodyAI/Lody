import {
  isLocalStorageFailure,
  isRequestUnavailable,
  localStorageFailureKey,
  requestFailureCode,
} from './e2ee-actionable-failure';
import { isWasmUnavailableError } from './e2ee-control-failure';
import { hasFailureCode } from './has-failure-code';

/** Why joining with an invitation did not go through, as a locale key. */
export function memberJoinFailureKey(cause: unknown) {
  if (isWasmUnavailableError(cause)) return 'e2ee.failure.wasmUnavailable.body';
  if (isLocalStorageFailure(cause)) return localStorageFailureKey('team');
  if (hasFailureCode(cause, 'snapshot-budget-exceeded')) return 'e2ee.team.snapshotBudgetExceeded';
  const code = requestFailureCode(cause) ?? (cause instanceof Error ? cause.message : '');
  if (code === 'already_member') return 'e2ee.team.alreadyMember';
  if (
    /^(?:e2ee_)?(?:(?:invite|invitation|member[-_]invitation|member[-_]join)[-_])?revoked$/.test(
      code
    )
  )
    return 'e2ee.team.inviteRevoked';
  if (
    /^(?:e2ee_)?(?:(?:invite|invitation|member[-_]invitation|member[-_]join|member[-_]management)[-_])?unauthorized$/.test(
      code
    )
  )
    return 'e2ee.memberJoin.refused';
  if (
    /^(?:e2ee_)?(?:invite|invitation|member[-_]invitation|member[-_]join)[-_](?:expired|invalid|not[-_]found|unavailable|rejected|used|mismatch)$/.test(
      code
    )
  )
    return 'e2ee.team.inviteExpired';
  if (isRequestUnavailable(cause)) return 'e2ee.team.error.network';
  return 'e2ee.team.retryOriginal';
}
