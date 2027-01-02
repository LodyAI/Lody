import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import type { RecoveryRestoreResult } from '@/components/settings/e2ee/recovery-port';
import { E2eeNamedButton } from './e2ee-named-button';
import { E2eeSetupList } from './e2ee-setup-list';
import { E2eeSetupRow } from './e2ee-setup-row';
import { E2eeStep } from './e2ee-step';

const styles = stylex.create({
  results: { textWrap: 'pretty' },
});

/** Still settling on this device: neither a failure nor a reason to give a workspace up. */
const isWaiting = ({ outcome }: RecoveryRestoreResult) =>
  outcome === 'Pending' || outcome === 'Unconfirmed';

const fullyRestored = ({ outcome, partialEpochKey }: RecoveryRestoreResult) =>
  outcome === 'Committed' && !partialEpochKey;

/** Where the restore of this workspace, `own`, stands. */
function restoredState(
  results: readonly RecoveryRestoreResult[],
  own: RecoveryRestoreResult | undefined,
  progress?: 'running' | 'interrupted'
) {
  if (own?.outcome === 'Committed') return 'in';
  if (progress === 'running') return 'running';
  if (own && isWaiting(own)) return 'waiting';
  if (progress === 'interrupted') return 'failed';
  if (own) return own.outcome === 'not-backed-up' ? 'notIn' : 'failed';
  // A host that names no IDs cannot say which row is this workspace; only its status can.
  const nameless = results.every((row) => row.workspaceId === undefined);
  return nameless && results.some((row) => row.outcome === 'Committed' || isWaiting(row))
    ? 'waiting'
    : 'notIn';
}

/** What the person's recovery brings back, as it arrives. Only this workspace's own finished
 * restore opens it; another one's never does, even under the same name. */
export function E2eeRestoredStep({
  results,
  progress,
  workspaceId,
  workspaceName: workspace,
  busy,
  onOpen,
  onOpenOther,
  onCheck,
  onAgain,
  onHelp,
}: {
  results: readonly RecoveryRestoreResult[];
  /** Only a complete result can rule out a missing workspace. */
  progress?: 'running' | 'interrupted';
  workspaceId: string;
  workspaceName: string;
  busy?: boolean;
  onOpen: (open?: 'devices') => void;
  /** Opens another workspace, or its own way in. */
  onOpenOther?: (workspaceId: string) => void;
  /** Reads again whether this workspace opens here. */
  onCheck: () => void;
  onAgain: () => void;
  onHelp: () => void;
}) {
  const { t } = useTranslation();
  const own = results.find((row) => row.workspaceId === workspaceId);
  const state = restoredState(results, own, progress);
  const others = results.filter((row) => row !== own);
  const opened = others.find((row) => row.outcome === 'Committed' && row.workspaceId);
  const restored = results.filter(fullyRestored).length;
  const title =
    progress === 'running'
      ? t('e2ee.away.running.title')
      : state !== 'in' || restored === results.length
        ? t(`e2ee.away.${state}.title`, { workspace })
        : restored === 0
          ? t('e2ee.recovery.restoreStatus.partial')
          : t('e2ee.away.in.summary', { restored, total: results.length });
  const row = (item: RecoveryRestoreResult, index: number) => {
    const { workspaceId: id, name, outcome } = item;
    const committed = outcome === 'Committed';
    return (
      <E2eeSetupRow
        key={id ?? index}
        title={name}
        done={fullyRestored(item)}
        text={
          committed
            ? item.partialEpochKey && t('e2ee.away.in.olderKey')
            : isWaiting(item)
              ? t('e2ee.openHere.keys.waiting')
              : outcome === 'not-backed-up'
                ? t('e2ee.away.in.notIncluded')
                : t('e2ee.lostAll.result.failed')
        }
        action={
          !committed &&
          !isWaiting(item) &&
          id &&
          onOpenOther && (
            <Button
              variant="secondary"
              size="small"
              data-testid={`e2ee-lost-all-other-${index}`}
              onClick={() => onOpenOther(id)}
            >
              {t('e2ee.away.in.tryAnother')}
            </Button>
          )
        }
      />
    );
  };
  const rows = state === 'in' && own ? [own, ...others] : others;
  const openOther = state === 'notIn' && opened?.workspaceId && onOpenOther && (
    <E2eeNamedButton size="large" onClick={() => onOpenOther(opened.workspaceId!)}>
      {t('e2ee.team.openWorkspace', { workspace: opened.name })}
    </E2eeNamedButton>
  );
  // Only a workspace the recovery never had can lead to help and then deletion.
  const help = state === 'notIn' && (
    <Button
      variant={openOther ? 'ghost' : 'primary'}
      size={openOther ? 'small' : 'large'}
      onClick={onHelp}
    >
      {t('e2ee.away.ask.whoCanHelp')}
    </Button>
  );
  return (
    <E2eeStep
      testId="e2ee-lost-all-results"
      title={title}
      text={state !== 'in' && state !== 'running' && t(`e2ee.away.${state}.text`, { workspace })}
      actions={
        state === 'in' ? (
          <E2eeNamedButton
            size="large"
            data-testid="e2ee-lost-all-open"
            disabled={busy}
            onClick={() => onOpen()}
          >
            {busy && <Spinner size="small" label={null} />}
            {t('e2ee.team.openWorkspace', { workspace })}
          </E2eeNamedButton>
        ) : state === 'waiting' ? (
          <Button size="large" data-testid="e2ee-lost-all-check" disabled={busy} onClick={onCheck}>
            {busy && <Spinner size="small" label={null} />}
            {t('e2ee.action.check')}
          </Button>
        ) : state === 'failed' ? (
          <Button size="large" data-testid="e2ee-lost-all-again" onClick={onAgain}>
            {t('e2ee.lostAccess.retry')}
          </Button>
        ) : (
          openOther || help
        )
      }
      links={
        state === 'in' ? (
          <Button variant="ghost" size="small" disabled={busy} onClick={() => onOpen('devices')}>
            {t('e2ee.away.in.removeLost')}
          </Button>
        ) : state === 'waiting' ? (
          <Button variant="ghost" size="small" disabled={busy} onClick={onAgain}>
            {t('e2ee.away.typed.other')}
          </Button>
        ) : (
          openOther && help
        )
      }
    >
      {(rows.length > 0 || state === 'running') && (
        <div aria-live="polite" {...stylex.props(styles.results)}>
          <E2eeSetupList testId="e2ee-lost-all-rows">
            {state === 'running' && (
              <E2eeSetupRow
                title={workspace}
                text={t('e2ee.lostAll.result.restoring')}
                action={<Spinner size="small" label={null} />}
              />
            )}
            {rows.map(row)}
          </E2eeSetupList>
        </div>
      )}
    </E2eeStep>
  );
}
