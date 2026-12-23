import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Alert } from '@lody/ui/alert';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Field } from '@lody/ui/field';
import { Input } from '@lody/ui/input';
import { PasswordInput } from '@lody/ui/password-input';
import { Radio, RadioGroup } from '@lody/ui/radio';
import { Spinner } from '@lody/ui/spinner';
import { AlertDialog } from '@/ui/dialog';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import type { RecoveryUnlockMethod } from './recovery-port';

export type SwitchAddChoice = 'replace' | 'add';

export const MIN_PASSWORD_CHARS = 12;
export const validRecoveryPasswordInput = (value: string) =>
  [...value.normalize('NFC')].length >= MIN_PASSWORD_CHARS &&
  new TextEncoder().encode(value.normalize('NFC')).byteLength <= 1024;

const styles = stylex.create({
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  radioCard: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[3],
    padding: space[3],
    borderRadius: '10px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.secondaryBackground,
    cursor: 'pointer',
  },
  radioCardSelected: {
    borderColor: colors.label,
  },
  radioControl: {
    marginTop: '2px',
    flexShrink: 0,
  },
  radioText: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: 0,
    flex: '1 1 0%',
  },
  radioTitleRow: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: space[1.5],
  },
  radioTitle: {
    fontSize: text.bodySize,
    fontWeight: 500,
    lineHeight: 1.35,
    color: colors.label,
  },
  radioDescription: {
    fontSize: text.footnoteSize,
    lineHeight: 1.4,
    color: colors.secondaryLabel,
  },
  fields: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  block: {
    display: 'block',
  },
  workspaceList: {
    margin: 0,
    marginTop: space[1.5],
    paddingLeft: space[4],
  },
});

export interface RecoverySwitchAddDialogProps {
  open: boolean;
  targetMethod: RecoveryUnlockMethod | null;
  canAdd: boolean;
  defaultChoice: SwitchAddChoice;
  recommendReplace: boolean;
  requiresFileToAdd: boolean;
  replaceOnly?: boolean;
  compromised?: boolean;
  availableMethods?: readonly RecoveryUnlockMethod[];
  onMethodChange?: (method: RecoveryUnlockMethod) => void;
  uncoveredWorkspaces: readonly { readonly id: string; readonly name: string }[];
  defaultPasskeyLabel: string;
  busy: boolean;
  errorKey: string | null;
  onClose: () => void;
  onSubmit: (input: {
    choice: SwitchAddChoice;
    method: RecoveryUnlockMethod;
    password?: string;
    label?: string;
  }) => void | boolean | Promise<void | boolean>;
}

