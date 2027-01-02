import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Alert } from '@lody/ui/alert';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Field } from '@lody/ui/field';
import { Input } from '@lody/ui/input';
import { Radio, RadioGroup } from '@lody/ui/radio';
import { Spinner } from '@lody/ui/spinner';
import { AlertDialog } from '@/ui/dialog';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { RecoveryNewPasswordFields } from './recovery-new-password-fields';
import type { RecoveryUnlockMethod } from './recovery-port';

export type SwitchAddChoice = 'replace' | 'add';

export const MIN_PASSWORD_CHARS = 12;
export const validRecoveryPasswordInput = (value: string) =>
  [...value.normalize('NFC')].length >= MIN_PASSWORD_CHARS &&
  new TextEncoder().encode(value.normalize('NFC')).byteLength <= 1024;

const styles = stylex.create({
  form: { display: 'flex', flexDirection: 'column', gap: space[4] },
  option: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[3],
    padding: space[3],
    borderRadius: radius.medium,
    cursor: 'pointer',
  },
  selected: { backgroundColor: colors.selectedFill },
  // The radio sits on the first line of its text.
  radio: { display: 'flex', alignItems: 'center', height: text.bodyLeading },
  optionText: { display: 'grid', gap: space[1], minWidth: 0 },
  name: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: space[1.5],
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 500,
    color: colors.label,
  },
  detail: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    textWrap: 'pretty',
    overflowWrap: 'anywhere',
  },
  // The two choices already say this to everyone who sees them.
  screenReaderOnly: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
  },
  // What belongs to one choice shares a cell with what belongs to the others, so the
  // tallest sets the height and choosing moves nothing.
  stack: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)' },
  layer: { gridArea: '1 / 1', display: 'grid', alignContent: 'start', gap: space[3] },
  hidden: { visibility: 'hidden' },
  // The longer of the two labels sizes the button, so Cancel beside it stays in place.
  submit: {
    display: 'grid',
    justifyItems: 'center',
    '::after': { content: 'attr(data-other)', gridArea: '1 / 1', visibility: 'hidden' },
  },
  submitNow: { gridArea: '1 / 1' },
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

  const replacing = effectiveChoice === 'replace';
  const replaceLabel = t('e2ee.recovery.switchReplaceSubmit');
  const addLabel = t(
    requiresFileToAdd ? 'e2ee.recovery.switchAddContinueFile' : 'e2ee.recovery.switchAddSubmit'
  );
  const methods =
    replaceOnly && onMethodChange && availableMethods && availableMethods.length > 1
      ? availableMethods
      : [];
  const fieldsFor = methods.length > 0 ? methods : targetMethod ? [targetMethod] : [];
  const layer = (shown: boolean) => ({
    'aria-hidden': shown ? undefined : true,
    ...stylex.props(styles.layer, !shown && styles.hidden),
  });
  const consequences = (
    <span data-testid="e2ee-recovery-replace-old-backup-warning" {...stylex.props(styles.detail)}>
      {t('e2ee.recovery.replaceOldBackup')}
    </span>
  );

  const handleClose = () => {
    setPassword('');
    setConfirmPassword('');
    onClose();
  };

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) handleClose();
      }}
    >
      <AlertDialog.Content width={440} style={{ overflowY: 'auto' }}>
        <form
          {...stylex.props(styles.form)}
          onSubmit={(event) => {
            event.preventDefault();
            // While it closes, the dialog still shows what was asked.
            if (!open || !canSubmit || !targetMethod) return;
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
            <AlertDialog.Description xstyle={allowAdd && styles.screenReaderOnly}>
              {allowAdd ? t('e2ee.recovery.switchDescription') : replaceDescription}
            </AlertDialog.Description>
          </AlertDialog.Header>
          {allowAdd ? (
            <RadioGroup
              value={effectiveChoice}
              onValueChange={(value) => {
                if (value === 'replace' || value === 'add') setChoice(value);
              }}
              disabled={busy}
              aria-label={title}
            >
              <label {...stylex.props(styles.option, replacing && styles.selected)}>
                <span {...stylex.props(styles.radio)}>
                  <Radio value="replace" data-testid="e2ee-recovery-choice-replace" />
                </span>
                <span {...stylex.props(styles.optionText)}>
                  <span {...stylex.props(styles.name)}>
                    {t('e2ee.recovery.switchChoiceReplaceTitle')}
                    {recommendReplace && (
                      <Badge tone="neutral">{t('e2ee.recovery.recommended')}</Badge>
                    )}
                  </span>
                  <span {...stylex.props(styles.detail)}>{replaceDescription}</span>
                  {consequences}
                </span>
              </label>
              <label {...stylex.props(styles.option, !replacing && styles.selected)}>
                <span {...stylex.props(styles.radio)}>
                  <Radio value="add" data-testid="e2ee-recovery-choice-add" />
                </span>
                <span {...stylex.props(styles.optionText)}>
                  <span {...stylex.props(styles.name)}>
                    {t('e2ee.recovery.switchChoiceAddTitle')}
                  </span>
                  <span {...stylex.props(styles.detail)}>
                    {t('e2ee.recovery.switchChoiceAddDesc')}
                  </span>
                  {requiresFileToAdd && (
                    <span
                      data-testid="e2ee-recovery-file-unlock-notice"
                      {...stylex.props(styles.detail)}
                    >
                      {t('e2ee.recovery.switchFileUnlockNotice')}
                    </span>
                  )}
                </span>
              </label>
            </RadioGroup>
          ) : (
            <div {...stylex.props(styles.optionText)}>{consequences}</div>
          )}
          {uncoveredWorkspaces.length > 0 && (
            <Alert.Root tone="warning" data-testid="e2ee-recovery-replace-uncovered-warning">
              <Alert.Description>
                {t('e2ee.recovery.switchUncoveredWarning')}{' '}
                {uncoveredWorkspaces
                  .map((workspace) => workspace.name)
                  .join(t('e2ee.recovery.nameSeparator'))}
              </Alert.Description>
            </Alert.Root>
          )}
          {methods.length > 0 && targetMethod !== null && (
            <RadioGroup
              value={targetMethod}
              onValueChange={(value) => {
                if (value === 'passkey' || value === 'password' || value === 'file') {
                  onMethodChange?.(value);
                }
              }}
              disabled={busy}
              aria-label={t('e2ee.recovery.ways.title')}
            >
              {methods.map((method) => (
                <label
                  key={method}
                  {...stylex.props(styles.option, targetMethod === method && styles.selected)}
                >
                  <span {...stylex.props(styles.radio)}>
                    <Radio value={method} data-testid={`e2ee-recovery-replace-method-${method}`} />
                  </span>
                  <span {...stylex.props(styles.name)}>{t(`e2ee.recovery.${method}`)}</span>
                </label>
              ))}
            </RadioGroup>
          )}
          {(methods.length > 0 || targetMethod !== 'file') && (
            <div {...stylex.props(styles.stack)}>
              {fieldsFor.includes('password') && (
                <div {...layer(targetMethod === 'password')}>
                  <RecoveryNewPasswordFields
                    password={password}
                    confirmPassword={confirmPassword}
                    setPassword={setPassword}
                    setConfirmPassword={setConfirmPassword}
                    busy={busy}
                  />
                </div>
              )}
              {fieldsFor.includes('passkey') && (
                <div {...layer(targetMethod === 'passkey')}>
                  <Field.Root>
                    <Field.Label>{t('e2ee.recovery.passkeyNameLabel')}</Field.Label>
                    <Input
                      size="large"
                      data-testid="e2ee-recovery-passkey-label"
                      value={label}
                      maxLength={64}
                      disabled={busy}
                      onChange={(event) => setLabel(event.target.value)}
                    />
                    <Field.Description>{t('e2ee.recovery.passkeyNameHelp')}</Field.Description>
                  </Field.Root>
                </div>
              )}
              {fieldsFor.includes('file') && (
                <div {...layer(targetMethod === 'file')}>
                  <span {...stylex.props(styles.detail)}>{t('e2ee.recovery.fileNoneNote')}</span>
                </div>
              )}
            </div>
          )}
          {errorKey && (
            <Alert.Root tone="danger">
              <Alert.Description>{t(errorKey)}</Alert.Description>
            </Alert.Root>
          )}
          <AlertDialog.Footer>
            <AlertDialog.Cancel type="button">{t('common.cancel')}</AlertDialog.Cancel>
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
              <span
                data-other={allowAdd ? (replacing ? addLabel : replaceLabel) : undefined}
                {...stylex.props(styles.submit)}
              >
                <span {...stylex.props(styles.submitNow)}>
                  {replacing ? replaceLabel : addLabel}
                </span>
              </span>
            </Button>
          </AlertDialog.Footer>
        </form>
      </AlertDialog.Content>
    </AlertDialog.Root>
  );
}
