import type { CanonicalNavigationTransport } from '../hooks/use-navigation-view';
import type { AppServerInputReceipt } from '../lib/app-server-input-owner';
import type { CanonicalHistoryTransport } from './canonical-next-history-reader';

export interface CanonicalWorkspaceAttachmentDescriptor {
  readonly kind: 'image' | 'file';
  readonly fileName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export interface CanonicalWorkspaceAttachmentUpload extends CanonicalWorkspaceAttachmentDescriptor {
  readonly bytes: Uint8Array;
}

export interface CanonicalWorkspaceQuote {
  readonly id: string;
  readonly text: string;
}

export type CanonicalWorkspaceSendMode = 'send' | 'queue' | 'steer' | 'interruptAndSend';

export interface CanonicalWorkspaceSubmitParams {
  readonly sessionId: string;
  readonly inputId: string;
  readonly text: string;
  readonly mode: CanonicalWorkspaceSendMode;
  readonly expectedTurnId?: string;
  readonly attachments?: readonly CanonicalWorkspaceAttachmentDescriptor[];
  readonly quotes?: readonly CanonicalWorkspaceQuote[];
}

export interface CanonicalWorkspaceInputTransport {
  submit(
    params: CanonicalWorkspaceSubmitParams,
    signal?: AbortSignal
  ): Promise<AppServerInputReceipt>;
  lookupReceipt(
    sessionId: string,
    inputId: string,
    signal?: AbortSignal
  ): Promise<AppServerInputReceipt>;
  stopTurn(
    sessionId: string,
    expectedTurnId: string,
    signal?: AbortSignal
  ): Promise<'applied' | 'stale'>;
  stageAttachments(
    params: {
      readonly sessionId: string;
      readonly inputId: string;
      readonly text: string;
      readonly mode: CanonicalWorkspaceSendMode;
      readonly expectedTurnId?: string;
      readonly quotes?: readonly CanonicalWorkspaceQuote[];
      readonly attachments: readonly CanonicalWorkspaceAttachmentUpload[];
    },
    signal?: AbortSignal
  ): Promise<void>;
  cancelAttachmentStaging(sessionId: string, inputId: string): Promise<boolean>;
}

/**
 * Platform-neutral factory that lets host shells (e.g. Electron renderer's
 * `app-server-doc-bridge`) supply canonical `lody-app-protocol` history and
 * input transports to `@lody/components` without introducing any host import.
 */
export interface CanonicalWorkspaceTransportProvider {
  createHistoryTransport(workspaceId: string, sessionId: string): CanonicalHistoryTransport | null;
  createInputTransport?(workspaceId: string): CanonicalWorkspaceInputTransport | null;
  createNavigationTransport?(workspaceId: string): CanonicalNavigationTransport | null;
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
