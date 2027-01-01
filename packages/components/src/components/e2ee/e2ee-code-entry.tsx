import * as stylex from '@stylexjs/stylex';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Input } from '@lody/ui/input';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { duration, ease, space, text as type } from '@lody/ui/tokens/scales.stylex';
import { localCodeError } from '@/lib/e2ee-local-code-error';

const CODE_CHARS = 28;
/** A code, up to the last character typed so far. */
const CODE_SO_FAR = /^[\da-z\s-]*[\da-z]$/i;
/** In groups of four, as the other screen shows it. */
const grouped = (code: string) => code.replace(/[\s-]/g, '').replace(/.{4}(?=.)/g, '$&-');

const appear = stylex.keyframes({ from: { opacity: 0 } });
const refuse = stylex.keyframes({
  '20%, 60%': { transform: 'translateX(-4px)' },
  '40%, 80%': { transform: 'translateX(4px)' },
});

const styles = stylex.create({
  form: { display: 'flex', flexDirection: 'column', gap: space[2] },
  help: {
    margin: 0,
    fontSize: type.footnoteSize,
    lineHeight: type.footnoteLeading,
    color: colors.secondaryLabel,
    textWrap: 'balance',
    overflowWrap: 'anywhere',
    // Room for an answer about the code, so the ways on below stay where they are.
    minHeight: `calc(3 * ${type.footnoteLeading})`,
  },
  checking: { display: 'inline-flex', alignItems: 'center', gap: space[1.5] },
  error: {
    color: colors.destructive,
    animationName: appear,
    animationDuration: duration.regular,
    animationTimingFunction: ease.standard,
  },
  refused: {
    animationName: { default: refuse, '@media (prefers-reduced-motion: reduce)': 'none' },
    animationDuration: duration.slow,
  },
  code: {
    textTransform: { default: 'uppercase', '::placeholder': 'none' },
    fontFamily: { default: 'var(--font-mono)', '::placeholder': 'inherit' },
    fontVariantNumeric: 'slashed-zero',
  },
});

/**
 * The code another screen shows, typed or pasted. It is checked here first: a complete
 * code moves on by itself, and one wrong character is named before anything is sent.
 */
export function E2eeCodeEntry({
  onCode,
  busy,
  error,
  onEdit,
  defaultValue = '',
  autoFocus,
  testId,
}: {
  onCode: (code: string) => void;
  busy: boolean;
  /** What the host answered about the last code, already translated. */
  error?: string | null;
  /** The person changed the code, so the last answer no longer applies. */
  onEdit?: (text: string) => void;
  /** What was already typed, when the field went away for a moment. */
  defaultValue?: string;
  autoFocus: boolean;
  testId: string;
}) {
  const { t } = useTranslation();
  const helpId = useId();
  const [value, setValue] = useState(defaultValue);
  const [submitted, setSubmitted] = useState(false);
  const local = localCodeError(value);
  const complete = value.replace(/[\s-]/g, '').length >= CODE_CHARS;
  const message = error ?? (local && (complete || submitted) ? t(local) : null);
  const change = (next: string) => {
    setValue(next);
    setSubmitted(false);
    onEdit?.(next);
    if (!busy && localCodeError(next) === null) onCode(next.trim());
  };
  return (
    <form
      {...stylex.props(styles.form)}
      onSubmit={(event) => {
        event.preventDefault();
        setSubmitted(true);
        if (!busy && local === null) onCode(value.trim());
      }}
    >
      <Input
        size="large"
        xstyle={[styles.code, !busy && Boolean(message) && styles.refused]}
        data-testid={testId}
        aria-label={t('e2ee.accountPair.code.label')}
        aria-describedby={helpId}
        aria-invalid={message ? true : undefined}
        placeholder={t('e2ee.codeEntry.placeholder')}
        value={value}
        maxLength={200}
        autoFocus={autoFocus}
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        readOnly={busy}
        onChange={({ target, nativeEvent }) => {
          const { value: text, selectionEnd } = target;
          const composing = 'isComposing' in nativeEvent && nativeEvent.isComposing;
          // Setting the text moves the caret to its end, so it has to be there already.
          const tidy = !composing && selectionEnd === text.length && CODE_SO_FAR.test(text);
          change(tidy ? grouped(text) : text);
        }}
      />
      <p
        id={helpId}
        role={busy ? 'status' : message ? 'alert' : undefined}
        {...stylex.props(styles.help, !busy && Boolean(message) && styles.error)}
      >
        {busy ? (
          <span {...stylex.props(styles.checking)}>
            <Spinner size="small" label={null} />
            {t('e2ee.letIn.checking')}
          </span>
        ) : (
          (message ?? t('e2ee.codeEntry.help'))
        )}
      </p>
    </form>
  );
}
