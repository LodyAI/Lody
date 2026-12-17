import { Alert } from '@lody/ui/alert';
import { useTranslation } from 'react-i18next';

/** Shared fail-closed guidance card when WebAssembly private-key cryptography is unavailable. */
export function E2eeWasmUnavailableCard() {
  const { t } = useTranslation();
  return (
    <Alert.Root
      tone="danger"
      data-failure-kind="wasm-unavailable"
      data-testid="e2ee-wasm-unavailable-card"
    >
      <Alert.Title>{t('e2ee.failure.wasmUnavailable.title')}</Alert.Title>
      <Alert.Description>{t('e2ee.failure.wasmUnavailable.body')}</Alert.Description>
    </Alert.Root>
  );
}
