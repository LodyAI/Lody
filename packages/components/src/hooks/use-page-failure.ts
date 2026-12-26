import { useCallback, useEffect, useRef } from 'react';
import { toast } from '@/lib/toast';

/**
 * For a page that shows its own failures. A confirmed action outlives the page, so a
 * failure that arrives after the user left it is reported as a toast instead.
 */
export function usePageFailure() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return useCallback((show: () => void, title: string, description?: string) => {
    if (mounted.current) show();
    else toast.error(title, description ? { description } : undefined);
  }, []);
}
