import { runConfirmedAction } from '@/lib/run-confirmed-action';
import { workspaceTransferErrorKey } from './workspace-transfer-errors';
import { useId, useMemo, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Field as UiField } from '@lody/ui/field';
import { Dialog } from '@/ui/dialog';
import { Select } from '@lody/ui/select';
import type { AccountMember } from './account-setting-pure';
import { CompactRow } from './compact-layout';

const styles = stylex.create({
  form: { display: 'flex', flexDirection: 'column', gap: space[4] },
  field: { display: 'flex', flexDirection: 'column', gap: space[1.5] },
  error: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    overflowWrap: 'anywhere',
    color: colors.destructive,
  },
});

export function WorkspaceOwnershipTransfer({
  workspaceName,
  currentUserId,
  members,
  onTransfer,
}: {
  workspaceName: string;
  currentUserId: string;
  members: AccountMember[];
  onTransfer: (targetMemberId: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [targetId, setTargetId] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [confirmTouched, setConfirmTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const candidates = members.filter(
    (member) =>
      member.userId !== currentUserId && ['member', 'admin'].includes(member.role) && member.user
  );
  const target = candidates.find((member) => member.id === targetId);
  // `Select.Value` reads the label of the current value from `items`, not from
  // the rows, so the list is stated once and drives both.
  const memberOptions = useMemo(
    () =>
      candidates.map((member) => ({
        value: member.id,
        label:
          `${member.user?.name || member.user?.email}` +
          (member.user?.name && member.user?.email ? ` (${member.user.email})` : ''),
      })),
    [candidates]
  );
  const canConfirm = Boolean(target) && confirmation === workspaceName && !busy;
  const showConfirmMismatch =
    confirmTouched && confirmation.length > 0 && confirmation !== workspaceName;
  const changeOpen = (value: boolean) => {
    setOpen(value);
    setTargetId('');
    setConfirmation('');
    setConfirmTouched(false);
  };
  const submit = () => {
    if (!canConfirm || !target) return;
    changeOpen(false);
    setBusy(true);
    void runConfirmedAction(
      t,
      async () => {
        try {
          await onTransfer(target.id);
        } catch (cause) {
          throw new Error(
            t(workspaceTransferErrorKey(cause) ?? 'workspace.transfer.errors.failed')
          );
        }
      },
      { pendingTitle: t('workspace.transfer.transferring'), offerRetry: false }
    ).finally(() => setBusy(false));
  };
  const handleConfirmKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (canConfirm) {
      submit();
      return;
    }
    if (confirmation.length > 0 && confirmation !== workspaceName) {
      setConfirmTouched(true);
    }
  };
  return (
    // One line of the danger zone's card: the same row as leaving or deleting.
    <CompactRow
      label={t('workspace.transfer.title')}
      helper={t(
        candidates.length ? 'workspace.transfer.description' : 'workspace.transfer.noMembers'
      )}
    >
      <Button
        variant="secondary"
        size="small"
        tone="destructive"
        disabled={!candidates.length || busy}
        onClick={() => changeOpen(true)}
      >
        {t('workspace.transfer.button')}
      </Button>
      <Dialog.Root open={open} onOpenChange={changeOpen}>
        <Dialog.Content>
          <Dialog.Header>
            <Dialog.Title>{t('workspace.transfer.title')}</Dialog.Title>
            <Dialog.Description>{t('workspace.transfer.warning')}</Dialog.Description>
          </Dialog.Header>
          <div {...stylex.props(styles.form)}>
            <div {...stylex.props(styles.field)}>
              <UiField.Label htmlFor={`${id}-member`}>
                {t('workspace.transfer.newOwner')}
              </UiField.Label>
              <Select.Root
                items={memberOptions}
                value={targetId}
                onValueChange={(value) => {
                  if (value == null) return;
                  setTargetId(value);
                }}
              >
                <Select.Trigger id={`${id}-member`}>
                  <Select.Value placeholder={t('workspace.transfer.selectMember')} />
                </Select.Trigger>
                <Select.Content>
                  {memberOptions.map((option) => (
                    <Select.Item key={option.value} value={option.value}>
                      {option.label}
                    </Select.Item>
                  ))}
                </Select.Content>
              </Select.Root>
            </div>
            <div {...stylex.props(styles.field)}>
              <UiField.Label htmlFor={`${id}-confirm`}>
                {t('workspace.transfer.confirmLabel', { workspace: workspaceName })}
              </UiField.Label>
              <Input
                id={`${id}-confirm`}
                value={confirmation}
                placeholder={workspaceName}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoComplete="off"
                aria-describedby={showConfirmMismatch ? `${id}-confirm-hint` : undefined}
                onChange={(event) => setConfirmation(event.target.value)}
                onBlur={() => {
                  if (confirmation.length > 0) setConfirmTouched(true);
                }}
                onKeyDown={handleConfirmKeyDown}
              />
              {showConfirmMismatch ? (
                <UiField.Description id={`${id}-confirm-hint`} role="status">
                  {t('workspace.transfer.confirmMismatch', { workspace: workspaceName })}
                </UiField.Description>
              ) : null}
            </div>
          </div>
          <Dialog.Footer>
            <Button variant="secondary" onClick={() => changeOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button variant="destructive" disabled={!canConfirm} onClick={submit}>
              {t('workspace.transfer.confirm')}
            </Button>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog.Root>
    </CompactRow>
  );
}
