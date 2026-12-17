import i18next from 'i18next';
import type { PlatformProvider } from '@lody/platform';
import {
  hasEncryptedEvidenceForAnyAccount,
  readWorkspaceModeEvidence,
  retainWorkspaceModeProof,
} from './e2ee-workspace-storage';
import {
  describeAuthenticatedWorkspace,
  WORKSPACE_MODE_ADMISSION_TIMEOUT_MS,
  WorkspaceModeAdmissionTimeoutError,
} from '../providers/workspace-mode-admission';

// Direct HTTP uploads do not pass through the Streams token gate. The cloud
// composition supplies the same account-bound admission authority explicitly.
type Access = Pick<PlatformProvider, 'identity' | 'workspaces' | 'e2eeWorkspaces'>;
export interface AttachmentWorkspaceAccessOptions {
  /** Active user ID preserved by the session supervisor while `session` is `loading`. */
  pendingAccountId?: () => string | null;
  /** Re-triggers session confirmation when an optimistic or retrying session is idle. */
  refreshSession?: () => void;
}
let installed: Access | undefined;
let installedOptions: AttachmentWorkspaceAccessOptions | undefined;
const modeListeners = new Set<(accountId: string, workspaceId: string) => void>();
/** Same-window proof writes have no browser storage event. Listeners re-read
 * the retained evidence; the notification itself grants no mode authority. */
export function subscribeAttachmentWorkspaceMode(
  changed: (accountId: string, workspaceId: string) => void
) {
  modeListeners.add(changed);
  return () => {
    modeListeners.delete(changed);
  };
}
export function installAttachmentWorkspaceAccess(
  access: Access,
  options?: AttachmentWorkspaceAccessOptions
): () => void {
  if (installed && installed !== access)
    throw new Error('Attachment workspace access already installed');
  installed = access;
  installedOptions = options;
  return () => {
    if (installed === access) {
      installed = undefined;
      installedOptions = undefined;
    }
  };
}

export function formatAttachmentWorkspaceAccessError(
  error: unknown,
  translate?: (key: string) => string
): string | null {
  const t = translate ?? ((key: string) => i18next.t(key));
  if (
    error instanceof WorkspaceModeAdmissionTimeoutError ||
    (error instanceof Error && error.message === 'attachment_workspace_mode_unverified')
  ) {
    return t('sessions.sendError.attachmentConnectionRequired');
  }
  if (error instanceof Error && error.message === 'attachment_account_changed') {
    return t('sessions.sendError.attachmentAccountChanged');
  }
  return null;
}

function isUncertainUnauthenticated(
  state: ReturnType<Access['identity']['session']['get']>
): boolean {
  return state.status === 'unauthenticated' && state.uncertain === true;
}

function isPendingAuth(state: ReturnType<Access['identity']['session']['get']>): boolean {
  return state.status === 'loading' || isUncertainUnauthenticated(state);
}

function waitForAuthenticatedAccount(
  access: Access,
  options: AttachmentWorkspaceAccessOptions | undefined,
  expectedAccountId: string | undefined,
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    let settled = false;
    let unsubscribe = () => {};
    const finish = (result: { accountId: string } | { error: unknown }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener('abort', onAbort);
      if ('error' in result) reject(result.error);
      else resolve(result.accountId);
    };
    const onAbort = () => {
      finish({ error: signal?.reason ?? new DOMException('Aborted', 'AbortError') });
    };
    const check = () => {
      if (signal?.aborted) {
        onAbort();
        return;
      }
      if (installed !== access) {
        finish({ error: new Error('attachment_account_changed') });
        return;
      }
      const current = access.identity.session.get();
      if (current.status === 'unauthenticated' && !current.uncertain) {
        finish({ error: new Error('attachment_workspace_mode_unverified') });
        return;
      }
      if (current.status === 'loading' || current.status === 'unauthenticated') {
        const pendingUser = options?.pendingAccountId?.() ?? null;
        if (expectedAccountId && pendingUser && pendingUser !== expectedAccountId) {
          finish({ error: new Error('attachment_account_changed') });
        }
        return;
      }
      if (expectedAccountId && current.user.id !== expectedAccountId) {
        finish({ error: new Error('attachment_account_changed') });
        return;
      }
      finish({ accountId: current.user.id });
    };
    const timer = setTimeout(
      () => finish({ error: new WorkspaceModeAdmissionTimeoutError() }),
      timeoutMs
    );
    signal?.addEventListener('abort', onAbort, { once: true });
    unsubscribe = access.identity.session.subscribe(check);
    if (settled) unsubscribe();
    else check();
  });
}

/** Local-only IPC needs no cloud admission. Cloud preparation must verify mode
 * before either HTTP or its ordinary local fallback can see source bytes. */
export async function authorizePlaintextAttachmentPreparation(
  workspaceId: string,
  signal?: AbortSignal,
  accountId?: string
) {
  if (installed) await authorizePlaintextAttachmentUpload(workspaceId, signal, accountId);
}

