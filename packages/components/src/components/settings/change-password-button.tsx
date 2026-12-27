import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowLeft } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { Spinner } from '@lody/ui/spinner';
import { toast } from '@/lib/toast';
import { describeAccountActionError } from '@/lib/account-action-error';
import { validateNewPassword } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Field as UiField } from '@lody/ui/field';
import { PasswordInput } from '@lody/ui/password-input';
import { Dialog } from '@/ui/dialog';
import { formatPasswordValidationFailure } from '@/lib/password-validation';

interface ChangePasswordButtonProps {
  /** Whether the account already has an email/password credential. */
  hasPassword: boolean;
  /**
   * Change the existing password. On success the caller signs the user out
   * (changing the password revokes other sessions), so this dialog just closes.
   */
  onChangePassword: (args: { currentPassword: string; newPassword: string }) => Promise<void>;
  /**
   * Verify the current password server-side before advancing to the new-password
   * step. Resolves true when correct. If omitted, step one advances without a
   * server check (the change is still verified at final submit).
   */
  onVerifyCurrentPassword?: (password: string) => Promise<boolean>;
  /** Send a "set up password" email for accounts that have no password yet. */
  onSetupPassword: () => Promise<void>;
  disabled?: boolean;
}

const styles = stylex.create({
  /** Clips the step sliding out while the next one slides in. */
  steps: { position: 'relative', overflow: 'hidden', paddingBlock: space[1] },
  field: { display: 'flex', flexDirection: 'column', gap: space[1.5] },
  fields: { display: 'flex', flexDirection: 'column', gap: space[3] },
  error: { margin: 0, fontSize: text.footnoteSize, lineHeight: 1.375, color: colors.destructive },
  icon: { width: '14px', height: '14px', flexShrink: 0 },
});

const slideVariants = {
  enter: (direction: number) => ({ x: direction > 0 ? 28 : -28, opacity: 0 }),
  center: { x: 0, opacity: 1 },
  exit: (direction: number) => ({ x: direction > 0 ? -28 : 28, opacity: 0 }),
};

