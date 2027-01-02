import { useCallback, useRef, type RefObject } from 'react';
import { smoothPanelHeight } from '@/lib/smooth-panel-height';

/** The ref for a dialog whose steps differ in height. `panel` receives the element, too. */
export function useSmoothPanelHeight(panel?: RefObject<HTMLDivElement | null>) {
  const stop = useRef<(() => void) | undefined>(undefined);
  return useCallback(
    (node: HTMLDivElement | null) => {
      if (panel) panel.current = node;
      // `Dialog.Content` forwards a callback ref without its cleanup, so this keeps it.
      stop.current?.();
      stop.current = node ? smoothPanelHeight(node) : undefined;
    },
    [panel]
  );
}
