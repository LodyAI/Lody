import * as stylex from '@stylexjs/stylex';
import { LockKeyhole } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { control, space, text } from '@lody/ui/tokens/scales.stylex';
import { moveDialogStep } from '@/lib/move-dialog-step';
import { Dialog } from '@/ui/dialog';
import { E2eeAllowDevice } from '../e2ee/e2ee-allow-device';
import { E2eeDeviceNotLetIn } from '../e2ee/e2ee-device-not-let-in';
import { E2eeDevicePartlyLetIn } from '../e2ee/e2ee-device-partly-let-in';
import { E2eeNamedButton } from '../e2ee/e2ee-named-button';
import { E2eeOtherWays, type E2eeOtherWay } from '../e2ee/e2ee-other-ways';
import { E2eePairingCode } from '../e2ee/e2ee-pairing-code';
import { E2eeProblemLine } from '../e2ee/e2ee-problem-line';
import { E2eeRequestOver } from '../e2ee/e2ee-request-over';
import { E2eeSendingKeys } from '../e2ee/e2ee-sending-keys';
import { E2eeSwitchLabel } from '../e2ee/e2ee-switch-label';
import type { useAddPhone } from './e2ee-add-phone';

const SHORT = '@media (min-width: 420px) and (max-height: 379px)';
const COMPACT = '@media (max-height: 448px)';

const styles = stylex.create({
  pairing: {
    display: 'grid',
    gridTemplateColumns: {
      default: 'minmax(0, 1fr)',
      [SHORT]: 'minmax(152px, 1fr) minmax(0, 1fr)',
    },
    columnGap: space[3],
    rowGap: { default: space[4], [COMPACT]: space[2] },
    overflowWrap: 'anywhere',
  },
  header: {
    alignSelf: { default: 'auto', [SHORT]: 'end' },
    gap: space[1.5],
  },
  code: {
    gridColumn: { default: 'auto', [SHORT]: '1' },
    gridRow: { default: 'auto', [SHORT]: '1 / 3' },
    placeSelf: 'center',
    width: '100%',
  },
  note: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  warning: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[1.5],
    marginBlockStart: space[2],
    minHeight: `calc(2 * ${text.subheadlineLeading})`,
    textAlign: 'center',
  },
  alternatives: {
    flexDirection: { default: 'row-reverse', [SHORT]: 'column' },
    justifyContent: 'space-between',
    alignSelf: { default: 'center', [SHORT]: 'start' },
  },
  phoneChoices: { flexDirection: 'column', gap: space[1] },
  choice: {
    minHeight: {
      default: control.medium,
      '@media (pointer: coarse)': `calc(${control.large} + ${space[2]})`,
    },
    paddingInline: space[2],
  },
});

