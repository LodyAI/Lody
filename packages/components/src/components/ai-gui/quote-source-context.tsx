'use client';

import { createContext, useContext, type ReactNode } from 'react';

export type QuoteSourceNavigationRequest = {
  /** Decoded snapshot text of the clicked quote span. */
  snapshot: string;
  /** ID of the user turn containing the clicked quote chip, when known. */
  fromMessageId?: string;
};

export type QuoteSourceNavigator = (
  request: QuoteSourceNavigationRequest
) => boolean | Promise<boolean>;

export type QuoteExpandedTarget = {
  blockId: string;
  jumpId: number;
};

/**
 * Navigates from a quoted message chip in a user bubble back to its original
 * message and highlights the quoted passage. Absent outside a conversation
 * stream (isolated stories, static cards), where chips fall back to a read-only
 * snapshot dialog.
 */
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