export function RecoverySwitchAddDialog({
  open,
  targetMethod,
  canAdd,
  defaultChoice,
  recommendReplace,
  requiresFileToAdd,
  replaceOnly = false,
  compromised = false,
  availableMethods,
  onMethodChange,
  uncoveredWorkspaces,
  defaultPasskeyLabel,
  busy,
  errorKey,
  onClose,
  onSubmit,
}: RecoverySwitchAddDialogProps) {
  const { t } = useTranslation();
  const allowAdd = canAdd && !replaceOnly;
  const [choice, setChoice] = useState<SwitchAddChoice>(allowAdd ? defaultChoice : 'replace');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [label, setLabel] = useState(defaultPasskeyLabel);
  const effectiveChoice: SwitchAddChoice = allowAdd ? choice : 'replace';

  useEffect(() => {
    if (open) {
      setChoice(allowAdd ? defaultChoice : 'replace');
      setPassword('');
      setConfirmPassword('');
      setLabel(defaultPasskeyLabel);
    } else {
      setPassword('');
      setConfirmPassword('');
    }
  }, [open, targetMethod, allowAdd, defaultChoice, defaultPasskeyLabel]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setPassword('');
      setConfirmPassword('');
    };
  }, []);

  const passwordLabels = {
    show: t('e2ee.recovery.passwordShow'),
    hide: t('e2ee.recovery.passwordHide'),
  };
  const passwordMismatch = confirmPassword.length > 0 && password !== confirmPassword;
  const canSubmit =
    !busy &&
    targetMethod !== null &&
    (targetMethod === 'password'
      ? validRecoveryPasswordInput(password) && password === confirmPassword
      : targetMethod === 'passkey'
        ? label.trim().length > 0
        : true);

  const title = replaceOnly
    ? t('e2ee.recovery.switchChoiceReplaceTitle')
    : targetMethod === 'passkey'
      ? t('e2ee.recovery.switchTitlePasskey')
      : targetMethod === 'password'
        ? t('e2ee.recovery.switchTitlePassword')
        : t('e2ee.recovery.switchTitleFile');

  const replaceDescription = compromised
    ? t('e2ee.recovery.replaceCompromisedDescription')
    : requiresFileToAdd
      ? t('e2ee.recovery.switchChoiceReplaceDescNoFile')
      : t('e2ee.recovery.switchChoiceReplaceDesc');

  const submitLabel =
    effectiveChoice === 'replace'
      ? t('e2ee.recovery.switchReplaceSubmit')
      : requiresFileToAdd
        ? t('e2ee.recovery.switchAddContinueFile')
        : t('e2ee.recovery.switchAddSubmit');

  const handleClose = () => {
    setPassword('');
    setConfirmPassword('');
    onClose();
  };

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) handleClose();
      }}
    >
      <AlertDialog.Content>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSubmit || !targetMethod) return;
            const chosenPassword = password;
            const chosenLabel = label.trim();
            const result = onSubmit({
              choice: effectiveChoice,
              method: targetMethod,
              ...(targetMethod === 'password' ? { password: chosenPassword } : {}),
              ...(targetMethod === 'passkey' ? { label: chosenLabel } : {}),
            });
            if (result === true) {
              setPassword('');
              setConfirmPassword('');
            } else if (result && typeof result === 'object' && 'then' in result) {
              void result.then(
                (ok) => {
                  if (ok && mountedRef.current) {
                    setPassword('');
                    setConfirmPassword('');
                  }
                },
                () => undefined
              );
            }
          }}
        >
          <AlertDialog.Header>
            <AlertDialog.Title>{title}</AlertDialog.Title>
            <AlertDialog.Description>
              {allowAdd ? t('e2ee.recovery.switchDescription') : replaceDescription}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <div {...stylex.props(styles.body)}>
            {effectiveChoice === 'replace' && (
              <Alert.Root tone="warning" data-testid="e2ee-recovery-replace-old-backup-warning">
                <Alert.Description>{t('e2ee.recovery.replaceOldBackup')}</Alert.Description>
              </Alert.Root>
            )}
            {uncoveredWorkspaces.length > 0 && (
              <Alert.Root tone="warning" data-testid="e2ee-recovery-replace-uncovered-warning">
                <Alert.Description>
                  <span {...stylex.props(styles.block)}>
                    {t('e2ee.recovery.switchUncoveredWarning')}
                  </span>
                  <ul {...stylex.props(styles.workspaceList)}>
                    {uncoveredWorkspaces.map((workspace) => (
                      <li key={workspace.id}>{workspace.name}</li>
                    ))}
                  </ul>
                </Alert.Description>
              </Alert.Root>
            )}
            {replaceOnly &&
              availableMethods &&
              availableMethods.length > 1 &&
              onMethodChange &&
              targetMethod !== null && (
                <RadioGroup
                  value={targetMethod}
                  onValueChange={(value) => {
                    if (value === 'passkey' || value === 'password' || value === 'file') {
                      onMethodChange(value);
                    }
                  }}
                  disabled={busy}
                  aria-label={t('e2ee.recovery.ways.title')}
                >
                  {availableMethods.map((method) => (
                    <label
                      key={method}
                      {...stylex.props(
                        styles.radioCard,
                        targetMethod === method && styles.radioCardSelected
                      )}
                    >
                      <span {...stylex.props(styles.radioControl)}>
                        <Radio
                          value={method}
                          data-testid={`e2ee-recovery-replace-method-${method}`}
                        />
                      </span>
                      <span {...stylex.props(styles.radioText)}>
                        <span {...stylex.props(styles.radioTitle)}>
                          {t(`e2ee.recovery.${method}`)}
                        </span>
                      </span>
                    </label>
                  ))}
                </RadioGroup>
              )}
            {allowAdd && (
              <RadioGroup
                value={effectiveChoice}
                onValueChange={(value) => {
                  if (value === 'replace' || value === 'add') setChoice(value);
                }}
                disabled={busy}
                aria-label={title}
              >
                <label
                  {...stylex.props(
                    styles.radioCard,
                    effectiveChoice === 'replace' && styles.radioCardSelected
                  )}
                >
                  <span {...stylex.props(styles.radioControl)}>
                    <Radio value="replace" data-testid="e2ee-recovery-choice-replace" />
                  </span>
                  <span {...stylex.props(styles.radioText)}>
                    <span {...stylex.props(styles.radioTitleRow)}>
                      <span {...stylex.props(styles.radioTitle)}>
                        {t('e2ee.recovery.switchChoiceReplaceTitle')}
                      </span>
                      {recommendReplace && (
                        <Badge tone="neutral">{t('e2ee.recovery.recommended')}</Badge>
                      )}
                    </span>
                    <span {...stylex.props(styles.radioDescription)}>{replaceDescription}</span>
                  </span>
                </label>
                <label
                  {...stylex.props(
                    styles.radioCard,
                    effectiveChoice === 'add' && styles.radioCardSelected
                  )}
                >
                  <span {...stylex.props(styles.radioControl)}>
                    <Radio value="add" data-testid="e2ee-recovery-choice-add" />
                  </span>
                  <span {...stylex.props(styles.radioText)}>
                    <span {...stylex.props(styles.radioTitleRow)}>
                      <span {...stylex.props(styles.radioTitle)}>
                        {t('e2ee.recovery.switchChoiceAddTitle')}
                      </span>
                    </span>
                    <span {...stylex.props(styles.radioDescription)}>
                      {t('e2ee.recovery.switchChoiceAddDesc')}
                    </span>
                  </span>
                </label>
              </RadioGroup>
            )}
            {effectiveChoice === 'add' && requiresFileToAdd && (
              <Alert.Root data-testid="e2ee-recovery-file-unlock-notice">
                <Alert.Description>{t('e2ee.recovery.switchFileUnlockNotice')}</Alert.Description>
              </Alert.Root>
            )}
            {targetMethod === 'password' && (
              <div {...stylex.props(styles.fields)}>
                <Field.Root>
                  <Field.Label>{t('e2ee.recovery.passwordLabel')}</Field.Label>
                  <PasswordInput
                    autoComplete="new-password"
                    data-testid="e2ee-recovery-new-password"
                    placeholder={t('e2ee.recovery.passwordPlaceholder')}
                    labels={passwordLabels}
                    disabled={busy}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                  />
                  <Field.Description>{t('e2ee.recovery.passwordLengthHint')}</Field.Description>
                </Field.Root>
                <Field.Root invalid={passwordMismatch}>
                  <Field.Label>{t('e2ee.recovery.passwordConfirmLabel')}</Field.Label>
                  <PasswordInput
                    autoComplete="new-password"
                    data-testid="e2ee-recovery-confirm-password"
                    placeholder={t('e2ee.recovery.passwordConfirmPlaceholder')}
                    labels={passwordLabels}
                    disabled={busy}
                    value={confirmPassword}
                    onChange={(event) => setConfirmPassword(event.target.value)}
                  />
                  {passwordMismatch && (
                    <Field.Error>{t('e2ee.recovery.passwordMismatch')}</Field.Error>
                  )}
                </Field.Root>
              </div>
            )}
            {targetMethod === 'passkey' && (
              <Field.Root>
                <Field.Label>{t('e2ee.recovery.passkeyNameTitle')}</Field.Label>
                <Input
                  data-testid="e2ee-recovery-passkey-label"
                  value={label}
                  maxLength={64}
                  disabled={busy}
                  onChange={(event) => setLabel(event.target.value)}
                />
                <Field.Description>{t('e2ee.recovery.passkeyNameHelp')}</Field.Description>
              </Field.Root>
            )}
            {errorKey && (
              <Alert.Root tone="danger">
                <Alert.Description>{t(errorKey)}</Alert.Description>
              </Alert.Root>
            )}
          </div>
          <AlertDialog.Footer>
            <AlertDialog.Cancel type="button" disabled={busy}>
              {t('common.cancel')}
            </AlertDialog.Cancel>
            <Button
              type="submit"
              variant={
                effectiveChoice === 'replace' && uncoveredWorkspaces.length > 0
                  ? 'destructive'
                  : 'primary'
              }
              disabled={!canSubmit}
            >
              {busy && <Spinner size="small" />}
              {submitLabel}
            </Button>
          </AlertDialog.Footer>
        </form>
      </AlertDialog.Content>
    </AlertDialog.Root>
  );
}
