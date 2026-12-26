import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';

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
  onExport,
}: {
  readonly label: string;
  readonly doneLabel: string;
  /** Resolves `false` when the reader backed out. */
  readonly onExport: () => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [outcome, setOutcome] = useState<Outcome>('idle');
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

  const run = async () => {
    setOutcome('working');
    let next: Outcome;
    try {
      next = (await onExport()) ? 'done' : 'idle';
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
      disabled={outcome === 'working'}
      onClick={() => void run()}
    >
      <span aria-live="polite">{text}</span>
    </Button>
  );
}
