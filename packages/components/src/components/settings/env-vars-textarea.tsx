import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Textarea } from '@lody/ui/textarea';
import { Field as UiField } from '@lody/ui/field';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import { withClassName } from '@/lib/stylex';

const MONO = 'var(--font-mono, ui-monospace, monospace)';

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', gap: space[2], minWidth: 0 },
  textarea: {
    fontFamily: MONO,
    fontSize: uiText.subheadlineSize,
    lineHeight: uiText.subheadlineLeading,
    fontWeight: 400,
    letterSpacing: 'normal',
  },
  errors: { display: 'flex', flexDirection: 'column', gap: space[1] },
  error: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.destructive,
  },
  help: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
});

/** One invalid line. `code` is rendered through i18n by `formatEnvVarsParseError`. */
export type EnvVarsParseError =
  | { line: number; code: 'missing-separator' }
  | { line: number; code: 'empty-key' }
  | { line: number; code: 'invalid-key'; key: string };

/**
 * Result of parsing environment variables from text
 */
export interface EnvVarsParseResult {
  success: boolean;
  env: Record<string, string>;
  errors: EnvVarsParseError[];
}

type Translate = ReturnType<typeof useTranslation>['t'];

/** The user-facing line for one parse error. */
export function formatEnvVarsParseError(error: EnvVarsParseError, t: Translate): string {
  const message = (() => {
    switch (error.code) {
      case 'missing-separator':
        return t('agents.envVarsError.missingSeparator', 'Missing "=" separator');
      case 'empty-key':
        return t('agents.envVarsError.emptyKey', 'Empty key');
      case 'invalid-key':
        return t(
          'agents.envVarsError.invalidKey',
          'Invalid key "{{key}}": must start with a letter or underscore and contain only letters, digits, and underscores',
          { key: error.key }
        );
    }
  })();
  return t('agents.envVarsLineError', 'Line {{line}}: {{message}}', {
    line: error.line,
    message,
  });
}

/**
 * Parse environment variables from KEY=VALUE text format.
 * Each line should be in the format KEY=VALUE.
 * Empty lines and lines starting with # are ignored.
 *
 * @param text - The text to parse
 * @returns Parse result with env vars or errors
 */
export function parseEnvVarsText(text: string): EnvVarsParseResult {
  const lines = text.split('\n');
  const env: Record<string, string> = {};
  const errors: EnvVarsParseError[] = [];

  lines.forEach((line, index) => {
    let trimmedLine = line.trim();

    // Skip empty lines and comments
    if (trimmedLine === '' || trimmedLine.startsWith('#')) {
      return;
    }

    // Support shell-style `export KEY=VALUE` by stripping the leading `export`.
    // Only strip when followed by whitespace, so we don't accidentally drop
    // variables literally named `export…`.
    if (/^export\s+/i.test(trimmedLine)) {
      trimmedLine = trimmedLine.replace(/^export\s+/i, '');
    }

    // Find the first = sign
    const equalIndex = trimmedLine.indexOf('=');

    if (equalIndex === -1) {
      errors.push({ line: index + 1, code: 'missing-separator' });
      return;
    }

    if (equalIndex === 0) {
      errors.push({ line: index + 1, code: 'empty-key' });
      return;
    }

    const key = trimmedLine.slice(0, equalIndex).trim();
    const rawValue = trimmedLine.slice(equalIndex + 1);
    const quote = rawValue[0];
    const value =
      rawValue.length >= 2 &&
      (quote === '"' || quote === "'") &&
      rawValue[rawValue.length - 1] === quote
        ? rawValue.slice(1, -1)
        : rawValue;

    // Validate key format (alphanumeric + underscore, starts with letter or underscore)
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
      errors.push({ line: index + 1, code: 'invalid-key', key });
      return;
    }

    env[key] = value;
  });

  return {
    success: errors.length === 0,
    env,
    errors,
  };
}

/**
 * Convert environment variables record to KEY=VALUE text format
 *
 * @param env - Environment variables record
 * @returns Text in KEY=VALUE format
 */
