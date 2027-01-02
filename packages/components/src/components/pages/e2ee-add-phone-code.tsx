import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { CopyCodeButton, qrPayload } from './e2ee-account-pairing';
import { LedgerQrCode } from './e2ee-ledger-verification';
import { clock } from './e2ee-pairing-shared';

const QR_SIZE = 208;
const SLOT_HEIGHT = `calc(${QR_SIZE}px + ${space[4]} * 2)`;

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[3],
    textAlign: 'center',
  },
  // Both views and the wait for a code take the same room, so the controls stay in place.
  slot: { display: 'grid', placeItems: 'center', width: '100%', minHeight: SLOT_HEIGHT },
  // Scanners need dark modules on a light field in every theme.
  tile: {
    boxSizing: 'border-box',
    display: 'grid',
    placeItems: 'center',
    width: SLOT_HEIGHT,
    height: SLOT_HEIGHT,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: '#ffffff',
    color: '#000000',
  },
  typed: { display: 'grid', justifyItems: 'center', gap: space[4] },
  code: {
    margin: 0,
    maxWidth: '20ch',
    fontFamily: 'var(--font-mono)',
    fontSize: text.titleSize,
    lineHeight: 1.6,
    fontWeight: 500,
    overflowWrap: 'anywhere',
    userSelect: 'all',
    color: colors.label,
  },
  notes: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  // A gap, not a space: Chinese and Japanese take none between sentences.
  note: {
    display: 'flex',
    flexWrap: 'wrap',
    justifyContent: 'center',
    columnGap: space[1],
    margin: 0,
  },
  expiry: { margin: 0, fontVariantNumeric: 'tabular-nums' },
  waiting: { visibility: 'hidden' },
});

/** This computer's one-time code, to scan with the phone or to type on it. */
export function E2eeAddPhoneCode({
  code,
  asText,
  secondsLeft,
  onSwitch,
  onCancel,
  children,
}: {
  /** Null while the host makes one. */
  code: string | null;
  asText: boolean;
  secondsLeft: number | null;
  /** Shows the same code the other way, without issuing a new one. */
  onSwitch: () => void;
  onCancel: () => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div {...stylex.props(styles.root)}>
      <div {...stylex.props(styles.slot)}>
        {code === null || !asText ? (
          <div {...stylex.props(styles.tile)}>
            {code === null ? (
              <Spinner />
            ) : (
              <LedgerQrCode
                payload={qrPayload(code)}
                size={QR_SIZE}
                label={t('e2ee.addPhone.qrLabel')}
              />
            )}
          </div>
        ) : (
          <div {...stylex.props(styles.typed)}>
            <p
              data-testid="e2ee-add-phone-code"
              data-text-selectable=""
              {...stylex.props(styles.code)}
            >
              {code}
            </p>
            <CopyCodeButton value={code} />
          </div>
        )}
      </div>
      {code === null ? (
        <Button
          variant="secondary"
          size="small"
          data-testid="e2ee-add-phone-cancel"
          onClick={onCancel}
        >
          {t('common.cancel')}
        </Button>
      ) : (
        <Button
          variant="secondary"
          size="small"
          data-testid="e2ee-add-phone-switch-code"
          onClick={onSwitch}
        >
          {t(asText ? 'e2ee.pairCode.showQr' : 'e2ee.pairCode.showText')}
        </Button>
      )}
      <div {...stylex.props(styles.notes)}>
        <p {...stylex.props(styles.note)}>
          <span>{t('e2ee.addPhone.show.next')}</span>
          <span>{t('e2ee.pairCode.private')}</span>
        </p>
        <p {...stylex.props(styles.expiry, secondsLeft === null && styles.waiting)}>
          {t('e2ee.auto.expiresIn', { time: clock(secondsLeft ?? 0) })}
        </p>
      </div>
      {children}
    </div>
  );
}
