import type { ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { LODY_APP_STORE_URL } from '@/lib/lody-urls';
import { E2eeDeviceCodeStep } from './e2ee-device-code-step';
import { E2eeDownloadLink } from './e2ee-download-link';
import { E2eeGuideSteps } from './e2ee-guide-steps';
import { E2eeNewComputerGuide } from './e2ee-new-computer-guide';

/** Whose code it is: another phone's, another computer's, or the app's on this device. */
export type CodePurpose = 'phone' | 'computer' | 'app';

/** Asks for the other device's code, in the words of what the person is doing. */
export function E2eeAskForCode({
  purpose,
  asked,
  getApp,
  handheld,
  canScan,
  canShowCode,
  workspaceName,
  email,
  ...step
}: {
  purpose: CodePurpose;
  /** That device announced itself, so this says why the question is here. */
  asked: boolean;
  /** The person chose to install the app, rather than bringing its code here. */
  getApp?: boolean;
  handheld: boolean;
  /** The camera can read the code, except the app's on this very phone. */
  canScan: boolean;
  /** `links` has the button that shows a phone this device's code instead. */
  canShowCode: boolean;
  /** What to open on that device. */
  workspaceName: string;
  email: string;
} & Omit<ComponentProps<typeof E2eeDeviceCodeStep>, 'scan' | 'typed' | 'action' | 'handheld'>) {
  const { t } = useTranslation();
  if (purpose === 'app') {
    const place = handheld ? 'phone' : 'computer';
    const paste = handheld
      ? [
          t('e2ee.moveToApp.phone.otherWays', { otherWays: t('e2ee.step.otherWays') }),
          t('e2ee.moveToApp.phone.inBrowser', { inBrowser: t('e2ee.openHere.inBrowser') }),
          t('e2ee.moveToApp.phone.paste'),
        ]
      : [t('e2ee.moveToApp.computer.paste')];
    if (handheld && !getApp) {
      return (
        <E2eeDeviceCodeStep
          {...step}
          typed={{
            title: t('e2ee.moveToApp.phone.enter'),
            before: <E2eeGuideSteps steps={paste} />,
          }}
        />
      );
    }
    return (
      <E2eeDeviceCodeStep
        {...step}
        typed={{
          title: t(`e2ee.moveToApp.${place}.title`),
          before: (
            <E2eeGuideSteps
              steps={[
                t(`e2ee.moveToApp.${place}.get`),
                handheld
                  ? t('e2ee.letIn.signInOpen', { email, workspace: workspaceName })
                  : t('e2ee.moveToApp.computer.signIn', { email }),
                ...paste,
              ]}
            />
          ),
        }}
        action={
          <Button
            data-testid="e2ee-move-to-app-get"
            render={<E2eeDownloadLink {...(handheld && { href: LODY_APP_STORE_URL })} />}
          >
            {t(handheld ? 'e2ee.moveToApp.phone.store' : 'e2ee.team.downloadDesktop')}
          </Button>
        }
      />
    );
  }
  const phone = purpose === 'phone';
  const notLody = t(`e2ee.letIn.notLody.${purpose}`);
  if (asked)
    return (
      <E2eeDeviceCodeStep
        {...step}
        handheld={handheld}
        scan={
          canScan
            ? {
                title: t(phone ? 'e2ee.addPhone.scanTheirs.title' : 'e2ee.letIn.askedComputer'),
                text: t('e2ee.letIn.scanTo', { workspace: workspaceName }),
                notLody,
              }
            : undefined
        }
        typed={{
          title: t(phone ? 'e2ee.addPhone.type.title' : 'e2ee.letIn.askedComputer'),
          text: phone ? t('e2ee.letIn.typeTo', { workspace: workspaceName }) : undefined,
          before: !phone && (
            <E2eeGuideSteps
              steps={[
                t('e2ee.letIn.typeToComputer', { action: t('e2ee.pairCode.showText') }),
                t('e2ee.letIn.enterHere', { workspace: workspaceName }),
              ]}
            />
          ),
          // Switching from a QR code or camera is explicit. An unsolicited input must not steal focus.
          autoFocus: (handheld && canScan) || (phone && canShowCode),
        }}
      />
    );
  const guide = !phone && <E2eeNewComputerGuide email={email} workspaceName={workspaceName} />;
  return (
    <E2eeDeviceCodeStep
      {...step}
      handheld={handheld}
      scan={
        canScan
          ? {
              title: t(phone ? 'e2ee.addPhone.scanTheirs.title' : 'e2ee.addComputer.scan.title'),
              guide,
              note: t('e2ee.letIn.neverScan'),
              notLody,
            }
          : undefined
      }
      typed={{
        title: t(phone ? 'e2ee.addPhone.type.title' : 'e2ee.addComputer.type.title'),
        guide,
      }}
    />
  );
}
