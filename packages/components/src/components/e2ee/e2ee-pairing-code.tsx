import * as stylex from '@stylexjs/stylex';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { PAIRING_URL_PREFIX } from '@lody/e2ee-core/protocol';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import {
  control,
  corner,
  duration,
  ease,
  radius,
  space,
  text as type,
} from '@lody/ui/tokens/scales.stylex';
import { LedgerQrCode } from '../pages/e2ee-ledger-verification';
import { fadeOutCopy } from '@/lib/fade-out-copy';
import { prefersStillness } from '@/lib/prefers-stillness';
import { CopyCodeButton } from './e2ee-copy-code-button';
import { E2eeNamedButton } from './e2ee-named-button';
import { E2eeSwitchLabel } from './e2ee-switch-label';

const QR_SIZE = 168;
const TILE_SIZE = `calc(${QR_SIZE}px + ${space[3]} * 2)`;
const COMPACT = '@media (max-height: 448px), (max-width: 519px) and (max-height: 580px)';

const STILL = '@media (prefers-reduced-motion: reduce)';
const reveal = stylex.keyframes({ from: { opacity: 0, transform: 'scale(0.97)' } });
const appear = stylex.keyframes({ from: { opacity: 0 } });

const styles = stylex.create({
  arriving: {
    animationName: { default: reveal, [STILL]: appear },
    animationDuration: duration.regular,
    // Once the code it replaces is mostly gone.
    animationDelay: '50ms',
    animationFillMode: 'backwards',
    animationTimingFunction: ease.standard,
  },
  // A code mostly comes at once: a spinner for a few frames would only flicker.
  drawing: {
    animationName: appear,
    animationDuration: duration.fast,
    animationDelay: '240ms',
    animationFillMode: 'backwards',
  },
  modules: { position: 'relative', display: 'grid', placeItems: 'center' },
  root: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[3],
    textAlign: 'center',
  },
  compact: { gap: { default: space[3], [COMPACT]: space[1] } },
  slot: {
    zoom: { default: 1, [COMPACT]: 0.75 },
  },
  // Scanners need dark modules on a light field in every theme.
  tile: {
    position: 'relative',
    boxSizing: 'content-box',
    display: 'grid',
    placeItems: 'center',
    width: QR_SIZE,
    height: QR_SIZE,
    padding: space[3],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: '#ffffff',
    color: '#000000',
    lineHeight: 0,
  },
  // Sits on the modules; the code is drawn with enough redundancy to lose them.
  mark: {
    position: 'absolute',
    paddingInline: space[1.5],
    paddingBlock: '2px',
    borderRadius: radius.mini,
    boxShadow: '0 0 0 3px #ffffff',
    backgroundColor: '#000000',
    color: '#ffffff',
    fontSize: type.footnoteSize,
    lineHeight: type.footnoteLeading,
    fontWeight: 700,
  },
  // The two representations share a slot so neither switching nor renewing moves the controls.
  manual: {
    position: 'relative',
    display: 'grid',
    placeItems: 'center',
    minHeight: { default: TILE_SIZE, [COMPACT]: `calc(${TILE_SIZE} * 0.75)` },
    width: '100%',
  },
  code: {
    margin: 0,
    minWidth: 0,
    textWrap: 'balance',
    overflowWrap: 'anywhere',
    fontFamily: 'var(--font-mono)',
    fontSize: type.bodySize,
    lineHeight: type.headlineLeading,
    fontWeight: 500,
    letterSpacing: '0.02em',
    userSelect: 'all',
    color: colors.label,
  },
  large: {
    maxWidth: '22ch',
    textWrap: 'wrap',
    textAlign: 'start',
    fontSize: type.headlineSize,
    lineHeight: `calc(${type.titleLeading} + ${space[3]})`,
    wordSpacing: '0.15em',
  },
  actions: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[1],
    maxWidth: '100%',
  },
  copyable: { display: 'grid', justifyItems: 'center', gap: space[3] },
  carried: {
    backgroundColor: colors.secondaryBackground,
    borderRadius: radius.large,
    padding: space[4],
    gap: space[4],
  },
  carry: {
    display: 'grid',
    width: '100%',
    gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 8rem), 1fr))',
    gap: space[2],
  },
  tool: {
    paddingInline: space[1.5],
    minHeight: { default: control.small, '@media (max-width: 519px)': control.large },
  },
  placeholder: { visibility: 'hidden' },
});

