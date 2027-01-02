import { useCallback, useState, type FormEvent } from 'react';
import { useAtomValue } from 'jotai';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { electronLoginPhaseAtom } from '@/atoms';
import { getIpcServices } from '@/lib/electron-ipc-client';

const styles = stylex.create({
  form: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    width: '100%',
    maxWidth: '384px',
  },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    width: '100%',
  },
  inputWrap: {
    flex: '1 1 auto',
    minWidth: 0,
  },
  error: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.destructive,
    textAlign: 'left',
  },
});

function isManualLoginCallbackEnabled(): boolean {
  return (
    typeof window !== 'undefined' &&
    (window as { __LODY_MANUAL_LOGIN_CALLBACK__?: boolean }).__LODY_MANUAL_LOGIN_CALLBACK__ === true
  );
}

function formatError(code: 'invalid_url' | 'not_waiting' | 'state_mismatch' | 'failed'): string {
  switch (code) {
    case 'invalid_url':
      return 'Paste the callback link copied from "Open Lody Desktop".';
    case 'not_waiting':
      return 'Start browser sign-in first.';
    case 'state_mismatch':
      return 'Callback link does not match the current sign-in attempt.';
    default:
      return 'Could not submit callback link.';
  }
}

/**
 * Shown only in local isolated test builds (`Lody Next Test`) that intentionally
 * do not register `lody://` or any channel protocol. Accepts the one-time PKCE
 * callback link copied from the browser so packaged runs without a terminal can
 * finish browser sign-in.
 */
export function DesktopManualLoginCallbackForm() {
  const phase = useAtomValue(electronLoginPhaseAtom);
  const [rawUrl, setRawUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (submitting) return;
      const trimmed = rawUrl.trim();
      if (!trimmed) {
        setError(formatError('invalid_url'));
        return;
      }
      const ipc = getIpcServices();
      if (!ipc) {
        setError(formatError('failed'));
        return;
      }
      setSubmitting(true);
      setError(null);
      try {
        const result = await ipc.auth.submitLoginCallbackUrl(trimmed);
        if (!result.ok) {
          setError(formatError(result.error));
          return;
        }
        setRawUrl('');
      } catch {
        setError(formatError('failed'));
      } finally {
        setSubmitting(false);
      }
    },
    [rawUrl, submitting]
  );

  if (!isManualLoginCallbackEnabled() || phase !== 'waiting') {
    return null;
  }

  return (
    <form
      onSubmit={(event) => void handleSubmit(event)}
      data-testid="desktop-login-callback-form"
      {...stylex.props(styles.form)}
    >
      <div {...stylex.props(styles.row)}>
        <div {...stylex.props(styles.inputWrap)}>
          <Input
            type="text"
            value={rawUrl}
            onChange={(event) => {
              setRawUrl(event.target.value);
              if (error) setError(null);
            }}
            placeholder="Paste sign-in callback link..."
            autoComplete="off"
            spellCheck={false}
            disabled={submitting}
            data-testid="desktop-login-callback-input"
          />
        </div>
        <Button
          type="submit"
          variant="secondary"
          disabled={submitting || !rawUrl.trim()}
          data-testid="desktop-login-callback-submit"
        >
          Finish sign-in
        </Button>
      </div>
      {error ? (
        <p role="alert" data-testid="desktop-login-callback-error" {...stylex.props(styles.error)}>
          {error}
        </p>
      ) : null}
    </form>
  );
}
