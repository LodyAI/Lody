import { useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { runConfirmedAction, type ConfirmedActionOptions } from '@/lib/run-confirmed-action';

/**
 * `runConfirmedAction` for a form dialog. Call it from the component that owns the
 * dialog's open state: once that component is gone nothing can show the form again,
 * so a failure offers Retry instead of Edit.
 */
export function useConfirmedForm() {
  const { t } = useTranslation();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return useCallback(
    (run: () => void | Promise<void>, options: Omit<ConfirmedActionOptions, 'canReopen'>) =>
      runConfirmedAction(t, run, { ...options, canReopen: () => mounted.current }),
    [t]
  );
}
