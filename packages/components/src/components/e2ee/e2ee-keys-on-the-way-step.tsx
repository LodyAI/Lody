import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { control } from '@lody/ui/tokens/scales.stylex';
import { E2eeNamedButton } from './e2ee-named-button';
import { E2eeSetupList } from './e2ee-setup-list';
import { E2eeSetupRow } from './e2ee-setup-row';
import { E2eeStep } from './e2ee-step';
import { E2eeSwitchLabel } from './e2ee-switch-label';

// Room for what a late key adds, so nothing moves when it does.
const styles = stylex.create({
  laterAction: { minHeight: control.large },
  laterLink: { minHeight: control.medium },
});

/** The other device allowed this one and still has to send the keys. What it sent already
 * can be opened meanwhile. */
export function E2eeKeysOnTheWayStep({
  opened,
  waiting,
  slow,
  onOpen,
  onAgain,
  otherWays,
}: {
  opened: readonly { workspaceId: string; name: string }[];
  /** The key to these is still missing. One that `failed` comes only after another try. */
  waiting: readonly { workspaceId: string; name: string; failed?: boolean }[];
  slow: boolean;
  onOpen?: (workspaceId: string) => void;
  onAgain?: () => void;
  /** Once the keys are late: what helps when they never come. */
  otherWays?: ReactNode;
}) {
  const { t } = useTranslation();
  const ready = onOpen && opened[0];
  return (
    <E2eeStep
      testId="e2ee-keys-on-the-way"
      title={t('e2ee.openHere.keys.title')}
      text={!waiting.some(({ failed }) => failed) && t('e2ee.openHere.keys.text')}
      note={
        <span role="status" data-testid={slow ? 'e2ee-sync-timeout' : undefined}>
          <E2eeSwitchLabel active={slow} initial="" alternate={t('e2ee.openHere.keys.slow')} />
        </span>
      }
      actions={
        <>
          {ready && (
            <E2eeNamedButton size="large" onClick={() => onOpen(ready.workspaceId)}>
              {t('e2ee.team.openWorkspace', { workspace: ready.name })}
            </E2eeNamedButton>
          )}
          {onAgain ? (
            <Button
              size="large"
              variant={ready ? 'secondary' : 'primary'}
              data-testid="e2ee-keys-again"
              onClick={onAgain}
            >
              {t('e2ee.lostAccess.retry')}
            </Button>
          ) : (
            <span {...stylex.props(styles.laterAction)} />
          )}
        </>
      }
      links={otherWays ?? <span {...stylex.props(styles.laterLink)} />}
    >
      <E2eeSetupList testId="e2ee-keys-workspaces">
        {opened.map(({ workspaceId, name }) => (
          <E2eeSetupRow key={workspaceId} title={name} done />
        ))}
        {waiting.map(({ workspaceId, name, failed }) => (
          <E2eeSetupRow
            key={workspaceId}
            title={name}
            text={t(failed ? 'e2ee.openHere.keys.failed' : 'e2ee.openHere.keys.waiting')}
            textRole="status"
            action={!failed && <Spinner size="small" label={null} />}
          />
        ))}
      </E2eeSetupList>
    </E2eeStep>
  );
}