/** The code that was here fades where it stood: its box centres whatever is in it. */
const fadeOut = (node: HTMLElement | null) => () => {
  if (!node?.parentElement || prefersStillness()) return;
  const copy = node.cloneNode(true) as HTMLElement; // A clone has the type of its source.
  copy.style.position = 'absolute';
  fadeOutCopy(node, copy, node.parentElement);
};

/** This device's one-time pairing code: to scan or to type on the other device, or, without
 * `onSwitch`, to carry to a browser on the same phone, where copying is the only way across. */
export function E2eePairingCode({
  code,
  testId,
  qr = false,
  copy = false,
  onSwitch,
  onNewCode,
  busy,
}: {
  /** Null while the host draws one. */
  code: string | null;
  /** Prefix of the `-qr` and `-code` automation ids. */
  testId: string;
  /** As a QR code instead of text, where `onSwitch` changes between them. */
  qr?: boolean;
  /** The text that `onSwitch` leads to can be copied, too. */
  copy?: boolean;
  /** Shows the same code as text, or as a QR code again, without issuing a new one. */
  onSwitch?: () => void;
  onNewCode: () => void;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const typed = (
    <p
      data-testid={`${testId}-code`}
      data-text-selectable=""
      {...stylex.props(styles.code, !!onSwitch && styles.large, !code && styles.placeholder)}
    >
      {onSwitch ? code?.replaceAll('-', ' ') : (code ?? 'XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX')}
    </p>
  );
  return (
    <div {...stylex.props(styles.root, onSwitch ? styles.compact : styles.carried)}>
      {qr && (
        <div
          ref={fadeOut}
          data-testid={`${testId}-qr`}
          {...stylex.props(styles.tile, styles.slot, styles.arriving)}
        >
          {code ? (
            <div key={code} ref={fadeOut} {...stylex.props(styles.modules, styles.arriving)}>
              <LedgerQrCode
                payload={PAIRING_URL_PREFIX + code.replace(/[\s-]/g, '')}
                size={QR_SIZE}
                label={t('e2ee.pairCode.qrLabel')}
                redundant
              />
              <span aria-hidden="true" {...stylex.props(styles.mark)}>
                Lody
              </span>
            </div>
          ) : (
            <span {...stylex.props(styles.drawing)}>
              <Spinner />
            </span>
          )}
        </div>
      )}
      {!onSwitch && typed}
      {onSwitch && !qr && (
        <div ref={fadeOut} {...stylex.props(styles.manual)}>
          {code ? (
            <div key={code} ref={fadeOut} {...stylex.props(styles.copyable, styles.arriving)}>
              {typed}
              {copy && <CopyCodeButton key={code} value={code} />}
            </div>
          ) : (
            <span {...stylex.props(styles.drawing)}>
              <Spinner />
            </span>
          )}
        </div>
      )}
      <div {...stylex.props(onSwitch ? styles.actions : styles.carry)}>
        {onSwitch ? (
          <E2eeNamedButton
            variant="secondary"
            size="small"
            xstyle={styles.tool}
            data-testid={`${testId}-switch-code`}
            onClick={onSwitch}
          >
            <E2eeSwitchLabel
              active={!qr}
              initial={t('e2ee.pairCode.showText')}
              alternate={t('e2ee.pairCode.showQr')}
            />
          </E2eeNamedButton>
        ) : (
          <CopyCodeButton key={code} value={code} variant="primary" size="large" />
        )}
        <E2eeNamedButton
          variant="ghost"
          size="small"
          xstyle={styles.tool}
          data-testid={`${testId}-new-code`}
          disabled={busy}
          onClick={onNewCode}
        >
          <RefreshCw size={14} aria-hidden="true" />
          {t('e2ee.pairCode.new')}
        </E2eeNamedButton>
      </div>
    </div>
  );
}
