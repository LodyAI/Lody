import type { i18n as I18n, TFunction } from 'i18next';
import { isE2eeActionTimeoutError } from '../providers/cloud-e2ee-workspaces';
import {
  e2eeCreateRefusalMessageKey,
  e2eeCreateRefusalReasonKey,
  e2eeCreationErrorCode,
  isE2eeCreationNotEnabled,
} from './create-e2ee-workspace';
import { isLocalStorageFailure, localStorageFailureKey } from './e2ee-actionable-failure';
import { isWasmUnavailableError } from './e2ee-control-failure';

/** Why an encrypted workspace could not be created. */
export function e2eeCreateErrorMessage(err: unknown, t: TFunction, i18n: I18n): string {
  if (isWasmUnavailableError(err)) return t('e2ee.failure.wasmUnavailable.body');
  if (isE2eeCreationNotEnabled(err)) return t('e2ee.create.notEnabled');
  if (isE2eeActionTimeoutError(err)) return t('e2ee.create.timeout');
  if (isLocalStorageFailure(err)) return t(localStorageFailureKey('create'));
  const code = e2eeCreationErrorCode(err);
  const reasonKey = e2eeCreateRefusalReasonKey(code, i18n);
  return reasonKey
    ? t(e2eeCreateRefusalMessageKey(code), { code: t(reasonKey) })
    : t('e2ee.create.failed');
}
