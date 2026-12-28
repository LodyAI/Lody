import { isConvexUnauthenticatedError } from '@lody/shared';
import { decodeE2eeIpcError } from '@lody/shared/e2ee-ipc-error';
import { isLocalStorageFailure, requestFailureCode } from './e2ee-actionable-failure';
import { E2eeHistoryError, type VerifiedLedgerHistory } from './e2ee-ledger-history';
import {
  E2eeLocalEvidenceConflictError,
  E2eeLocalEvidenceCorruptError,
} from './e2ee-workspace-storage';
import { collectClientBuildInfo } from './client-build-info';
import {
  E2eeAccountUnavailableError,
  E2eeClientUpgradeRequiredError,
  E2eeWebAssemblyUnavailableError,
} from '../providers/cloud-e2ee-workspaces';

/** What stopped the encrypted workspace control page, and so which recovery is safe.
 * - `identity-conflict`: this device's creation pin or known mode disagrees with the
 *   server. Never resettable from the client; support must investigate.
 * - `progress-conflict`: the server history no longer contains what this device last
 *   verified (rollback or fork). Resettable only after support confirms the server.
 * - `local-corrupt`: an unreadable optional cache; deleting it is safe. */
export type E2eeControlFailureKind =
  | 'approval-required'
  | 'local-identity'
  | 'storage'
  | 'identity-busy'
  | 'permissions'
  | 'protection-unavailable'
  | 'restart-required'
  | 'custody-locked'
  | 'custody-indeterminate'
  | 'custody-unavailable'
  | 'network'
  | 'auth'
  | 'server'
  | 'mode'
  | 'upgrade'
  | 'wasm-unavailable'
  | 'identity-conflict'
  | 'progress-conflict'
  | 'local-corrupt';

/** Content-free custody guidance shared by opening and pairing surfaces. */
export const custodyFailureMessages = {
  'custody-locked': 'e2ee.custody.locked.help',
  'custody-indeterminate': 'e2ee.custody.indeterminate.help',
  'custody-unavailable': 'e2ee.custody.unavailable.help',
} as const;
export function custodyFailureMessage(kind: E2eeControlFailureKind): string | undefined {
  return kind in custodyFailureMessages
    ? custodyFailureMessages[kind as keyof typeof custodyFailureMessages]
    : undefined;
}

/** Project only the portable host's single typed failure, never a mixed cleanup cause. */
export function personalHostFailureCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  if (!('_tag' in error) || error._tag !== 'PersonalHostError') return undefined;
  return 'code' in error && typeof error.code === 'string' ? error.code : undefined;
}

/** Whether a failure came from missing WebAssembly private-key cryptography. */
export function isWasmUnavailableError(error: unknown): boolean {
  if (error instanceof E2eeWebAssemblyUnavailableError) return true;
  if (typeof error === 'object' && error !== null) {
    const record = error as { _tag?: unknown; code?: unknown; message?: unknown };
    if (
      (record._tag === 'PersonalHostError' ||
        record._tag === 'ContentError' ||
        record._tag === 'RecoveryVaultError' ||
        record._tag === 'NodeE2eeCustodyError') &&
      record.code === 'wasm-unavailable'
    ) {
      return true;
    }
    if (
      typeof record.code === 'string' &&
      /\b(?:e2ee_(?:recovery_)?)?wasm[-_]unavailable\b/.test(record.code)
    ) {
      return true;
    }
    if (
      typeof record.message === 'string' &&
      /\b(?:e2ee_(?:recovery_)?)?wasm[-_]unavailable\b/.test(record.message)
    ) {
      return true;
    }
  }
  return false;
}

export interface E2eeControlFailure {
  kind: E2eeControlFailureKind;
  code: string;
  position?: number;
}

const identityConflicts = new Set([
  'Genesis pin changed',
  'Workspace identity must be checked again',
  'Workspace mode conflicts with encrypted evidence',
  'Immutable workspace mode changed',
  'Legacy workspace cannot become encrypted',
]);

const stickyCorruption = new Set(['Invalid genesis pin', 'Invalid encrypted evidence']);

