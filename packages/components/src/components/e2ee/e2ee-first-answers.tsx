import { createContext, useContext, useLayoutEffect, type ReactNode } from 'react';
import { ErrorBoundary } from '@/components/error-boundary';
import { useDelayedFlag } from '@/hooks/use-delayed-flag';

const Waiting = createContext(true);
const Settled = createContext<(() => void) | undefined>(undefined);

/** Keep lower-priority prompts from appearing just to be replaced by this one. */
export const useWaitsForFirstAnswer = () => useContext(Waiting);

/** Home can position the greeting (or show mobile onboarding) once the notice height is known. */
export function E2eeFirstAnswerSettled() {
  const onSettled = useContext(Settled);
  useLayoutEffect(() => {
    onSettled?.();
  }, [onSettled]);
  return null;
}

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
    <Settled.Provider value={onSettled}>
      <ErrorBoundary name="E2eeHomeNotices" variant="inline" onError={onSettled}>
        <Waiting.Provider value={!late}>{children}</Waiting.Provider>
      </ErrorBoundary>
      {late && <E2eeFirstAnswerSettled />}
    </Settled.Provider>
  );
}
