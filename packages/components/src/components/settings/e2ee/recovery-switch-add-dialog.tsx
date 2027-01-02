import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Alert } from '@lody/ui/alert';
import { Button } from '@lody/ui/button';
import { Field } from '@lody/ui/field';
import { Input } from '@lody/ui/input';
import { Radio, RadioGroup } from '@lody/ui/radio';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useNameList } from '@/hooks/use-name-list';
import { useSmoothPanelHeight } from '@/hooks/use-smooth-panel-height';
import { AlertDialog } from '@/ui/dialog';
import { E2eePasswordField } from '../../e2ee/e2ee-password-field';
import { E2eeStep } from '../../e2ee/e2ee-step';
import { validRecoveryPasswordInput } from './recovery-password';
import type { RecoveryUnlockMethod } from './recovery-port';

const styles = stylex.create({
  fields: { display: 'grid', gap: space[3], gridTemplateColumns: 'minmax(0, 1fr)' },
  option: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    padding: space[3],
    borderRadius: radius.medium,
    cursor: 'pointer',
  },
  selected: { backgroundColor: colors.secondaryBackground },
  label: {
    color: colors.label,
    fontWeight: 500,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    overflowWrap: 'anywhere',
  },
  detail: {
    display: 'block',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  back: { marginInlineEnd: { default: 'auto', '@media (max-width: 480px)': 0 } },
});

export function RecoveryNewPasswordFields({
  password,
  confirmPassword,
  setPassword,
  setConfirmPassword,
  busy,
}: {
  password: string;
  confirmPassword: string;
  setPassword: (value: string) => void;
  setConfirmPassword: (value: string) => void;
  busy: boolean;
}) {
  const { t } = useTranslation();
  return (
    <>
      <E2eePasswordField
        label={t('e2ee.recovery.passwordLabel')}
        hint={t('e2ee.recoverySetup.password.requirement')}
        autoComplete="new-password"
        data-testid="e2ee-recovery-new-password"
        readOnly={busy}
        value={password}
        onChange={(event) => setPassword(event.target.value)}
      />
      <E2eePasswordField
        label={t('e2ee.recovery.passwordConfirmLabel')}
        hint={t('e2ee.recoverySetup.password.note')}
        problem={
          confirmPassword && password !== confirmPassword
            ? t('e2ee.recovery.passwordMismatch')
            : undefined
        }
        autoComplete="new-password"
        data-testid="e2ee-recovery-confirm-password"
        readOnly={busy}
        value={confirmPassword}
        onChange={(event) => setConfirmPassword(event.target.value)}
      />
    </>
  );
}

export function RecoveryPasskeyField({
  adding,
  label,
  onChange,
  busy,
}: {
  adding: boolean;
  label: string;
  onChange: (value: string) => void;
  busy: boolean;
}) {
  const { t } = useTranslation();
  return (
    <Field.Root>
      <Field.Label>{t('e2ee.recovery.passkeyNameLabel')}</Field.Label>
      <Input
        size="large"
        data-testid="e2ee-recovery-passkey-label"
        value={label}
        maxLength={64}
        readOnly={busy}
        onChange={(event) => onChange(event.target.value)}
      />
      <Field.Description data-testid="e2ee-passkey-prompts">
        {t(adding ? 'e2ee.recovery.passkeyPromptsAdd' : 'e2ee.recovery.passkeyPromptsCreate')}
      </Field.Description>
    </Field.Root>
  );
}

export function RecoveryReplacementWarning({
  uncovered,
}: {
  uncovered: readonly { name: string }[];
}) {
  const { t } = useTranslation();
  const listed = useNameList();
  return (
    <>
      {uncovered.length > 0 && (
        <span
          data-testid="e2ee-recovery-replace-uncovered-warning"
          {...stylex.props(styles.detail)}
        >
          {t('e2ee.recovery.switchUncoveredWarning')}{' '}
          <span {...stylex.props(styles.label)}>{listed(uncovered)}</span>
        </span>
      )}
      <span data-testid="e2ee-recovery-replace-old-backup-warning" {...stylex.props(styles.detail)}>
        {t('e2ee.recovery.replaceOldBackup')}
      </span>
    </>
  );
}

type SwitchAddChoice = 'replace' | 'add';

