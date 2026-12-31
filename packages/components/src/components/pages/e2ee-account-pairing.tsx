import * as stylex from '@stylexjs/stylex';
import { Result } from 'effect';
import { useTranslation } from 'react-i18next';
import {
  derivePairingKeys,
  disposePairingKeys,
  parsePairingString,
} from '@lody/e2ee-core/protocol';
import { Button } from '@lody/ui/button';
import { space } from '@lody/ui/tokens/scales.stylex';
import { bytesToHex } from '@/lib/e2ee-ledger-history';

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
