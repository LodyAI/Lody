import { onIpcEvent, type IpcServices } from '@/lib/electron-ipc-client';
import type {
  RecoveryCancelled,
  RecoveryPasskeys,
  RecoveryPort,
  RecoveryReplacementResult,
} from './recovery-port';

const passkeys = (state: RecoveryPasskeys): RecoveryPasskeys => ({
  passkeys: state.passkeys,
  pending: state.pending,
});

const replacementOutcome = (
  result:
    | { readonly outcome: 'cancelled' }
    | {
        readonly outcome: string;
        readonly proven?: readonly string[];
        readonly workspace?: string;
        readonly step?: 'setup' | 'revoke';
      }
): RecoveryCancelled | RecoveryReplacementResult => {
  if (result.outcome === 'cancelled') return { outcome: 'cancelled' };
  if (result.outcome === 'Committed' && result.proven)
    return { outcome: result.outcome, proven: result.proven };
  return result.outcome === 'Pending'
    ? {
        outcome: result.outcome,
        ...(result.workspace ? { workspace: result.workspace } : {}),
        ...(result.step ? { step: result.step } : {}),
      }
    : { outcome: result.outcome };
};

/** The desktop recovery port: main owns the file dialogs, bytes, passkey ceremony
 * and Argon2id password derivation, and answers with outcomes or `e2ee_recovery_*`
 * codes. Only the fields the port names are passed on. */
