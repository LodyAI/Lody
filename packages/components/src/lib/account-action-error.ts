import type { TFunction } from 'i18next';

/**
 * An account settings action failed without a server-provided explanation.
 * The English message stays for logs; the display boundary renders `code`
 * through i18n (or relies on its already-localized toast title).
 */
export type AccountActionErrorCode =
  | 'avatar_update_failed'
  | 'password_reset_email_failed'
  | 'no_email'
  | 'not_authenticated';

export class AccountActionError extends Error {
  readonly code: AccountActionErrorCode;

  constructor(code: AccountActionErrorCode, message: string) {
    super(message);
    this.name = 'AccountActionError';
    this.code = code;
  }
}

/**
 * Toast description for a failed account action. Server messages pass through;
 * Lody's own failures map to localized copy, or to nothing when the toast title
 * already says everything.
 */
export function describeAccountActionError(error: unknown, t: TFunction): string | undefined {
  if (error instanceof AccountActionError) {
    switch (error.code) {
      case 'no_email':
        return t(
          'settings.profile.password.noEmail',
          'Your account has no email address to send the link to.'
        );
      case 'not_authenticated':
        return t('settings.profile.notAuthenticated', 'Your session has ended. Sign in again.');
      case 'avatar_update_failed':
      case 'password_reset_email_failed':
        return undefined;
    }
  }
  return error instanceof Error && error.message ? error.message : undefined;
}
