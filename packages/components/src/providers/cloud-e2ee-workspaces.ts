import type {
  E2eeWorkspacePrepared,
  E2eeWorkspacePrepareInput,
  PlatformE2eeWorkspaces,
  PlatformSessionState,
} from '@lody/platform';

/** Local authentication hydration can recover without changing the account ID. */
export class E2eeAccountUnavailableError extends Error {
  constructor() {
    super('e2ee_account_unavailable');
  }
}

/** The server describes a mode or activation newer than this client implements.
 * Fails closed like any unknown mode, but tells the user to update instead of
 * reporting a damaged workspace. */
export class E2eeClientUpgradeRequiredError extends Error {
  constructor() {
    super('e2ee_client_upgrade_required');
    this.name = 'E2eeClientUpgradeRequiredError';
  }
}

/** Encrypted workspaces require WebAssembly for private-key cryptography (no JS fallback). */
export class E2eeWebAssemblyUnavailableError extends Error {
  readonly code = 'e2ee_wasm_unavailable';
  constructor() {
    super('e2ee_wasm_unavailable');
    this.name = 'E2eeWebAssemblyUnavailableError';
  }
}

export const E2EE_WORKSPACE_ACTION_TIMEOUT_MS = 30_000;

/** Bounded timeout for critical Convex E2EE actions so a half-open socket cannot lock forms. */
export class E2eeActionTimeoutError extends Error {
  readonly code = 'e2ee_timeout';
  constructor(action: 'create' | 'deleteWorkspace', timeoutMs: number) {
    super(`e2ee_timeout: ${action} did not respond within ${timeoutMs}ms`);
    this.name = 'E2eeActionTimeoutError';
  }
}

export function isE2eeActionTimeoutError(error: unknown): boolean {
  if (error instanceof E2eeActionTimeoutError) return true;
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; name?: unknown; message?: unknown };
  return (
    record.code === 'e2ee_timeout' ||
    record.name === 'E2eeActionTimeoutError' ||
    (typeof record.message === 'string' && record.message.includes('e2ee_timeout'))
  );
}

function withActionTimeout<T>(
  action: 'create' | 'deleteWorkspace',
  promise: Promise<T>,
  timeoutMs: number
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new E2eeActionTimeoutError(action, timeoutMs));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/** Bind the native creation intent and cloud receipt to the same live account.
 * Raw network calls retain ownership until settlement; a logout only invalidates
 * their UI result. It never deletes a potentially committed local key or intent.
 */
