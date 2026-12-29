import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';

const styles = stylex.create({
  /* Room for all three digits, so the buttons beside it stay where they are. */
  percent: { minWidth: '4ch', textAlign: 'end', fontVariantNumeric: 'tabular-nums' },
});

/** Runs an export only while its source is still the one on screen. */
export type RunExport = <T>(
  operation: (assertCurrent: () => void, admitOutput: () => Promise<void>) => Promise<T>
) => Promise<T | undefined>;

type Outcome = 'idle' | 'working' | 'done' | 'failed';

const SHOW_OUTCOME_MS = 1800;

/** Says how the export went in place, so nothing else on the page has to move. */
export function ExportButton({
  label,
  doneLabel,
  ready = true,
  onExport,
}: {
  readonly label: string;
  readonly doneLabel: string;
  /** False while what it exports is still being drawn: a press then would do nothing. */
  readonly ready?: boolean;
  /** Resolves `false` when the reader backed out. Slow work can say how much of it is done. */
  readonly onExport: (onProgress: (share: number) => void) => Promise<boolean>;
}) {
  const { t, i18n } = useTranslation();
  const [outcome, setOutcome] = useState<Outcome>('idle');
  const [percent, setPercent] = useState<number | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (outcome !== 'done' && outcome !== 'failed') return undefined;
    const timer = window.setTimeout(() => setOutcome('idle'), SHOW_OUTCOME_MS);
    return () => window.clearTimeout(timer);
  }, [outcome]);

  const report = (share: number) => {
    if (mounted.current) setPercent(Math.floor(share * 100));
  };
  const run = async () => {
    setOutcome('working');
    setPercent(null);
    let next: Outcome;
    try {
      next = (await onExport(report)) ? 'done' : 'idle';
    } catch {
      next = 'failed';
    }
    if (mounted.current) setOutcome(next);
  };

  const text = {
    idle: label,
    working: t('annualReview.export.working', 'Painting…'),
    done: doneLabel,
    failed: t('annualReview.export.failed', 'That did not work. Try again'),
  }[outcome];
  return (
    <Button
      variant="secondary"
      size="large"
      disabled={!ready || outcome === 'working'}
      onClick={() => void run()}
    >
      <span aria-live="polite">{text}</span>
      {outcome === 'working' && percent !== null ? (
        <span aria-hidden="true" {...stylex.props(styles.percent)}>
          {new Intl.NumberFormat(toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language), {
            style: 'percent',
          }).format(percent / 100)}
        </span>
      ) : null}
    </Button>
  );
}
