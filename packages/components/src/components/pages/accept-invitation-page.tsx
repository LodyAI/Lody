import * as stylex from '@stylexjs/stylex';
import { Building2 } from 'lucide-react';
import { Trans, useTranslation } from 'react-i18next';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';

import { Button } from '@lody/ui/button';
import { SecondaryPage } from '@/components/pages/secondary-page';

export type AcceptInvitationPageState =
  | 'loading'
  | 'auth_required'
  | 'account_mismatch'
  | 'verification_required'
  | 'idle'
  | 'success'
  | 'billing_blocked'
  | 'error';

export interface AcceptInvitationPageProps {
  state: AcceptInvitationPageState;
  invitationOrganizationName?: string | null;
  organizationName?: string | null;
  inviterName?: string | null;
  inviterEmail?: string | null;
  recipientEmailMasked?: string | null;
  invitationRole?: string | null;
  currentUserEmail?: string | null;
  errorMessage?: string;
  onContinue?: () => void;
  onSwitchAccount?: () => void;
  onVerifyEmail?: () => void;
  onAccept?: () => void;
  onOpenWorkspace?: () => void;
  onRetry?: () => void;
  onBackHome?: () => void;
}

const styles = stylex.create({
  workspaceIcon: {
    color: colors.secondaryLabel,
  },
  emphasis: {
    fontWeight: 500,
    color: colors.label,
  },
  identityList: {
    display: 'flex',
    flexDirection: 'column',
    margin: 0,
  },
  identityRow: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: space[3],
    paddingBlock: space[1.5],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  identityRowDivider: {
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  identityLabel: {
    color: colors.secondaryLabel,
    flexShrink: 0,
  },
  identityValue: {
    margin: 0,
    fontWeight: 500,
    color: colors.label,
    textAlign: 'end',
    minWidth: 0,
    wordBreak: 'break-word',
  },
});

export function AcceptInvitationPage({
  state,
  invitationOrganizationName = null,
  organizationName = null,
  inviterName = null,
  inviterEmail = null,
  recipientEmailMasked = null,
  invitationRole = null,
  currentUserEmail = null,
  errorMessage = '',
  onContinue,
  onSwitchAccount,
  onVerifyEmail,
  onAccept,
  onOpenWorkspace,
  onRetry,
  onBackHome,
}: AcceptInvitationPageProps) {
  const { t } = useTranslation();
  const workspaceName =
    invitationOrganizationName?.trim() ||
    organizationName?.trim() ||
    t('invite.idle.fallbackWorkspace', 'Workspace');
  const inviter = inviterName?.trim() || inviterEmail?.trim() || '';
  const normalizedRole = invitationRole?.trim().toLowerCase() || '';
  const roleLabel = normalizedRole
    ? t(`invite.role.${normalizedRole}`, normalizedRole, {
        defaultValue: normalizedRole,
      })
    : '';

  const workspaceMark = (
    <Building2
      size={20}
      strokeWidth={1.6}
      aria-hidden="true"
      {...stylex.props(styles.workspaceIcon)}
    />
  );
  const markLabel = t('invite.markLabel', 'Workspace and Lody');
  const roleNote = roleLabel ? t('invite.role.label', 'Role: {{role}}', { role: roleLabel }) : '';

  if (state === 'loading') {
    return (
      <SecondaryPage
        state="arrive"
        from={workspaceMark}
        markLabel={markLabel}
        title={t('invite.processing.title', 'Processing invitation')}
        description={t('invite.processing.description', 'Hang tight, this only takes a moment.')}
      />
    );
  }

  if (state === 'error' || state === 'billing_blocked') {
    return (
      <SecondaryPage
        state="blocked"
        from={workspaceMark}
        markLabel={markLabel}
        title={
          state === 'billing_blocked'
            ? t('invite.billing.title')
            : t('invite.error.title', 'Invitation unavailable')
        }
        description={errorMessage || t('invite.error.notFound', 'Invitation not found or expired.')}
        actions={
          <>
            <Button size="large" variant="secondary" onClick={onBackHome}>
              {t('invite.error.backButton', 'Back to home')}
            </Button>
            {state === 'billing_blocked' && (
              <Button size="large" onClick={onAccept}>
                {t('invite.billing.retry')}
              </Button>
            )}
            {state === 'error' && onRetry && (
              <Button size="large" onClick={onRetry}>
                {t('common.retry', 'Retry')}
              </Button>
            )}
          </>
        }
      />
    );
  }

  if (state === 'success') {
    return (
      <SecondaryPage
        state="done"
        from={workspaceMark}
        markLabel={markLabel}
        title={t('invite.success.title', "You're in")}
        description={
          <Trans
            i18nKey="invite.success.description"
            values={{ workspace: workspaceName }}
            defaults="Welcome to <strong>{{workspace}}</strong> — taking you there now…"
            components={{ strong: <span {...stylex.props(styles.emphasis)} /> }}
          />
        }
        actions={
          onOpenWorkspace ? (
            <Button size="large" onClick={onOpenWorkspace}>
              {t('invite.success.openWorkspace', 'Open workspace')}
            </Button>
          ) : undefined
        }
      />
    );
  }

  if (state === 'verification_required') {
    return (
      <SecondaryPage
        state="ask"
        from={workspaceMark}
        markLabel={markLabel}
        title={t('invite.verificationRequired.title', 'Verify the invited email')}
        description={t(
          'invite.verificationRequired.description',
          'For security, verify the email address named by this invitation before accepting it.'
        )}
        actions={
          <Button size="large" onClick={onVerifyEmail}>
            {t('invite.verificationRequired.continue', 'Continue to verification')}
          </Button>
        }
      />
    );
  }

  if (state === 'account_mismatch') {
    const invitedEmail = recipientEmailMasked?.trim() || '';
    const signedInEmail = currentUserEmail?.trim() || '';
    const hasIdentityComparison = Boolean(invitedEmail || signedInEmail);
    return (
      <SecondaryPage
        state="ask"
        from={workspaceMark}
        markLabel={markLabel}
        title={t('invite.accountMismatch.title', 'Switch accounts to continue')}
        description={t('invite.accountMismatch.workspace', 'Invitation to {{workspace}}', {
          workspace: workspaceName,
        })}
        well={
          hasIdentityComparison ? (
            <dl {...stylex.props(styles.identityList)}>
              {invitedEmail ? (
                <div {...stylex.props(styles.identityRow)}>
                  <dt {...stylex.props(styles.identityLabel)}>
                    {t('invite.accountMismatch.invitedEmail', 'Invited email')}
                  </dt>
                  <dd {...stylex.props(styles.identityValue)}>{invitedEmail}</dd>
                </div>
              ) : null}
              {signedInEmail ? (
                <div
                  {...stylex.props(
                    styles.identityRow,
                    Boolean(invitedEmail) && styles.identityRowDivider
                  )}
                >
                  <dt {...stylex.props(styles.identityLabel)}>
                    {t('invite.accountMismatch.signedInAs', 'Signed in as')}
                  </dt>
                  <dd {...stylex.props(styles.identityValue)}>{signedInEmail}</dd>
                </div>
              ) : null}
            </dl>
          ) : undefined
        }
        note={roleNote || undefined}
        actions={
          <>
            <Button size="large" variant="secondary" onClick={onBackHome}>
              {t('invite.error.backButton', 'Back to home')}
            </Button>
            <Button size="large" onClick={onSwitchAccount}>
              {t('invite.accountMismatch.switch', 'Switch account')}
            </Button>
          </>
        }
      />
    );
  }

  if (state === 'auth_required') {
    return (
      <SecondaryPage
        state="ask"
        from={workspaceMark}
        markLabel={markLabel}
        title={workspaceName}
        description={
          inviter
            ? t('invite.authRequired.invitedBy', '{{inviter}} invited you to collaborate.', {
                inviter,
              })
            : t('invite.idle.invited', 'You have been invited to collaborate.')
        }
        well={
          recipientEmailMasked ? (
            <Trans
              i18nKey="invite.authRequired.recipient"
              values={{ email: recipientEmailMasked }}
              defaults="Sign in or create an account with <strong>{{email}}</strong> to continue."
              components={{ strong: <span {...stylex.props(styles.emphasis)} /> }}
            />
          ) : undefined
        }
        note={roleNote || undefined}
        actions={
          <Button size="large" onClick={onContinue}>
            {t('invite.authRequired.continue', 'Continue with invited email')}
          </Button>
        }
      />
    );
  }

  return (
    <SecondaryPage
      state="ask"
      from={workspaceMark}
      markLabel={markLabel}
      title={workspaceName}
      description={
        inviter ? (
          <Trans
            i18nKey="invite.idle.invitedBy"
            values={{ inviter }}
            defaults="<strong>{{inviter}}</strong> invited you to collaborate."
            components={{ strong: <span {...stylex.props(styles.emphasis)} /> }}
          />
        ) : (
          t('invite.idle.invited', 'You have been invited to collaborate.')
        )
      }
      note={roleNote || undefined}
      actions={
        <Button size="large" onClick={onAccept}>
          {t('invite.idle.accept', 'Accept invitation')}
        </Button>
      }
    />
  );
}
