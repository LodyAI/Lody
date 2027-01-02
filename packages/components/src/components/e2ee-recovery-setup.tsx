import * as stylex from '@stylexjs/stylex';
import { FileDown, KeyRound } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert } from '@lody/ui/alert';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { radius, space } from '@lody/ui/tokens/scales.stylex';
import { useDelayedFlag } from '@/hooks/use-delayed-flag';
import { useIsHandheldScanner } from '@/hooks/use-mobile';
import { useRecoverySetup } from '@/hooks/use-recovery-setup';
import { lacksWasmCrypto } from '@/lib/lacks-wasm-crypto';
import { thisDevice } from '@/lib/this-device';
import { E2eeGuideSteps } from './e2ee/e2ee-guide-steps';
import { E2eeRecoveryPasswordStep } from './e2ee/e2ee-recovery-password-step';
import { E2eeRecoveryStep } from './e2ee/e2ee-recovery-step';
import { E2eeWaitingLine } from './e2ee/e2ee-waiting-line';
import { E2eeWasmUnavailableCard } from './e2ee/e2ee-wasm-unavailable-card';
import { recoveryErrorKey } from './settings/e2ee/recovery-error-key';

const styles = stylex.create({
  parts: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: space[4] },
  steps: {
    padding: space[4],
    backgroundColor: colors.wellBackground,
    boxShadow: shadow.inset,
    borderRadius: radius.medium,
  },
});

const passkeyIcon = <KeyRound size={16} aria-hidden="true" />;

/** Recovery for a workspace that was just created: choose a way, save it, test it. `onDone`
 * runs when it is saved and tested, `onSkip` when the person puts it off. */
