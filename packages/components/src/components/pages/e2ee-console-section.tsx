import type { ReactNode } from 'react';

/** Sections of encrypted workspace management. Old links name one as `tab`. */
export const E2EE_CONSOLE_TABS = [
  'overview',
  'members',
  'devices',
  'security',
  'recovery',
] as const;
export type E2eeConsoleTab = (typeof E2EE_CONSOLE_TABS)[number];

/** Places host-owned content (team invitations, pairing, recovery) in one section.
 * It renders its children unchanged; the page reads `tab` to decide where. */
export function E2eeConsoleSection(props: { tab: E2eeConsoleTab; children: ReactNode }) {
  return <>{props.children}</>;
}
