'use client';

import { createContext, useCallback, useContext, useEffect, useRef, type ReactNode } from 'react';
import type { QuoteSource } from '@/lib/quote-source';

export type QuoteSourceNavigationRequest = {
  snapshot: string;
  /** Where the passage was quoted, when known; the text is searched for otherwise. */
  source?: QuoteSource;
  fromMessageId?: string;
};

export type QuoteSourceNavigator = (
  request: QuoteSourceNavigationRequest
) => boolean | Promise<boolean>;

export type QuoteExpandedTarget = {
  blockIds: readonly string[];
  jumpId: number;
};

const QuoteSourceNavigatorContext = createContext<QuoteSourceNavigator | null>(null);
const QuoteExpandedTargetContext = createContext<QuoteExpandedTarget | null>(null);

export function QuoteSourceNavigatorProvider({
  navigator,
  expandedTarget = null,
  children,
}: {
  navigator: QuoteSourceNavigator | null;
  expandedTarget?: QuoteExpandedTarget | null;
  children: ReactNode;
}) {
  return (
    <QuoteSourceNavigatorContext.Provider value={navigator}>
      <QuoteExpandedTargetContext.Provider value={expandedTarget}>
        {children}
      </QuoteExpandedTargetContext.Provider>
    </QuoteSourceNavigatorContext.Provider>
  );
}

export function useQuoteSourceNavigator(): QuoteSourceNavigator | null {
  return useContext(QuoteSourceNavigatorContext);
}

/**
 * Follow a quote to its source, or call `onMissing` when it cannot be found: at once
 * if that is already known. A newer request, or unmounting, withdraws a pending one.
 */
export function useQuoteNavigation(navigate: QuoteSourceNavigator | null | undefined) {
  const latestRequest = useRef(0);
  useEffect(
    () => () => {
      latestRequest.current += 1;
    },
    []
  );
  return useCallback(
    (request: QuoteSourceNavigationRequest, onMissing: () => void) => {
      const id = ++latestRequest.current;
      const settle = (found: boolean) => {
        if (!found && latestRequest.current === id) onMissing();
      };
      const result = navigate ? navigate(request) : false;
      if (typeof result === 'boolean') settle(result);
      else void result.then(settle, () => settle(false));
    },
    [navigate]
  );
}

export function useQuoteExpandedTarget(): QuoteExpandedTarget | null {
  return useContext(QuoteExpandedTargetContext);
}