export function ChangePasswordButton({
  hasPassword,
  onChangePassword,
  onVerifyCurrentPassword,
  onSetupPassword,
  disabled,
}: ChangePasswordButtonProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  // Two-step change flow: 0 = verify current password, 1 = enter new password.
  const [step, setStep] = useState(0);
  const [direction, setDirection] = useState(1);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Closing retires the attempt: its late answer must not reach the next form.
  const attempt = useRef(0);

  const reset = () => {
    attempt.current += 1;
    setIsVerifying(false);
    setStep(0);
    setDirection(1);
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setError(null);
  };

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) reset();
  };

  const handleSetup = async () => {
    setOpen(false);
    setIsSubmitting(true);
    try {
      await onSetupPassword();
      toast.success(t('settings.profile.password.setupSent'));
    } catch (err) {
      toast.error(t('settings.profile.password.setupFailed'), {
        description: describeAccountActionError(err, t),
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const goToNewStep = async () => {
    if (isVerifying) return;
    if (!currentPassword) {
      setError(t('settings.profile.password.currentRequired'));
      return;
    }
    if (onVerifyCurrentPassword) {
      const own = attempt.current;
      setIsVerifying(true);
      setError(null);
      try {
        const valid = await onVerifyCurrentPassword(currentPassword);
        if (attempt.current !== own) return;
        if (!valid) {
          setError(t('settings.profile.password.currentIncorrect'));
          return;
        }
      } catch {
        if (attempt.current === own) setError(t('settings.profile.password.verifyFailed'));
        return;
      } finally {
        if (attempt.current === own) setIsVerifying(false);
      }
    }
    setError(null);
    setDirection(1);
    setStep(1);
  };

  const goBack = () => {
    if (isSubmitting) return;
    setError(null);
    setDirection(-1);
    setStep(0);
  };

  const handleSubmit = async () => {
    const validation = validateNewPassword(newPassword);
    if (validation.ok === false) {
      setError(formatPasswordValidationFailure(validation, t, 'resetPassword'));
      return;
    }
    if (newPassword !== confirmPassword) {
      setError(t('settings.profile.password.mismatch'));
      return;
    }
    setError(null);
    const own = attempt.current;
    setIsSubmitting(true);
    try {
      await onChangePassword({ currentPassword, newPassword });
      // Success: the account is signing out; just close the dialog.
      setOpen(false);
    } catch {
      const message = t('common.error') + ' ' + t('common.tryAgain');
      if (attempt.current === own) setError(message);
      else toast.error(message);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <>
      <Button variant="secondary" size="small" disabled={disabled} onClick={() => setOpen(true)}>
        {hasPassword
          ? t('settings.profile.password.changeButton')
          : t('settings.profile.password.setupButton')}
      </Button>

      <Dialog.Root open={open} onOpenChange={handleOpenChange}>
        <Dialog.Content>
          {hasPassword ? (
            <>
              <Dialog.Header>
                <Dialog.Title>{t('settings.profile.password.dialogTitle')}</Dialog.Title>
                <Dialog.Description>
                  {step === 0
                    ? t('settings.profile.password.currentStepHint')
                    : t('settings.profile.password.newStepHint')}
                </Dialog.Description>
              </Dialog.Header>
              <div {...stylex.props(styles.steps)}>
                <AnimatePresence mode="wait" custom={direction} initial={false}>
                  {step === 0 ? (
                    <motion.div
                      key="step-current"
                      custom={direction}
                      variants={slideVariants}
                      initial="enter"
                      animate="center"
                      exit="exit"
                      transition={{ duration: 0.2, ease: 'easeInOut' }}
                      className={stylex.props(styles.field).className}
                    >
                      <UiField.Label htmlFor="current-password">
                        {t('settings.profile.password.currentLabel')}
                      </UiField.Label>
                      <PasswordInput
                        id="current-password"
                        autoComplete="current-password"
                        value={currentPassword}
                        onChange={(event) => {
                          setCurrentPassword(event.target.value);
                          setError(null);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            void goToNewStep();
                          }
                        }}
                        autoFocus
                      />
                      {error ? (
                        <p role="alert" {...stylex.props(styles.error)}>
                          {error}
                        </p>
                      ) : null}
                    </motion.div>
                  ) : (
                    <motion.div
                      key="step-new"
                      custom={direction}
                      variants={slideVariants}
                      initial="enter"
                      animate="center"
                      exit="exit"
                      transition={{ duration: 0.2, ease: 'easeInOut' }}
                      className={stylex.props(styles.fields).className}
                    >
                      <div {...stylex.props(styles.field)}>
                        <UiField.Label htmlFor="new-password">
                          {t('settings.profile.password.newLabel')}
                        </UiField.Label>
                        <PasswordInput
                          id="new-password"
                          autoComplete="new-password"
                          value={newPassword}
                          onChange={(event) => {
                            setNewPassword(event.target.value);
                            setError(null);
                          }}
                          autoFocus
                        />
                      </div>
                      <div {...stylex.props(styles.field)}>
                        <UiField.Label htmlFor="confirm-password">
                          {t('settings.profile.password.confirmLabel')}
                        </UiField.Label>
                        <PasswordInput
                          id="confirm-password"
                          autoComplete="new-password"
                          value={confirmPassword}
                          onChange={(event) => {
                            setConfirmPassword(event.target.value);
                            setError(null);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              void handleSubmit();
                            }
                          }}
                        />
                      </div>
                      {error ? (
                        <p role="alert" {...stylex.props(styles.error)}>
                          {error}
                        </p>
                      ) : null}
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
              <Dialog.Footer>
                {step === 0 ? (
                  <>
                    <Button
                      variant="secondary"
                      size="small"
                      onClick={() => handleOpenChange(false)}
                      disabled={isVerifying}
                    >
                      {t('common.cancel')}
                    </Button>
                    <Button
                      size="small"
                      onClick={() => {
                        void goToNewStep();
                      }}
                      disabled={!currentPassword || isVerifying}
                    >
                      {isVerifying ? <Spinner size="small" /> : null}
                      {t('settings.profile.password.continueButton')}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      variant="secondary"
                      size="small"
                      onClick={goBack}
                      disabled={isSubmitting}
                    >
                      <ArrowLeft {...stylex.props(styles.icon)} />
                      {t('common.back')}
                    </Button>
                    <Button
                      size="small"
                      onClick={() => {
                        void handleSubmit();
                      }}
                      disabled={isSubmitting || !newPassword || !confirmPassword}
                    >
                      {isSubmitting ? <Spinner size="small" /> : null}
                      {t('settings.profile.password.submitButton')}
                    </Button>
                  </>
                )}
              </Dialog.Footer>
            </>
          ) : (
            <>
              <Dialog.Header>
                <Dialog.Title>{t('settings.profile.password.setupDialogTitle')}</Dialog.Title>
                <Dialog.Description>
                  {t('settings.profile.password.setupDialogDescription')}
                </Dialog.Description>
              </Dialog.Header>
              <Dialog.Footer>
                <Button variant="secondary" size="small" onClick={() => handleOpenChange(false)}>
                  {t('common.cancel')}
                </Button>
                <Button
                  size="small"
                  onClick={() => {
                    void handleSetup();
                  }}
                  disabled={isSubmitting}
                >
                  {isSubmitting ? <Spinner size="small" /> : null}
                  {t('settings.profile.password.setupSubmitButton')}
                </Button>
              </Dialog.Footer>
            </>
          )}
        </Dialog.Content>
      </Dialog.Root>
    </>
  );
}
