import { useAccountSettingsQueries } from '@/hooks/use-account-settings-queries';

/** Stays mounted with the workspace: an unobserved result is dropped after five minutes. */
export function AccountSettingsPreload() {
  useAccountSettingsQueries();
  return null;
}