/** Backend codes that mean "temporarily unavailable", never "records disagree". */
const transientServerCodes = new Set(['e2ee_ledger_unavailable']);
function serverCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('data' in error)) return null;
  const data = (error as { data?: unknown }).data;
  return typeof data === 'object' &&
    data !== null &&
    'code' in data &&
    typeof data.code === 'string'
    ? data.code
    : null;
}

/** A portable host's typed failure says what failed; only `network` and `closed` are
 * availability. Anything else shown as "offline" would hide a real error. */
const portableKinds: Partial<Record<string, E2eeControlFailureKind>> = {
  // Data handed to the host (normally a server reply) failed its strict validation.
  'invalid-input': 'server',
  corrupt: 'local-identity',
  storage: 'storage',
  'protection-unavailable': 'protection-unavailable',
  'restart-required': 'restart-required',
  unsupported: 'upgrade',
  'upgrade-required': 'upgrade',
  'wasm-unavailable': 'wasm-unavailable',
  unauthorized: 'auth',
  'scope-mismatch': 'auth',
  revoked: 'approval-required',
};

/** Classify a control-page failure. Unknown untyped errors are treated as transport
 * failures; typed portable-host failures keep their own kind. */
export function classifyE2eeControlFailure(error: unknown): E2eeControlFailure {
  // Inspect only a direct typed custody failure. A mixed close/operation Cause
  // retains its owner and cannot be flattened into a recoverable display hint.
  if (
    typeof error === 'object' &&
    error !== null &&
    '_tag' in error &&
    error._tag === 'ClientCustodyError' &&
    'reason' in error
  ) {
    const reason = error.reason;
    if (reason === 'identity-lost') return { kind: 'approval-required', code: reason };
    if (reason === 'corrupt') return { kind: 'custody-indeterminate', code: reason };
    if (reason === 'locked' || reason === 'indeterminate' || reason === 'unavailable')
      return { kind: `custody-${reason}`, code: reason };
  }
  if (isWasmUnavailableError(error))
    return { kind: 'wasm-unavailable', code: 'e2ee_wasm_unavailable' };
  const portable = personalHostFailureCode(error);
  if (portable === 'history-conflict') return { kind: 'progress-conflict', code: portable };
  if (portable === 'identity-lost' || portable === 'approval-required')
    return { kind: 'approval-required', code: portable };
  const portableKind = portable === undefined ? undefined : portableKinds[portable];
  if (portableKind)
    return {
      kind: portableKind,
      code:
        portableKind === 'local-identity' ||
        portableKind === 'storage' ||
        portableKind === 'protection-unavailable' ||
        portableKind === 'restart-required'
          ? `e2ee_${portable}`
          : portable!,
    };
  const message = error instanceof Error ? error.message : '';
  if (/\be2ee_upgrade-required\b/.test(message))
    return { kind: 'upgrade', code: 'upgrade-required' };
  if (/\be2ee_wasm_unavailable\b/.test(message))
    return { kind: 'wasm-unavailable', code: 'e2ee_wasm_unavailable' };
  // Main erased only this device's identity; the member pairs a new device key.
  if (/\be2ee_device_revoked$/.test(message))
    return { kind: 'approval-required', code: 'device-revoked' };
  // The desktop holds no identity binding for this workspace: it never joined (the
  // workspace was created or joined on another device). Like a portable host's
  // `approval-required`, the next step is approval from another device; there is
  // no local original to restore or archive.
  if (/\be2ee_missing-binding\b/.test(message))
    return { kind: 'approval-required', code: 'missing-binding' };
  if (message.includes('e2ee_local-evidence-conflict'))
    return { kind: 'progress-conflict', code: 'local-evidence-conflict' };
  if (message.includes('e2ee_genesis_conflict') || message.includes('e2ee_conflict'))
    return { kind: 'identity-conflict', code: 'pin-mismatch' };
  const decodedIpc = error instanceof Error ? decodeE2eeIpcError(error) : undefined;
  if (decodedIpc?.code === 'custody_locked')
    return { kind: 'custody-locked', code: 'e2ee_custody_locked' };
  const local =
    /\be2ee_(permissions|identity-lost|corrupt|rewrap-failed|custody_unavailable|identity-busy|local-history-recovery-required|trusted-pin-unavailable|local-data-incompatible|restart-required|storage|protection-unavailable)\b/.exec(
      message
    );
  if (local) {
    const code = `e2ee_${local[1]}`;
    switch (local[1]) {
      case 'storage':
        return { kind: 'storage', code };
      case 'identity-busy':
        return { kind: 'identity-busy', code };
      case 'permissions':
        return { kind: 'permissions', code };
      case 'protection-unavailable':
        return { kind: 'protection-unavailable', code };
      case 'restart-required':
        return { kind: 'restart-required', code };
      default:
        return { kind: 'local-identity', code };
    }
  }

  if (error instanceof E2eeHistoryError) {
    if (error.kind === 'local-conflict')
      return {
        kind: error.code === 'pin-mismatch' ? 'identity-conflict' : 'progress-conflict',
        code: error.code,
      };
    return { kind: 'server', code: error.code, position: error.position };
  }
  if (error instanceof E2eeLocalEvidenceConflictError)
    return {
      kind: identityConflicts.has(error.message) ? 'identity-conflict' : 'progress-conflict',
      code: error.message,
    };
  if (error instanceof E2eeLocalEvidenceCorruptError)
    // Unreadable sticky identity evidence is not a cache; deleting it would allow a downgrade.
    return {
      kind: stickyCorruption.has(error.message) ? 'identity-conflict' : 'local-corrupt',
      code: error.message,
    };
  if (error instanceof E2eeClientUpgradeRequiredError)
    return { kind: 'upgrade', code: error.message };
  if (isConvexUnauthenticatedError(error)) return { kind: 'auth', code: 'unauthenticated' };
  if (
    error instanceof E2eeAccountUnavailableError ||
    (error instanceof Error && error.message === 'e2ee_account_changed')
  )
    return { kind: 'auth', code: error.message };
  if (error instanceof Error && error.message === 'Not an encrypted workspace')
    return { kind: 'mode', code: 'not-encrypted' };
  if (error instanceof Error && error.message === 'e2ee_workspace_mode_unavailable')
    return { kind: 'mode', code: error.message };
  // The backend's ledger storage being briefly unreachable is an availability problem,
  // not records that failed verification: it clears on its own and a refresh retries.
  const code =
    error instanceof Error && error.message.startsWith('e2ee_') ? error.message : serverCode(error);
  if (code && transientServerCodes.has(code)) return { kind: 'network', code };
  if (code) return { kind: 'server', code };
  if (isLocalStorageFailure(error))
    return {
      kind: 'storage',
      code: requestFailureCode(error) ?? (error instanceof Error ? error.name : 'storage'),
    };
  return { kind: 'network', code: error instanceof Error ? error.name : typeof error };
}

/** Support bundle: public identifiers, hashes, counts and error codes only. It never
 * contains account IDs, keys, signatures or record bodies. */
export function e2eeControlDiagnostics(input: {
  workspaceId: string;
  genesisHash?: string;
  localPin: string | null;
  observed: { length: number; headHash: string } | null;
  history: VerifiedLedgerHistory | null;
  failure: E2eeControlFailure | null;
  now?: Date;
}): string {
  return JSON.stringify(
    {
      kind: 'lody-e2ee-workspace-diagnostics',
      version: 1,
      capturedAt: (input.now ?? new Date()).toISOString(),
      client: collectClientBuildInfo(),
      workspaceId: input.workspaceId,
      genesisHash: input.genesisHash ?? null,
      localPin: input.localPin,
      observed: input.observed && {
        length: input.observed.length,
        headHash: input.observed.headHash,
      },
      server: input.history && {
        checkpoint: input.history.page.checkpoint,
        verifiedLength: input.history.view.length,
        upgradeRequiredAt: input.history.upgradeRequiredAt ?? null,
        complete: input.history.page.nextCursor === null,
      },
      failure: input.failure,
    },
    null,
    2
  );
}
