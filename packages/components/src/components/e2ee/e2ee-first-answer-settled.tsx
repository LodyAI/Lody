import { useContext, useLayoutEffect } from 'react';
import { FirstAnswerSettled } from './e2ee-first-answer-context';

/** Home can position the greeting (or show mobile onboarding) once the notice height is known. */
export function E2eeFirstAnswerSettled() {
  const onSettled = useContext(FirstAnswerSettled);
  useLayoutEffect(() => {
    onSettled?.();
  }, [onSettled]);
  return null;
}
