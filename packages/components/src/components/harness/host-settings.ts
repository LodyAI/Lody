/*
 * Reads Sorbet's machine-wide Host settings from the TanStack Query layer
 * (`useSorbetHostSettings`) with serialized FIFO mutations and frame-0
 * optimistic updates derived from the shared MutationCache.
 */
import { useSorbetHostSettings, type SorbetHostSettingsState } from './sorbet';

export type HostSettings = SorbetHostSettingsState;

export function useHostSettings(): HostSettings {
  return useSorbetHostSettings();
}
