import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Globe, Laptop, ScanLine, Smartphone } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { space } from '@lody/ui/tokens/scales.stylex';
import { E2eeGuideSteps } from './e2ee-guide-steps';
import { E2eeNamedButton } from './e2ee-named-button';
import { E2eeOtherScreenArt } from './e2ee-illustrations';
import { E2eeOtherWays, type E2eeOtherWay } from './e2ee-other-ways';
import { E2eeStep } from './e2ee-step';
import { E2eeSwitchLabel } from './e2ee-switch-label';

const styles = stylex.create({
  art: { display: 'grid', justifyItems: 'center', marginBlock: 'auto' },
  locations: {
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    alignItems: 'center',
    gap: space[2],
    marginTop: space[2],
  },
});

/** The first thing a device says that can't open the workspace: which of the person's other
 * devices lets it in. A phone scans the code that one shows, a computer shows its own. */
export function E2eeOpenHereStep({
  form,
  workspaceName,
  code,
  asText,
  status,
  passkey,
  onScan,
  onType,
  onStuck,
  onInBrowser,
  guideFor,
  ways,
}: {
  form: 'phone' | 'computer';
  /** Undefined until the account's list or the request names it. */
  workspaceName: string | undefined;
  /** This computer's own code. */
  code?: ReactNode;
  asText: boolean;
  /** What it waits for, or what went wrong. */
  status?: ReactNode;
  /** The way around the other device. */
  passkey?: ReactNode;
  onScan: () => void;
  /** The other device's guidance names this button, so it never hides in a menu. */
  onType: () => void;
  /** The other device does not ask by itself. */
  onStuck: () => void;
  /** This phone's own browser opens the workspace, so there is no code to scan. */
  onInBrowser?: () => void;
  /** When showing the instructions, identify the account to use on the other device. */
  guideFor?: string;
  ways: readonly E2eeOtherWay[];
}) {
  const { t } = useTranslation();
  const phone = form === 'phone';
  const canGuide = phone || Boolean(code);
  const workspace = workspaceName || t('e2ee.join.unnamed');
  return (
    <E2eeStep
      testId={guideFor ? 'e2ee-make-it-appear' : 'e2ee-open-here'}
      title={
        guideFor
          ? t(`e2ee.openHere.guide.title.${form}`)
          : t(`e2ee.openHere.start.title.${form}`, { workspace })
      }
      text={
        !guideFor &&
        canGuide &&
        (phone ? (
          t('e2ee.openHere.start.text.phone', { workspace })
        ) : (
          <E2eeSwitchLabel
            active={asText}
            initial={t('e2ee.openHere.start.text.computer')}
            alternate={t('e2ee.openHere.start.manual')}
          />
        ))
      }
      actions={
        (phone || passkey) && (
          <>
            {phone && (
              <E2eeNamedButton size="large" data-testid="e2ee-scan-join" onClick={onScan}>
                <ScanLine size={16} aria-hidden="true" />
                {t('e2ee.letIn.scan')}
              </E2eeNamedButton>
            )}
            {onInBrowser && (
              <E2eeNamedButton
                size="large"
                variant="secondary"
                data-testid="e2ee-opens-in-browser"
                onClick={onInBrowser}
              >
                <Globe size={16} aria-hidden="true" />
                {t('e2ee.openHere.inBrowser')}
              </E2eeNamedButton>
            )}
            {passkey}
          </>
        )
      }
      links={
        <>
          {phone && (
            <Button
              variant="ghost"
              size="medium"
              data-testid="e2ee-scan-join-type"
              onClick={onType}
            >
              {t('e2ee.letIn.type')}
            </Button>
          )}
          {!phone && canGuide && !guideFor && (
            <Button
              variant="ghost"
              size="medium"
              data-testid="e2ee-open-here-stuck"
              onClick={onStuck}
            >
              {t('e2ee.openHere.nothingThere')}
            </Button>
          )}
          <E2eeOtherWays ways={ways} />
        </>
      }
    >
      {guideFor && canGuide ? (
        <E2eeGuideSteps
          steps={[
            {
              title: t(`e2ee.openHere.guide.open.${form}`, { workspace }),
              detail: t('e2ee.openHere.guide.signIn', { email: guideFor }),
            },
            {
              title: t('e2ee.openHere.guide.menu'),
              detail: (
                <span {...stylex.props(styles.locations)}>
                  <Laptop size={16} aria-hidden="true" />
                  <span>{t('e2ee.openHere.guide.computer')}</span>
                  <Smartphone size={16} aria-hidden="true" />
                  <span>{t('e2ee.openHere.guide.phone')}</span>
                </span>
              ),
            },
            {
              title: t('e2ee.openHere.guide.select', {
                action: t(phone ? 'e2ee.addPhone.action' : 'e2ee.setup.addComputer'),
              }),
              detail: phone
                ? t('e2ee.openHere.guide.use.phone', { action: t('e2ee.addPhone.install.has') })
                : t('e2ee.openHere.guide.use.computer'),
            },
          ]}
        />
      ) : (
        phone && (
          <div {...stylex.props(styles.art)}>
            <E2eeOtherScreenArt showing="code" />
            <Button
              variant="link"
              size="medium"
              data-testid="e2ee-open-here-stuck"
              onClick={onStuck}
            >
              {t('e2ee.openHere.noCode')}
            </Button>
          </div>
        )
      )}
      {code}
      {status}
    </E2eeStep>
  );
}
