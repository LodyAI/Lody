import type { CanonicalHistoryTransport } from './canonical-next-history-reader';

/**
 * Platform-neutral factory that lets host shells (e.g. Electron renderer's
 * `app-server-doc-bridge`) supply canonical `lody-app-protocol` history
 * transports to `@lody/components` without introducing any host import.
 */
export interface CanonicalWorkspaceTransportProvider {
  createHistoryTransport(workspaceId: string, sessionId: string): CanonicalHistoryTransport | null;
  disposeWorkspace?(workspaceId: string): void;
}

let canonicalWorkspaceTransportProvider: CanonicalWorkspaceTransportProvider | null = null;

/**
 * Registers (or clears) the active canonical workspace transport provider.
 * When unset (default Stable), existing session stores keep their default path.
 */
export function setCanonicalWorkspaceTransportProvider(
  provider: CanonicalWorkspaceTransportProvider | null
): void {
  canonicalWorkspaceTransportProvider = provider;
}

export function getCanonicalWorkspaceTransportProvider(): CanonicalWorkspaceTransportProvider | null {
  return canonicalWorkspaceTransportProvider;
}
