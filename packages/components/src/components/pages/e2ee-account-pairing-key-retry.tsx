import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { space } from '@lody/ui/tokens/scales.stylex';

const styles = stylex.create({
  retryAlert: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    paddingInline: space[4],
    paddingBlock: space[2],
    fontSize: 'var(--text-sm)',
    lineHeight: 'var(--text-sm--line-height)',
  },
});

/** The key request after a join failed: says so, and asks again only when the user does. */
export function E2eeAccountPairingKeyRetry(props: { onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <div role="alert" {...stylex.props(styles.retryAlert)}>
      <span>{t('e2ee.accountPair.request.keyFailed')}</span>
      <Button variant="secondary" size="small" onClick={props.onRetry}>
        {t('e2ee.accountPair.request.keyRetry')}
      </Button>
    </div>
  );
}
