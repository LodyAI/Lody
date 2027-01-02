import * as stylex from '@stylexjs/stylex';
import { Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { copyTextToClipboard } from '@/lib/clipboard';
import { E2eeDrawnCheck } from './e2ee-drawn-check';
import { E2eeSwitchLabel } from './e2ee-switch-label';

const styles = stylex.create({
  muted: { color: colors.secondaryLabel, margin: 0 },
  placeholder: { visibility: 'hidden' },
});

export function CopyCodeButton({
  value,
  label,
  variant = 'secondary',
  size = 'small',
}: {
  value: string | null;
  /** What it copies, when that is not a pairing code. */
  label?: string;
  variant?: 'primary' | 'secondary';
  /** `large` where copying is the page's main answer. */
  size?: 'small' | 'large';
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <>
      <Button
        variant={variant}
        size={size}
        disabled={value === null}
        xstyle={value === null && styles.placeholder}
        onClick={() => {
          if (value === null) return;
          clearTimeout(timer.current);
          void copyTextToClipboard(value).then(
            () => {
              setStatus('copied');
              timer.current = setTimeout(() => setStatus('idle'), 2000);
            },
            () => setStatus('failed')
          );
        }}
      >
        {status === 'copied' ? <E2eeDrawnCheck size={14} /> : <Copy size={14} aria-hidden="true" />}
        <E2eeSwitchLabel
          active={status === 'copied'}
          initial={label ?? t('e2ee.accountPair.copyCode')}
          alternate={t('e2ee.accountPair.copied')}
        />
      </Button>
      {status === 'failed' && (
        <p role="status" {...stylex.props(styles.muted)}>
          {t('e2ee.accountPair.copyFailed')}
        </p>
      )}
    </>
  );
}
