import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { PasswordInputLabels } from '../field/password-input';
import type { PaginationLabels } from '../table/pagination';
import type { TableLabels } from '../table/table';

/**
 * Every word a primitive says on its own, when the caller has not said it.
 *
 * The primitives never import product i18n, so their defaults are English: a
 * board and a test can render one without a dictionary. A host that speaks
 * another language states them once, at its root, through `UiLabelsProvider`;
 * a prop on the component still wins over anything stated here.
 */
export interface UiLabels {
  /** What a screen reader calls a Dialog's, Drawer's or Toast's cross. */
  close: string;
  passwordInput: PasswordInputLabels;
  table: TableLabels;
  pagination: PaginationLabels;
}

/** What a host states: any subset, each family merged over what is above it. */
export interface UiLabelsOverrides {
  close?: string;
  passwordInput?: Partial<PasswordInputLabels>;
  table?: Partial<TableLabels>;
  pagination?: Partial<PaginationLabels>;
}

export const DEFAULT_UI_LABELS: UiLabels = {
  close: 'Close',
  passwordInput: { show: 'Show password', hide: 'Hide password' },
  table: { selectAll: 'Select all', select: 'Select row' },
  pagination: {
    root: 'Pagination',
    previous: 'Previous page',
    next: 'Next page',
    page: (page) => `Page ${page}`,
    position: (page, pages) => `Page ${page} of ${pages}`,
    jump: 'Page',
  },
};

const UiLabelsContext = createContext<UiLabels>(DEFAULT_UI_LABELS);

export function mergeUiLabels(base: UiLabels, overrides: UiLabelsOverrides): UiLabels {
  return {
    close: overrides.close ?? base.close,
    passwordInput: { ...base.passwordInput, ...overrides.passwordInput },
    table: { ...base.table, ...overrides.table },
    pagination: { ...base.pagination, ...overrides.pagination },
  };
}

export interface UiLabelsProviderProps {
  labels: UiLabelsOverrides;
  children?: ReactNode;
}

/**
 * States the primitives' default words for everything under it. Nested
 * providers merge over the nearest one above, so a subtree can restate one
 * word without restating the rest.
 */
export function UiLabelsProvider({ labels, children }: UiLabelsProviderProps) {
  const parent = useContext(UiLabelsContext);
  const value = useMemo(() => mergeUiLabels(parent, labels), [parent, labels]);
  return <UiLabelsContext value={value}>{children}</UiLabelsContext>;
}

/** The words in force here: the nearest provider's, else English. */
export function useUiLabels(): UiLabels {
  return useContext(UiLabelsContext);
}