export function E2eeRecoverySetup({
  workspaceId,
  workspaceName: workspace,
  accountId,
  onDone,
  onSkip,
}: {
  workspaceId: string;
  workspaceName: string;
  accountId?: string | null;
  onDone: () => void;
  onSkip: () => void;
}) {
  const { t } = useTranslation();
  const device = thisDevice(useIsHandheldScanner());
  const deviceKind = device === 'mac' || device === 'computer' ? 'computer' : 'device';
  const setup = useRecoverySetup({ workspaceId, accountId, onDone, onSkip });
  const { plan, created, methods, method, unfinished, busy, pick, run } = setup;
  const slow = useDelayedFlag(!plan, 500);
  if (!setup.available) return null;

  const frame = {
    busy,
    // Only for a passkey or a file does the system ask the person something.
    working: busy && method === 'password' ? t('e2ee.recoverySetup.password.working') : undefined,
    onSkip: setup.skip,
  };
  const title = t('e2ee.recoverySetup.titleNew');
  const why = t(`e2ee.recoverySetup.onlyDevice.${device}`, { workspace });
  /** What is at stake stands out from what to do about it. */
  const guide = (steps: ReactNode) => (
    <div {...stylex.props(styles.parts)}>
      <Alert.Root tone="warning" role="note">
        <Alert.Title>{t('e2ee.recoverySetup.notBackedUp', { workspace })}</Alert.Title>
        <Alert.Description>{why}</Alert.Description>
      </Alert.Root>
      <div {...stylex.props(styles.steps)}>{steps}</div>
    </div>
  );
  /** The account already has recovery, which only has to include this workspace. */
  const adding = plan?.hasVault === true && !created;
  const others = methods
    .filter((other) => other !== method)
    .map((other) => ({
      label: t(`e2ee.recoverySetup.instead.${other === 'file' && !adding ? 'saveFile' : other}`),
      onPress: () => pick(other),
    }));
  if (lacksWasmCrypto())
    return (
      <E2eeRecoveryStep {...frame} title={title} text={why}>
        <E2eeWasmUnavailableCard />
      </E2eeRecoveryStep>
    );

  if (unfinished?.code.includes('e2ee_recovery_passkey-not-configured')) {
    const nearby = !plan?.hasVault;
    return (
      <E2eeRecoveryStep
        {...frame}
        title={t('e2ee.recovery.passkeyNotConfigured')}
        text={nearby ? t('e2ee.recoverySetup.passkey.nearby') : undefined}
        action={
          nearby
            ? {
                icon: passkeyIcon,
                label: t('e2ee.recoverySetup.passkey.onPhone'),
                onPress: () => run({ method: 'passkey', nearby: true }),
              }
            : others[0]
        }
        others={nearby ? others : others.slice(1)}
      />
    );
  }

  // A wrong password is answered where it was typed.
  const wrongPassword =
    adding &&
    method === 'password' &&
    unfinished?.why === 'failed' &&
    recoveryErrorKey(unfinished.code, method) === 'e2ee.recovery.wrongPassword';
  if (unfinished && !wrongPassword) {
    const { why: reason, code } = unfinished;
    // Both passkey prompts come before the vault: once it exists, only the workspace is missing.
    const stopped =
      created === 'file'
        ? 'e2ee.recoverySetup.file.testText'
        : method === 'file' && !adding
          ? 'e2ee.recoverySetup.unfinished.file'
          : method === 'password' || plan?.hasVault
            ? 'e2ee.recoverySetup.unfinished.add'
            : 'e2ee.recoverySetup.unfinished.passkey';
    return (
      <E2eeRecoveryStep
        {...frame}
        title={t('e2ee.recoverySetup.unfinished.title')}
        text={
          reason === 'stopped'
            ? t(stopped, { workspace })
            : t(
                reason === 'waiting'
                  ? 'e2ee.recovery.replacePending'
                  : // Settings names the recovery file here, which this account may not have.
                    code.includes('e2ee_recovery_prf-unavailable')
                    ? 'e2ee.recoverySetup.passkey.unsupported'
                    : recoveryErrorKey(code, method)
              )
        }
        note={reason !== 'stopped' && t('e2ee.recoverySetup.unfinished.fine', { workspace })}
        action={{
          icon: method === 'passkey' && passkeyIcon,
          label: t(
            method === 'passkey'
              ? 'e2ee.recoverySetup.passkey.retry'
              : 'e2ee.recoverySetup.unfinished.again'
          ),
          onPress: setup.retry,
        }}
        others={others}
      />
    );
  }

  // The first screen mostly follows at once, so only a longer wait says anything.
  if (!plan || !method)
    return slow ? (
      <E2eeRecoveryStep {...frame} title={title}>
        <E2eeWaitingLine>{t('e2ee.recoverySetup.preparing', { workspace })}</E2eeWaitingLine>
      </E2eeRecoveryStep>
    ) : null;

  // Only iCloud Keychain on a Mac or an iPhone is known to bring the passkey along.
  const inKeychain = device === 'mac' || device === 'iphone';
  const passkeySteps = method === 'passkey' && (
    <E2eeGuideSteps
      steps={[
        {
          title: t(`e2ee.recoverySetup.passkey.saveIn.${inKeychain ? 'icloud' : 'other'}`),
          detail: t(
            inKeychain
              ? 'e2ee.recoverySetup.passkey.saveOnce'
              : 'e2ee.recoverySetup.replace.firstPrompt'
          ),
        },
        {
          title: t('e2ee.recoverySetup.replace.verify'),
          detail: t('e2ee.recoverySetup.replace.secondPrompt'),
        },
      ]}
    />
  );

  if (method === 'password')
    return (
      <E2eeRecoveryPasswordStep
        // A new password starts from empty fields, not from the forgotten one.
        key={adding ? 'add' : 'new'}
        {...frame}
        isNew={!adding}
        title={t(adding ? 'e2ee.recoverySetup.add.title' : 'e2ee.recoverySetup.password.title', {
          workspace,
        })}
        text={adding ? why : t(`e2ee.recoverySetup.password.text.${deviceKind}`, { workspace })}
        submitLabel={t(
          adding ? 'e2ee.recoverySetup.add.withPassword' : 'e2ee.recoverySetup.password.save',
          { workspace }
        )}
        wrong={wrongPassword}
        others={others}
        onPassword={(password) => run({ method, options: { password } })}
      />
    );

  if (adding)
    return (
      <E2eeRecoveryStep
        {...frame}
        title={t('e2ee.recoverySetup.add.title', { workspace })}
        text={t(`e2ee.recoverySetup.add.${method}`)}
        note={why}
        action={{
          icon: method === 'passkey' && passkeyIcon,
          label: t(
            method === 'file'
              ? 'e2ee.recoverySetup.add.withFile'
              : 'e2ee.recoverySetup.add.withPasskey'
          ),
          onPress: () => run({ method }),
        }}
        others={others}
      />
    );

  if (method === 'file')
    return (
      <E2eeRecoveryStep
        {...frame}
        title={t(created ? 'e2ee.recoverySetup.file.testTitle' : 'e2ee.recoverySetup.file.title')}
        text={created ? t('e2ee.recoverySetup.file.testText') : undefined}
        action={{
          icon: !created && <FileDown size={16} aria-hidden="true" />,
          label: t(created ? 'e2ee.recoverySetup.file.test' : 'e2ee.recoverySetup.file.save'),
          onPress: () => run({ method }),
        }}
        others={others}
      >
        {!created &&
          guide(
            <E2eeGuideSteps
              steps={[
                {
                  title: t('e2ee.recoverySetup.file.keep'),
                  detail: t(`e2ee.recoverySetup.file.text.${deviceKind}`),
                },
                {
                  title: t('e2ee.recoverySetup.file.testTitle'),
                  detail: t('e2ee.recoverySetup.file.open'),
                },
              ]}
            />
          )}
      </E2eeRecoveryStep>
    );

  return (
    <E2eeRecoveryStep
      {...frame}
      title={title}
      action={{
        icon: passkeyIcon,
        label: t('e2ee.recoverySetup.passkey.withPasskey'),
        onPress: () => run({ method }),
      }}
      others={others}
    >
      {guide(passkeySteps)}
    </E2eeRecoveryStep>
  );
}