/** No caller-provided `plaintext` flag authorizes sending a request body. */
export async function authorizePlaintextAttachmentUpload(
  workspaceId: string,
  signal?: AbortSignal,
  expectedAccountId?: string
) {
  const access = installed;
  const options = installedOptions;
  if (!access?.e2eeWorkspaces) throw new Error('attachment_workspace_mode_unverified');
  signal?.throwIfAborted();
  const startedAt = Date.now();
  const initial = access.identity.session.get();
  if (initial.status === 'unauthenticated' && !initial.uncertain)
    throw new Error('attachment_workspace_mode_unverified');
  if (
    initial.status === 'authenticated' &&
    expectedAccountId &&
    initial.user.id !== expectedAccountId
  )
    throw new Error('attachment_account_changed');
  if (isPendingAuth(initial)) {
    const pendingUser = options?.pendingAccountId?.() ?? null;
    if (expectedAccountId && pendingUser && pendingUser !== expectedAccountId)
      throw new Error('attachment_account_changed');
    options?.refreshSession?.();
  }
  const accountId =
    initial.status === 'authenticated'
      ? initial.user.id
      : isPendingAuth(initial) &&
          expectedAccountId &&
          options?.pendingAccountId?.() === expectedAccountId
        ? expectedAccountId
        : await waitForAuthenticatedAccount(
            access,
            options,
            expectedAccountId,
            signal,
            WORKSPACE_MODE_ADMISSION_TIMEOUT_MS
          );
  const samePendingOwner = () => options?.pendingAccountId?.() === accountId;
  const assertOwner = () => {
    signal?.throwIfAborted();
    const current = access.identity.session.get();
    if (
      installed !== access ||
      (current.status === 'unauthenticated' && !current.uncertain) ||
      (current.status === 'authenticated' && current.user.id !== accountId) ||
      (isPendingAuth(current) && !samePendingOwner())
    )
      throw new Error('attachment_account_changed');
  };
  const evidence = () => {
    assertOwner();
    const current = access.identity.session.get();
    const saved = readWorkspaceModeEvidence(localStorage, accountId, workspaceId);
    const listing = access.workspaces.state.get();
    const listed =
      listing.status === 'ready'
        ? listing.workspaces.find((item) => item.id === workspaceId)
        : undefined;
    if (
      saved.encrypted ||
      saved.rejected ||
      (isPendingAuth(current) && hasEncryptedEvidenceForAnyAccount(localStorage, workspaceId)) ||
      (listed &&
        ((listed.contentMode !== undefined && listed.contentMode !== 'plaintext') ||
          (listed.contentModeVersion !== undefined && listed.contentModeVersion !== 1) ||
          listed.genesisHash ||
          listed.cryptoOrgId))
    )
      throw new Error('e2ee_attachment_unprotected');
    return { saved, listed };
  };
  const { saved } = evidence();
  if (!saved.descriptor) {
    const remainingMs = Math.max(
      1,
      startedAt + WORKSPACE_MODE_ADMISSION_TIMEOUT_MS - Date.now()
    );
    const attempt = new AbortController();
    const forwardAbort = () => attempt.abort(signal?.reason);
    if (signal) {
      signal.throwIfAborted();
      signal.addEventListener('abort', forwardAbort, { once: true });
    }
    let sawAuthenticated = access.identity.session.get().status === 'authenticated';
    const checkSession = () => {
      if (attempt.signal.aborted) return;
      if (installed !== access) {
        attempt.abort(new Error('attachment_account_changed'));
        return;
      }
      const current = access.identity.session.get();
      if (current.status === 'authenticated') {
        if (current.user.id !== accountId) {
          attempt.abort(new Error('attachment_account_changed'));
          return;
        }
        sawAuthenticated = true;
        return;
      }
      if (current.status === 'unauthenticated') {
        if (current.uncertain) {
          options?.refreshSession?.();
          return;
        }
        attempt.abort(
          new Error(
            sawAuthenticated ? 'attachment_account_changed' : 'attachment_workspace_mode_unverified'
          )
        );
        return;
      }
      const pendingUser = options?.pendingAccountId?.() ?? null;
      if (pendingUser && pendingUser !== accountId) {
        attempt.abort(new Error('attachment_account_changed'));
      }
    };
    const unsubscribeSession = access.identity.session.subscribe(checkSession);
    let descriptor;
    try {
      checkSession();
      descriptor = await describeAuthenticatedWorkspace(
        {
          session: access.identity.session,
          workspaces: access.e2eeWorkspaces,
          accountId,
          workspaceId,
          signal: attempt.signal,
        },
        remainingMs
      );
    } catch (error) {
      if (!signal?.aborted && error instanceof Error && error.message === 'e2ee_account_changed') {
        throw new Error('attachment_account_changed', { cause: error });
      }
      throw error;
    } finally {
      unsubscribeSession();
      signal?.removeEventListener('abort', forwardAbort);
    }
    const { listed } = evidence();
    if (descriptor.workspaceId !== workspaceId)
      throw new Error('attachment_workspace_mode_unverified');
    // Retention validates the descriptor and rejects a downgrade against sticky
    // encryption evidence. It also lets runtime admission adopt the same result.
    retainWorkspaceModeProof(localStorage, accountId, listed?.slug ?? workspaceId, descriptor);
    for (const changed of modeListeners) changed(accountId, workspaceId);
    if ('contentMode' in descriptor && descriptor.contentMode === 'e2ee')
      throw new Error('e2ee_attachment_unprotected');
  }
  evidence();
}