/** This device's code for a phone to scan, and what follows once the phone did. */
export function E2eeAddPhoneSteps({
  phone,
  asked,
  workspaceName,
  email,
  onPasteFromApp,
  onNoLody,
  onTheirCode,
  onNotMine,
  onClose,
}: {
  phone: ReturnType<typeof useAddPhone>;
  /** A phone announced itself, so this says why the code is here. */
  asked: boolean;
  /** What to open on the phone. */
  workspaceName: string;
  email: string;
  /** The phone in hand has the app, too, and its code. */
  onPasteFromApp?: () => void;
  onNoLody: () => void;
  /** The phone shows a code itself, as the app in the store does. */
  onTheirCode: () => void;
  onNotMine: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [qr, setQr] = useState(true);
  const { phase, answering } = phone;
  const error = phone.error && t(phone.error);
  if (phase.kind === 'sent' || answering === 'allow') return <E2eeSendingKeys />;
  if (phase.kind === 'declined' || answering === 'refuse')
    return <E2eeDeviceNotLetIn email={email} onAgain={phone.begin} onClose={onClose} />;
  if (phase.kind === 'confirm')
    return (
      <E2eeAllowDevice
        phone
        deviceName={phase.preview.deviceName}
        requestedAt={phase.preview.requestedAt}
        expiresAt={phase.preview.expiresAt}
        place={phase.preview.approximateLocation}
        workspaces={phase.preview.workspaces}
        excluded={phone.excluded}
        onToggle={phone.toggle}
        unavailable={phase.preview.unavailable.length}
        error={error}
        refuseOnly={phone.refused}
        onAllow={(chosen) => void phone.allow(chosen)}
        onRefuse={() => void phone.refuse()}
        testId="e2ee-add-phone"
      />
    );
  if (phase.kind === 'partial')
    return (
      <E2eeDevicePartlyLetIn
        deviceName={phase.preview.deviceName}
        workspaces={phase.preview.workspaces}
        result={phase.result}
        error={error}
        onAgain={() => void phone.allow(phase.chosen)}
        onClose={onClose}
        againTestId="e2ee-add-phone-retry"
      />
    );
  if (phase.kind === 'ended')
    return (
      <E2eeRequestOver
        title={t(phase.shown ? 'e2ee.addPhone.ended.title' : 'e2ee.addPhone.ended.none')}
        reason={t(phase.reason)}
        againLabel={t('e2ee.addPhone.newCode')}
        againTestId="e2ee-add-phone-new-code"
        onAgain={phone.begin}
        onClose={onClose}
      />
    );
  const ways: E2eeOtherWay[] = [
    {
      label: t(onPasteFromApp ? 'e2ee.letIn.otherPhoneHasCode' : 'e2ee.letIn.phoneHasCode'),
      testId: 'e2ee-approval-type-code',
      onPress: onTheirCode,
    },
    ...(asked
      ? []
      : [
          {
            label: t('e2ee.addPhone.scan.notYet'),
            testId: 'e2ee-add-phone-no-lody',
            onPress: onNoLody,
          },
        ]),
  ];
  return (
    <div ref={moveDialogStep} {...stylex.props(styles.pairing)}>
      <Dialog.Header xstyle={styles.header}>
        <Dialog.Title>
          {asked ? t('e2ee.letIn.showTo', { workspace: workspaceName }) : t('e2ee.addPhone.action')}
        </Dialog.Title>
        <Dialog.Description aria-live="polite">
          <E2eeSwitchLabel
            active={!qr}
            initial={t('e2ee.addPhone.scan.text', { action: t('e2ee.letIn.scan') })}
            alternate={t('e2ee.addPhone.scan.text', { action: t('e2ee.letIn.type') })}
          />
        </Dialog.Description>
        {!asked && (
          <p {...stylex.props(styles.note)}>
            {t('e2ee.addPhone.scan.note', { workspace: workspaceName, email })}
          </p>
        )}
      </Dialog.Header>
      <div {...stylex.props(styles.code)}>
        <E2eePairingCode
          testId="e2ee-add-phone"
          code={phase.kind === 'showing' ? phase.offer.pairingString : null}
          qr={qr}
          onSwitch={() => setQr(!qr)}
          onNewCode={phone.begin}
          busy={phase.kind === 'creating'}
        />
        {/* In one place, so a check that fails for a moment never moves the code. */}
        <div {...stylex.props(styles.note, styles.warning)}>
          {error ? (
            <E2eeProblemLine>{error}</E2eeProblemLine>
          ) : (
            <>
              <LockKeyhole size={12} aria-hidden="true" />
              {t('e2ee.pairCode.private')}
            </>
          )}
        </div>
      </div>
      <Dialog.Footer
        xstyle={[styles.alternatives, asked && !!onPasteFromApp && styles.phoneChoices]}
      >
        {onPasteFromApp && (
          <E2eeNamedButton
            variant="secondary"
            size="medium"
            xstyle={styles.choice}
            data-testid="e2ee-paste-from-app"
            onClick={onPasteFromApp}
          >
            {t('e2ee.moveToApp.phone.enter')}
          </E2eeNamedButton>
        )}
        <E2eeOtherWays xstyle={styles.choice} ways={ways} />
        {asked && (
          <E2eeNamedButton
            variant="ghost"
            size="medium"
            xstyle={styles.choice}
            data-testid="e2ee-approval-not-mine"
            onClick={onNotMine}
          >
            {t('e2ee.letIn.decline')}
          </E2eeNamedButton>
        )}
      </Dialog.Footer>
    </div>
  );
}
