import { recoveryAvailabilityMessage } from '@/lib/e2ee-actionable-failure';
import type { RecoveryUnlockMethod } from './recovery-port';

export const isRecoveryWasmUnavailableCode = (code: string) =>
  code.includes('wasm-unavailable') || code.includes('wasm_unavailable');

/** The sentence for a failed recovery operation. Codes may arrive wrapped, so they are
 * searched for rather than compared. */
export const recoveryErrorKey = (code: string, method?: RecoveryUnlockMethod) =>
  isRecoveryWasmUnavailableCode(code)
    ? 'e2ee.failure.wasmUnavailable.body'
    : (recoveryAvailabilityMessage(code) ??
      (code.includes('e2ee_recovery_disabled')
        ? 'e2ee.recovery.disabled'
        : code.includes('e2ee_recovery_mobile-bundle')
          ? 'e2ee.recovery.mobileBundle'
          : code.includes('e2ee_recovery_prf-unavailable')
            ? 'e2ee.recovery.passkeyUnsupported'
            : code.includes('e2ee_recovery_last-method')
              ? 'e2ee.recovery.lastMethod'
              : code.includes('e2ee_recovery_replacing')
                ? 'e2ee.recovery.replacingElsewhere'
                : code.includes('e2ee_recovery_exists')
                  ? 'e2ee.recovery.exists'
                  : /e2ee_recovery_(?:authentication|invalid-input)/.test(code)
                    ? method === 'password'
                      ? 'e2ee.recovery.wrongPassword'
                      : method === 'passkey'
                        ? 'e2ee.recovery.wrongPasskey'
                        : 'e2ee.recovery.wrongFile'
                    : 'e2ee.recovery.failed'));