export function createCloudE2eeWorkspaces(input: {
  session: () => PlatformSessionState;
  remote: Pick<
    PlatformE2eeWorkspaces,
    | 'create'
    | 'deleteWorkspace'
    | 'describe'
    | 'history'
    | 'memberProfiles'
    | 'subscribeLedgerHead'
    | 'reportDeviceProfile'
  >;
  prepareCreation?: PlatformE2eeWorkspaces['prepareCreation'];
  runtime?: PlatformE2eeWorkspaces['runtime'];
  onWorkspaceCreated?: (workspace: {
    id: string;
    name: string;
    slug: string;
    contentMode: 'e2ee';
    contentModeVersion: number;
    cryptoOrgId: string;
    genesisHash: string;
  }) => void;
  refreshWorkspaces: () => Promise<void>;
  actionTimeoutMs?: number;
}): PlatformE2eeWorkspaces {
  const prepared = new Map<string, E2eeWorkspacePrepared>();
  const prepareCreation = input.prepareCreation;
  const actionTimeoutMs = input.actionTimeoutMs ?? E2EE_WORKSPACE_ACTION_TIMEOUT_MS;
  const account = () => {
    const session = input.session();
    if (session.status !== 'authenticated') throw new E2eeAccountUnavailableError();
    return session.user.id;
  };
  const assertAccount = (owner: string) => {
    if (account() !== owner) throw new Error('e2ee_account_changed');
  };
  const intentKey = (owner: string, requestId: string) => JSON.stringify([owner, requestId]);

  return {
    ...(input.remote.subscribeLedgerHead
      ? {
          subscribeLedgerHead: ((request, changed, failed) => {
            const owner = account();
            const workspaceId = request.workspaceId;
            let stopped = false;
            const current = () => {
              const session = input.session();
              return !stopped && session.status === 'authenticated' && session.user.id === owner;
            };
            const unsubscribe = input.remote.subscribeLedgerHead!(
              { workspaceId },
              (head) => {
                if (current() && head.workspaceId === workspaceId) changed(head);
              },
              (error) => {
                if (current()) failed(error);
              }
            );
            return () => {
              stopped = true;
              unsubscribe();
            };
          }) satisfies NonNullable<PlatformE2eeWorkspaces['subscribeLedgerHead']>,
        }
      : {}),
    ...(input.remote.memberProfiles
      ? {
          memberProfiles: async (request: { workspaceId: string }) => {
            const owner = account();
            const workspaceId = request.workspaceId;
            const result = await input.remote.memberProfiles!({ workspaceId });
            assertAccount(owner);
            if (result.workspaceId !== workspaceId) throw new Error('e2ee_profiles_scope_mismatch');
            // Keep only display fields; callers must resolve IDs through verified ledger state.
            return {
              workspaceId,
              devices: result.devices?.map(({ signingPublicKey, profile }) => ({
                signingPublicKey,
                profile,
              })),
              profiles: result.profiles.map(({ cryptoUserId, name, image }) => ({
                cryptoUserId,
                name,
                image,
              })),
            };
          },
        }
      : {}),
    ...(input.remote.reportDeviceProfile
      ? {
          reportDeviceProfile: async (
            request: Parameters<NonNullable<PlatformE2eeWorkspaces['reportDeviceProfile']>>[0]
          ) => {
            const owner = account();
            const result = await input.remote.reportDeviceProfile!(request);
            assertAccount(owner);
            return result;
          },
        }
      : {}),
    ...(input.runtime ? { runtime: input.runtime } : {}),
    ...(prepareCreation
      ? {
          prepareCreation: async (request: E2eeWorkspacePrepareInput) => {
            const owner = account();
            if (request.accountId !== owner) throw new Error('e2ee_account_changed');
            const captured = { ...request };
            const result = await prepareCreation(captured);
            assertAccount(owner);
            if (
              result.accountId !== owner ||
              result.requestId !== captured.requestId ||
              result.name !== captured.name ||
              result.slug !== captured.slug
            ) {
              throw new Error('e2ee_preparation_mismatch');
            }
            prepared.set(intentKey(owner, captured.requestId), { ...result });
            return { ...result };
          },
        }
      : {}),
    create: async (request) => {
      const owner = account();
      const original = prepared.get(intentKey(owner, request.requestId));
      if (
        !original ||
        request.accountId !== owner ||
        request.developerMode !== true ||
        request.name !== original.name ||
        request.slug !== original.slug ||
        request.genesisRecordHex !== original.genesisRecordHex ||
        request.deviceCredentialHash !== original.deviceCredentialHash
      ) {
        throw new Error('e2ee_preparation_required');
      }
      const result = await withActionTimeout(
        'create',
        input.remote.create({ ...request }),
        actionTimeoutMs
      );
      assertAccount(owner);
      if (
        result.contentMode !== 'e2ee' ||
        result.contentModeVersion !== 1 ||
        result.activation !== 'control-only' ||
        result.genesisHash !== original.genesisHashHex ||
        result.cryptoOrgId !== original.genesisHashHex ||
        result.name !== original.name ||
        result.slug !== original.slug ||
        !result.workspaceId
      ) {
        throw new Error('e2ee_creation_receipt_mismatch');
      }
      if (input.runtime) {
        // A committed cloud workspace with an unbound local identity cannot open.
        // Keep the pending creation and surface the failure so the same request can
        // resume instead of clearing its only recovery material.
        await input.runtime.recordCreated({
          workspaceId: result.workspaceId,
          genesisHash: original.genesisHashHex,
          requestId: original.requestId,
        });
        assertAccount(owner);
      }
      // Listing is a projection: show the validated workspace now, refresh in the background.
      input.onWorkspaceCreated?.({
        id: result.workspaceId,
        name: result.name,
        slug: result.slug,
        contentMode: result.contentMode,
        contentModeVersion: result.contentModeVersion,
        cryptoOrgId: result.cryptoOrgId,
        genesisHash: result.genesisHash,
      });
      void Promise.resolve()
        .then(() => input.refreshWorkspaces())
        .catch(() => {
          console.warn('Encrypted workspace list refresh pending', {
            code: 'e2ee_listing_pending',
          });
        });
      assertAccount(owner);
      return result;
    },
    deleteWorkspace: async ({ workspaceId }) => {
      const owner = account();
      const receipt = await withActionTimeout(
        'deleteWorkspace',
        input.remote.deleteWorkspace({ workspaceId }),
        actionTimeoutMs
      );
      assertAccount(owner);
      if (receipt.workspaceId !== workspaceId || receipt.deleted !== true)
        throw new Error('e2ee_deletion_receipt_mismatch');
      return receipt;
    },
    describe: async (request) => {
      const owner = account();
      const workspaceId = request.workspaceId;
      const result = await input.remote.describe({ workspaceId });
      assertAccount(owner);
      if (result.workspaceId !== workspaceId) {
        throw new Error('e2ee_workspace_mode_unavailable');
      }
      if ('admission' in result) {
        if (
          result.admission !== 'legacy-unclassified' ||
          ['contentMode', 'contentModeVersion', 'genesisHash', 'cryptoOrgId'].some(
            (field) => field in result
          )
        ) {
          throw new Error('e2ee_workspace_mode_unavailable');
        }
        return { workspaceId, admission: 'legacy-unclassified' };
      }
      const reported = result as { contentModeVersion?: unknown; activation?: unknown };
      if (
        (typeof reported.contentModeVersion === 'number' && reported.contentModeVersion > 1) ||
        (result.contentMode === 'e2ee' &&
          result.contentModeVersion === 1 &&
          typeof reported.activation === 'string' &&
          reported.activation !== 'control-only')
      )
        throw new E2eeClientUpgradeRequiredError();
      if (
        result.contentModeVersion !== 1 ||
        (result.contentMode !== 'plaintext' && result.contentMode !== 'e2ee') ||
        (result.contentMode === 'e2ee' &&
          (result.activation !== 'control-only' ||
            !/^[0-9a-f]{64}$/.test(result.genesisHash) ||
            result.cryptoOrgId !== result.genesisHash)) ||
        (result.contentMode === 'plaintext' && ('genesisHash' in result || 'cryptoOrgId' in result))
      ) {
        throw new Error('e2ee_workspace_mode_unavailable');
      }
      return result;
    },
    history: async (request) => {
      const owner = account();
      const workspaceId = request.workspaceId;
      const result = await input.remote.history({
        ...request,
        ...(request.checkpoint ? { checkpoint: { ...request.checkpoint } } : {}),
      });
      assertAccount(owner);
      if (result.workspaceId !== workspaceId) throw new Error('e2ee_history_scope_mismatch');
      // Pass on exactly the cloud-api page. A hosted backend may add fields of its own
      // (such as storage capacity); hosts capture the page strictly and refuse unknown keys.
      return {
        workspaceId: result.workspaceId,
        genesisHash: result.genesisHash,
        checkpoint: { headHash: result.checkpoint.headHash, length: result.checkpoint.length },
        startIndex: result.startIndex,
        recordsHex: [...result.recordsHex],
        position: result.position,
        nextCursor: result.nextCursor,
      };
    },
  };
}