export function desktopRecoveryPort(e2ee: IpcServices['e2ee']): RecoveryPort {
  return {
    plan: async () => {
      const plan = await e2ee.recoveryReplacementPlan();
      return {
        hasVault: plan.hasVault,
        replacing: plan.replacing,
        ...(plan.methods ? { methods: plan.methods } : {}),
        ...(plan.replacingMethods ? { replacingMethods: plan.replacingMethods } : {}),
        covered: plan.covered,
        uncovered: plan.uncovered,
      };
    },
    securityEvents: () => e2ee.recentAccountSecurityEvents(),
    passkeyAvailable: () => e2ee.recoveryPasskeyAvailable(),
    create: async () => {
      const created = await e2ee.createRecoveryVault();
      return created.outcome === 'created'
        ? { outcome: 'created', vaultId: created.vaultId }
        : { outcome: 'cancelled' };
    },
    createWithPasskey: async (label, backupWorkspaceId, options) => {
      const created = await e2ee.createRecoveryVault({
        method: 'passkey',
        ...(options?.allowOtherDevice ? { allowOtherDevice: true as const } : {}),
        ...(label ? { label } : {}),
        ...(backupWorkspaceId ? { backupWorkspaceId } : {}),
      });
      if (created.outcome !== 'created') return { outcome: 'cancelled' };
      // Main backed up This workspace with the vault it had just opened (two passkey
      // prompts, not three). A missing row means it could not, and the section offers it.
      const backup = 'backup' in created ? created.backup : undefined;
      const row = backup?.results.find((entry) => entry.workspaceId === backupWorkspaceId);
      return {
        outcome: 'created',
        vaultId: created.vaultId,
        ...(backupWorkspaceId && backup
          ? {
              backup: row
                ? { outcome: row.outcome, recoverable: row.recoverable }
                : { outcome: 'Failed', recoverable: false },
            }
          : {}),
      };
    },
    createWithPassword: async (password) => {
      const created = await e2ee.createRecoveryVault({ method: 'password', password });
      return created.outcome === 'created'
        ? { outcome: 'created', vaultId: created.vaultId }
        : { outcome: 'cancelled' };
    },
    saveFile: async (method, options) => {
      const saved = options
        ? await e2ee.saveRecoveryVaultFile(method, options)
        : await e2ee.saveRecoveryVaultFile(method);
      return saved.outcome === 'saved'
        ? { outcome: 'saved', vaultId: saved.vaultId }
        : { outcome: 'cancelled' };
    },
    setPassword: async (input) => {
      const updated = await e2ee.setRecoveryPassword(input);
      return updated.outcome === 'updated' ? { outcome: 'updated' } : { outcome: 'cancelled' };
    },
    removePassword: async (method, options) => {
      const removed = options
        ? await e2ee.removeRecoveryPassword(method, options)
        : await e2ee.removeRecoveryPassword(method);
      return removed.outcome === 'cancelled'
        ? { outcome: 'cancelled' }
        : { outcome: removed.outcome, pending: removed.pending };
    },
    restore: async (method, options, onResult, observationSignal) => {
      const operationId = crypto.randomUUID();
      const stop = observationSignal?.aborted
        ? () => {}
        : onIpcEvent('e2ee.recoveryProgress', (event) => {
            if (!observationSignal?.aborted && event.operationId === operationId)
              onResult?.(event.result);
          });
      observationSignal?.addEventListener('abort', stop, { once: true });
      try {
        const restored = await e2ee.restoreFromRecoveryFile(method, options, operationId);
        return restored.outcome === 'restored'
          ? {
              outcome: 'restored',
              results: restored.results.map((row) => ({
                ...(row.workspaceId === undefined ? {} : { workspaceId: row.workspaceId }),
                name: row.name,
                outcome: row.outcome,
                ...(row.partialEpochKey === undefined
                  ? {}
                  : { partialEpochKey: row.partialEpochKey }),
              })),
            }
          : { outcome: 'cancelled' };
      } finally {
        observationSignal?.removeEventListener('abort', stop);
        stop();
      }
    },
    setupWorkspace: async (workspaceId, method, options) => {
      const done =
        method === undefined && options === undefined
          ? await e2ee.setupWorkspaceRecovery(workspaceId)
          : options === undefined
            ? await e2ee.setupWorkspaceRecovery(workspaceId, method)
            : await e2ee.setupWorkspaceRecovery(workspaceId, method ?? 'file', options);
      return 'recoverable' in done
        ? { outcome: done.outcome, recoverable: done.recoverable }
        : { outcome: 'cancelled' };
    },
    setupWorkspaces: async (workspaceIds, method, options) => {
      const settled = options
        ? await e2ee.setupRecoveryForWorkspaces(workspaceIds, method, options)
        : await e2ee.setupRecoveryForWorkspaces(workspaceIds, method);
      return settled.outcome === 'settled'
        ? {
            outcome: 'settled',
            results: settled.results.map((row) => ({
              workspaceId: row.workspaceId,
              outcome: row.outcome,
              recoverable: row.recoverable,
            })),
          }
        : { outcome: 'cancelled' };
    },
    passkeyDefaultLabel: () => e2ee.recoveryPasskeyDefaultLabel(),
    addPasskey: async (label, method, options) => {
      const added =
        method === undefined && options === undefined
          ? await e2ee.addRecoveryPasskey(label)
          : options === undefined
            ? await e2ee.addRecoveryPasskey(label, method)
            : await e2ee.addRecoveryPasskey(label, method ?? 'file', options);
      return added.outcome === 'added' ? { outcome: 'added' } : { outcome: 'cancelled' };
    },
    listPasskeys: async (method, options) => {
      const listed =
        method === undefined && options === undefined
          ? await e2ee.listRecoveryPasskeys()
          : options === undefined
            ? await e2ee.listRecoveryPasskeys(method)
            : await e2ee.listRecoveryPasskeys(method ?? 'file', options);
      return listed.outcome === 'listed'
        ? { outcome: 'listed', ...passkeys(listed) }
        : { outcome: 'cancelled' };
    },
    removePasskey: async (entryId, method, options) => {
      const removed =
        method === undefined && options === undefined
          ? await e2ee.removeRecoveryPasskey(entryId)
          : options === undefined
            ? await e2ee.removeRecoveryPasskey(entryId, method)
            : await e2ee.removeRecoveryPasskey(entryId, method ?? 'file', options);
      return removed.outcome === 'cancelled'
        ? { outcome: 'cancelled' }
        : { outcome: removed.outcome, ...passkeys(removed) };
    },
    checkFile: async () => {
      const opened = await e2ee.inspectRecoveryFile();
      return opened.outcome === 'opened'
        ? { outcome: 'opened', vaultId: opened.vaultId, workspaces: opened.workspaces }
        : { outcome: 'cancelled' };
    },
    replacement: {
      begin: async () => {
        const begun = await e2ee.beginRecoveryReplacement();
        return begun.outcome === 'begun' ? { outcome: 'begun' } : { outcome: 'cancelled' };
      },
      finish: async ({ compromised }) =>
        replacementOutcome(await e2ee.continueRecoveryReplacement({ compromised })),
      replace: async (input) => replacementOutcome(await e2ee.replaceRecoveryVault(input)),
      continue: async ({ compromised, method, options }) =>
        replacementOutcome(
          await e2ee.continueRecoveryReplacement({
            compromised,
            ...(method ? { method } : {}),
            ...(options ? { options } : {}),
          })
        ),
      abandon: async () => {
        const abandoned = await e2ee.abandonRecoveryReplacement();
        return abandoned.outcome === 'Pending'
          ? {
              outcome: abandoned.outcome,
              ...('workspace' in abandoned && abandoned.workspace
                ? { workspace: abandoned.workspace }
                : {}),
              ...('step' in abandoned && abandoned.step ? { step: abandoned.step } : {}),
            }
          : {
              outcome: abandoned.outcome,
              ...('unconfirmed' in abandoned && abandoned.unconfirmed ? { unconfirmed: true } : {}),
            };
      },
    },
  };
}
