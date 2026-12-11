'use client';

import { createContext, useContext, type ReactNode } from 'react';

export type QuoteSourceNavigationRequest = {
  snapshot: string;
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

export function useQuoteExpandedTarget(): QuoteExpandedTarget | null {
  return useContext(QuoteExpandedTargetContext);
}
