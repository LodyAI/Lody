import type { ReactNode } from 'react';
import { ErrorBoundary } from '@/components/error-boundary';
import { useDelayedFlag } from '@/hooks/use-delayed-flag';
import { FirstAnswerSettled, FirstAnswerWaiting } from './e2ee-first-answer-context';
import { E2eeFirstAnswerSettled } from './e2ee-first-answer-settled';

/** The one clock for all Home prompts below. After 5 seconds a read without an answer counts
 * as unknown and hides nothing any more; a late answer still counts. Key it by account and
 * workspace. */
export function E2eeFirstAnswers({
  onSettled,
  children,
}: {
  onSettled?: () => void;
  children: ReactNode;
}) {
  const late = useDelayedFlag(true, 5_000);
  return (
    <FirstAnswerSettled.Provider value={onSettled}>
      <ErrorBoundary name="E2eeHomeNotices" variant="inline" onError={onSettled}>
        <FirstAnswerWaiting.Provider value={!late}>{children}</FirstAnswerWaiting.Provider>
      </ErrorBoundary>
      {late && <E2eeFirstAnswerSettled />}
    </FirstAnswerSettled.Provider>
  );
}