export function envVarsToText(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

export interface EnvVarsTextareaHandle {
  /**
   * Ensure `name=` is present in the draft text and move focus + selection to its value.
   */
  prepareKey: (name: string) => void;
}

function findKeyLineRange(
  text: string,
  key: string
): { valueStart: number; valueEnd: number } | null {
  const lines = text.split('\n');
  let offset = 0;
  let lastMatch: { valueStart: number; valueEnd: number } | null = null;

  for (const line of lines) {
    const lineStart = offset;
    const lineContent = line.endsWith('\r') ? line.slice(0, -1) : line;
    offset += line.length + 1;

    const trimmed = lineContent.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    const leadingWs = lineContent.length - lineContent.trimStart().length;
    const withoutLeading = lineContent.slice(leadingWs);
    const exportMatch = /^export\s+/i.exec(withoutLeading);
    const bodyStartInLine = leadingWs + (exportMatch ? exportMatch[0].length : 0);
    const body = lineContent.slice(bodyStartInLine);
    const equalIndex = body.indexOf('=');
    if (equalIndex <= 0) continue;

    if (body.slice(0, equalIndex).trim() === key) {
      lastMatch = {
        valueStart: lineStart + bodyStartInLine + equalIndex + 1,
        valueEnd: lineStart + lineContent.length,
      };
    }
  }

  return lastMatch;
}

export interface EnvVarsTextareaProps {
  /**
   * Current value as Record<string, string>
   */
  value: Record<string, string>;
  /**
   * Called when valid environment variables are parsed
   */
  onChange: (env: Record<string, string>) => void;
  /**
   * Called with parse errors when text is invalid
   */
  onError?: (errors: EnvVarsParseError[]) => void;
  /**
   * Whether to show the label
   */
  showLabel?: boolean;
  /**
   * Custom label text
   */
  label?: string;
  /**
   * Custom placeholder text
   */
  placeholder?: string;
  /**
   * Number of rows for the textarea
   */
  rows?: number;
  /**
   * Additional class name for the container
   */
  className?: string;
  /**
   * Whether the textarea is disabled
   */
  disabled?: boolean;
}

/**
 * Environment variables textarea component.
 * Allows users to input environment variables in KEY=VALUE format.
 * Each line represents one environment variable.
 * Lines starting with # are treated as comments.
 * Empty lines are ignored.
 */
export const EnvVarsTextarea = React.forwardRef<EnvVarsTextareaHandle, EnvVarsTextareaProps>(
  function EnvVarsTextarea(
    {
      value,
      onChange,
      onError,
      showLabel = true,
      label,
      placeholder: customPlaceholder,
      rows = 4,
      className,
      disabled = false,
    },
    ref
  ) {
    const { t } = useTranslation();
    const textareaRef = React.useRef<HTMLTextAreaElement>(null);
    const pendingSelectionRef = React.useRef<{ start: number; end: number } | null>(null);
    const [text, setText] = React.useState(() => envVarsToText(value));
    const [parseErrors, setParseErrors] = React.useState<EnvVarsParseError[]>([]);

    const applyParsedResult = React.useCallback(
      (nextText: string) => {
        const result = parseEnvVarsText(nextText);
        setParseErrors(result.errors);
        onError?.(result.errors);
        onChange(result.env);
      },
      [onChange, onError]
    );

    React.useLayoutEffect(() => {
      const pending = pendingSelectionRef.current;
      if (!pending) return;
      pendingSelectionRef.current = null;
      const element = textareaRef.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(pending.start, pending.end);
    }, [text]);

    React.useImperativeHandle(
      ref,
      () => ({
        prepareKey(name: string) {
          const existing = findKeyLineRange(text, name);
          if (existing) {
            const element = textareaRef.current;
            if (element) {
              element.focus();
              element.setSelectionRange(existing.valueStart, existing.valueEnd);
            }
            return;
          }
          const prefix = text.length === 0 ? '' : text.endsWith('\n') ? text : `${text}\n`;
          const nextText = `${prefix}${name}=`;
          pendingSelectionRef.current = { start: nextText.length, end: nextText.length };
          setText(nextText);
          applyParsedResult(nextText);
        },
      }),
      [applyParsedResult, text]
    );

    // Sync text when value prop changes externally
    React.useEffect(() => {
      const currentParsed = parseEnvVarsText(text);
      const valueKeys = Object.keys(value).sort();
      const parsedKeys = Object.keys(currentParsed.env).sort();

      // Only update if the actual values differ
      if (
        JSON.stringify(valueKeys) !== JSON.stringify(parsedKeys) ||
        valueKeys.some((key) => value[key] !== currentParsed.env[key])
      ) {
        setText(envVarsToText(value));
        setParseErrors([]);
      }
    }, [value, text]);

    const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const newText = e.target.value;
      setText(newText);
      applyParsedResult(newText);
    };

    const hasErrors = parseErrors.length > 0;
    const displayLabel = label ?? t('agents.envVars');
    const placeholder =
      customPlaceholder ??
      t('agents.envVarsTextareaPlaceholder', {
        defaultValue: 'ENV_A=value1\nexport ENV_B=value2\n# This is a comment',
      });

    return (
      <div {...withClassName(stylex.props(styles.root), className)}>
        {showLabel && <UiField.Label>{displayLabel}</UiField.Label>}
        <Textarea
          ref={textareaRef}
          value={text}
          onChange={handleChange}
          placeholder={placeholder}
          rows={rows}
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
          xstyle={styles.textarea}
          // The well rings destructive from `aria-invalid`, so what a screen
          // reader hears and what is drawn are one fact.
          aria-invalid={hasErrors || undefined}
        />
        {hasErrors && (
          <div {...stylex.props(styles.errors)}>
            {parseErrors.map((error, index) => (
              <p key={index} {...stylex.props(styles.error)}>
                {formatEnvVarsParseError(error, t)}
              </p>
            ))}
          </div>
        )}
        <p {...stylex.props(styles.help)}>
          {t('agents.envVarsTextareaHelp', {
            defaultValue: 'One KEY=VALUE per line. Supports export, quotes, and # comments.',
          })}
        </p>
      </div>
    );
  }
);