interface RecoverySwitchAddDialogProps {
  targetMethod: RecoveryUnlockMethod;
  canAdd: boolean;
  defaultChoice: SwitchAddChoice;
  unlockToAdd?: RecoveryUnlockMethod;
  compromised?: boolean;
  availableMethods?: readonly RecoveryUnlockMethod[];
  uncoveredWorkspaces: readonly { name: string }[];
  defaultPasskeyLabel: string;
  busy: boolean;
  errorKey: string | null;
  onBack: () => void;
  onClose: () => void;
  onSubmit: (input: {
    choice: SwitchAddChoice;
    method: RecoveryUnlockMethod;
    password?: string;
    currentPassword?: string;
    label?: string;
  }) => void;
}

const focusHeading = (node: HTMLElement | null) => node?.focus();

export function RecoverySwitchAddDialog({
  targetMethod,
  canAdd,
  defaultChoice,
  unlockToAdd,
  compromised,
  availableMethods,
  uncoveredWorkspaces,
  defaultPasskeyLabel,
  busy,
  errorKey,
  onBack,
  onClose,
  onSubmit,
}: RecoverySwitchAddDialogProps) {
  const { t } = useTranslation();
  const smoothPanel = useSmoothPanelHeight();
  const form = useId();
  const [method, setMethod] = useState(targetMethod);
  const [choice, setChoice] = useState<SwitchAddChoice>(defaultChoice);
  const [continued, setContinued] = useState(false);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [editedLabel, setEditedLabel] = useState<string>();
  const label = editedLabel ?? defaultPasskeyLabel;
  const replacing = !canAdd || choice === 'replace';
  const choosing = !continued && (canAdd || (availableMethods?.length ?? 0) > 1);
  const requiresFileToAdd = unlockToAdd === 'file';
  const needsCurrentPassword = !replacing && unlockToAdd === 'password';
  const addingFile = !replacing && method === 'file' && !needsCurrentPassword;
  const validMethod =
    method === 'password'
      ? validRecoveryPasswordInput(password) && password === confirmPassword
      : method !== 'passkey' || label.trim().length > 0;
  const valid =
    validMethod && (!needsCurrentPassword || validRecoveryPasswordInput(currentPassword));
  const choiceTitle = !canAdd
    ? t('e2ee.recovery.switchChoiceReplaceTitle')
    : method === 'passkey'
      ? t('e2ee.recovery.switchTitlePasskey')
      : method === 'password'
        ? t('e2ee.recovery.switchTitlePassword')
        : t('e2ee.recovery.switchTitleFile');
  const fieldTitle =
    method === 'password'
      ? t('e2ee.recoverySetup.password.title')
      : method === 'passkey'
        ? t('e2ee.recovery.passkeyNameTitle')
        : t('e2ee.recovery.saveFile');
  const cancel = <AlertDialog.Cancel type="button">{t('common.cancel')}</AlertDialog.Cancel>;

  return (
    <AlertDialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AlertDialog.Content ref={smoothPanel} width={440}>
        {choosing ? (
          <E2eeStep
            dialog
            step="choice"
            title={
              <span ref={focusHeading} tabIndex={-1}>
                {choiceTitle}
              </span>
            }
            links={cancel}
            actions={
              <Button
                disabled={busy}
                onClick={() => {
                  if (addingFile) onSubmit({ choice: 'add', method });
                  else setContinued(true);
                }}
              >
                {addingFile ? t('e2ee.recovery.switchAddSubmit') : t('common.continue')}
              </Button>
            }
          >
            {canAdd ? (
              <RadioGroup
                aria-label={choiceTitle}
                value={choice}
                onValueChange={(value) => {
                  if (value === 'replace' || value === 'add') setChoice(value);
                }}
              >
                {(['replace', 'add'] as const).map((option) => (
                  <label
                    key={option}
                    {...stylex.props(styles.option, choice === option && styles.selected)}
                  >
                    <Radio value={option} data-testid={`e2ee-recovery-choice-${option}`} />
                    <span>
                      <span {...stylex.props(styles.label)}>
                        {option === 'replace'
                          ? t('e2ee.recovery.switchChoiceReplaceTitle')
                          : t('e2ee.recovery.switchChoiceAddTitle')}
                      </span>
                      <span {...stylex.props(styles.detail)}>
                        {option === 'add'
                          ? t('e2ee.recovery.switchChoiceAddDesc')
                          : requiresFileToAdd
                            ? t('e2ee.recovery.switchChoiceReplaceDescNoFile')
                            : t('e2ee.recovery.switchChoiceReplaceDesc')}
                      </span>
                    </span>
                  </label>
                ))}
              </RadioGroup>
            ) : (
              <RadioGroup
                aria-label={t('e2ee.recovery.ways.title')}
                value={method}
                onValueChange={(value) => {
                  if (value === 'passkey' || value === 'password' || value === 'file') {
                    setMethod(value);
                  }
                }}
              >
                {availableMethods?.map((option) => (
                  <label
                    key={option}
                    {...stylex.props(styles.option, option === method && styles.selected)}
                  >
                    <Radio value={option} data-testid={`e2ee-recovery-replace-method-${option}`} />
                    <span {...stylex.props(styles.label)}>{t(`e2ee.recovery.${option}`)}</span>
                  </label>
                ))}
              </RadioGroup>
            )}
          </E2eeStep>
        ) : (
          <E2eeStep
            dialog
            step="credential"
            title={
              <span ref={continued ? focusHeading : undefined} tabIndex={-1}>
                {fieldTitle}
              </span>
            }
            text={compromised && t('e2ee.recovery.replaceCompromisedDescription')}
            links={
              <>
                {continued && (
                  <Button
                    variant="ghost"
                    xstyle={styles.back}
                    disabled={busy}
                    onClick={() => {
                      setContinued(false);
                      onBack();
                    }}
                  >
                    {t('common.back')}
                  </Button>
                )}
                {cancel}
              </>
            }
            actions={
              <Button
                type="submit"
                form={form}
                variant={replacing && uncoveredWorkspaces.length > 0 ? 'destructive' : 'primary'}
                disabled={!valid || busy}
                focusableWhenDisabled={busy}
                aria-busy={busy}
                onClick={(event) => {
                  if (event.detail > 1) event.preventDefault();
                }}
              >
                {busy && <Spinner size="small" />}
                {replacing
                  ? t('e2ee.recovery.switchReplaceSubmit')
                  : requiresFileToAdd
                    ? t('e2ee.recovery.switchAddContinueFile')
                    : t('e2ee.recovery.switchAddSubmit')}
              </Button>
            }
          >
            <form
              id={form}
              {...stylex.props(styles.fields)}
              onSubmit={(event) => {
                event.preventDefault();
                if (!valid || busy) return;
                onSubmit({
                  choice: replacing ? 'replace' : 'add',
                  method,
                  ...(method === 'password' ? { password } : {}),
                  ...(needsCurrentPassword ? { currentPassword } : {}),
                  ...(method === 'passkey' ? { label: label.trim() } : {}),
                });
              }}
            >
              {replacing ? (
                <RecoveryReplacementWarning uncovered={uncoveredWorkspaces} />
              ) : requiresFileToAdd ? (
                <span
                  data-testid="e2ee-recovery-file-unlock-notice"
                  {...stylex.props(styles.detail)}
                >
                  {t('e2ee.recovery.switchFileUnlockNotice')}
                </span>
              ) : null}
              {method === 'password' && (
                <RecoveryNewPasswordFields
                  password={password}
                  confirmPassword={confirmPassword}
                  setPassword={setPassword}
                  setConfirmPassword={setConfirmPassword}
                  busy={busy}
                />
              )}
              {method === 'passkey' && (
                <RecoveryPasskeyField
                  adding={!replacing}
                  label={label}
                  onChange={setEditedLabel}
                  busy={busy}
                />
              )}
              {needsCurrentPassword && (
                <E2eePasswordField
                  label={t('e2ee.recovery.passwordCurrentLabel')}
                  autoComplete="current-password"
                  data-testid="e2ee-recovery-unlock-password"
                  readOnly={busy}
                  value={currentPassword}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                />
              )}
              {errorKey && (
                <Alert.Root tone="danger">
                  <Alert.Description>{t(errorKey)}</Alert.Description>
                </Alert.Root>
              )}
            </form>
          </E2eeStep>
        )}
      </AlertDialog.Content>
    </AlertDialog.Root>
  );
}
