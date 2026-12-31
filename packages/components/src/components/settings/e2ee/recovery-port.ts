import { useAtomValue } from 'jotai';
import { createContext, useContext, useState, type ComponentType } from 'react';
import { e2eeRecoveryVaultFeatureEnabledAtom } from '@/atoms/settings';
import { getIpcServices } from '@/lib/electron-ipc-client';
import type { LedgerDevices } from './backed-up-elsewhere';
import { desktopRecoveryPort } from './recovery-desktop-port';

/**
 * The account recovery operations the encryption settings' recovery section needs.
 * Every host (desktop main process, Web, the mobile webview) implements the same
 * closed set. The host owns the unlock: it asks for the recovery file, runs the
 * passkey ceremony or derives the Argon2id password wrap itself, and returns
 * outcomes only. No file bytes, vault handles or raw keys ever reach the renderer.
 *
 * Operations act on the host's current account. A rejected promise carries an
 * `e2ee_recovery_<code>` code in its message (`cancelled` when the user dismissed a
 * system prompt, which the section does not report as a failure). Keep the port's
 * identity stable: the section reloads whenever the port object changes.
 */
export type RecoveryPort = {
  /** What this account's recovery covers from this host. */
  readonly plan: () => Promise<RecoveryPlan>;
  readonly securityEvents: () => Promise<readonly RecoverySecurityEvent[]>;
  /** Whether this host can attempt a passkey ceremony right now. */
  readonly passkeyAvailable: () => Promise<boolean>;
  /** Create the account's vault and save its recovery file; refused when one exists.
   * Null when this host cannot save a file: the section then says where to create one. */
  readonly create:
    | (() => Promise<RecoveryCancelled | { readonly outcome: 'created'; readonly vaultId: string }>)
    | null;
  /** Create the account's vault directly with a passkey ceremony when supported. A host
   * that can also back up `backupWorkspaceId` from the vault it just opened reports that
   * setup as `backup`, which saves the person a third passkey prompt; a host that cannot
   * omits `backup`, and the section sets the workspace up afterwards. Only a person
   * choosing a nearby device after local creation was unavailable opts into its picker. */
  readonly createWithPasskey?:
    | ((
        label?: string,
        backupWorkspaceId?: string,
        options?: { readonly allowOtherDevice: true }
      ) => Promise<
        | RecoveryCancelled
        | {
            readonly outcome: 'created';
            readonly vaultId: string;
            readonly backup?: RecoverySetupResult;
          }
      >)
    | null;
  /** Create the account's vault directly with an Argon2id password wrap when supported. */
  readonly createWithPassword?:
    | ((
        password: string
      ) => Promise<RecoveryCancelled | { readonly outcome: 'created'; readonly vaultId: string }>)
    | null;
  /** Save and upload an offline recovery file for a vault created with a passkey or password. */
  readonly saveFile?:
    | ((
        method: RecoveryUnlockMethod,
        options?: RecoveryUnlockOptions
      ) => Promise<RecoveryCancelled | { readonly outcome: 'saved'; readonly vaultId: string }>)
    | null;
  /** Set or rotate the account vault's Argon2id password wrap. */
  readonly setPassword?:
    | ((input: {
        readonly password: string;
        readonly method: RecoveryUnlockMethod;
        readonly currentPassword?: string;
      }) => Promise<RecoveryCancelled | { readonly outcome: 'updated' }>)
    | null;
  /** Remove the account vault's password wrap once another unlock method exists. */
  readonly removePassword?:
    | ((
        method: RecoveryUnlockMethod,
        options?: RecoveryUnlockOptions
      ) => Promise<
        | RecoveryCancelled
        | { readonly outcome: 'removed' | 'incomplete'; readonly pending?: boolean }
      >)
    | null;
  /** Restore every workspace the unlock covers onto this host, each reported separately. */
  readonly restore: (
    method: RecoveryUnlockMethod,
    options?: RecoveryUnlockOptions,
    onResult?: (result: RecoveryRestoreResult) => void,
    /** Detaches observation only; never cancels the main-owned recovery. */
    observationSignal?: AbortSignal
  ) => Promise<
    | RecoveryCancelled
    | { readonly outcome: 'restored'; readonly results: readonly RecoveryRestoreResult[] }
  >;
  /** Set up or continue one workspace's recovery from the account's vault. */
  readonly setupWorkspace: (
    workspaceId: string,
    method?: RecoveryUnlockMethod,
    options?: RecoveryUnlockOptions
  ) => Promise<RecoveryCancelled | RecoverySetupResult>;
  /** Set up several workspaces after one unlock. One failure never stops the others. */
  readonly setupWorkspaces: (
    workspaceIds: readonly string[],
    method: RecoveryUnlockMethod,
    options?: RecoveryUnlockOptions
  ) => Promise<
    | RecoveryCancelled
    | {
        readonly outcome: 'settled';
        readonly results: readonly (RecoverySetupResult & { readonly workspaceId: string })[];
      }
  >;
  /** A readable default name for a passkey added on this host. */
  readonly passkeyDefaultLabel: () => Promise<string>;
  /** Add a passkey, unlocking the vault with an active unlock method first. */
  readonly addPasskey: (
    label: string,
    method?: RecoveryUnlockMethod,
    options?: RecoveryUnlockOptions
  ) => Promise<RecoveryCancelled | { readonly outcome: 'added' }>;
  /** List the vault's passkeys, unlocking the vault first. */
  readonly listPasskeys: (
    method?: RecoveryUnlockMethod,
    options?: RecoveryUnlockOptions
  ) => Promise<RecoveryCancelled | ({ readonly outcome: 'listed' } & RecoveryPasskeys)>;
  readonly removePasskey: (
    entryId: string,
    method?: RecoveryUnlockMethod,
    options?: RecoveryUnlockOptions
  ) => Promise<RecoveryCancelled | RecoveryPasskeyRemoval>;
  /** Open a chosen recovery file and authenticate it, without restoring anything.
   * Null when this host cannot check a file: the section then offers no check. */
  readonly checkFile:
    | (() => Promise<
        | RecoveryCancelled
        | { readonly outcome: 'opened'; readonly vaultId: string; readonly workspaces: number }
      >)
    | null;
  /** Replacing the recovery file. Null when this host cannot replace it: the section
   * then offers no replace action, and a replacement in progress is shown as one to
   * finish on the device that started it. */
  readonly replacement: RecoveryReplacementPort | null;
};

export type RecoveryReplacementStep = 'setup' | 'revoke';
export type RecoveryReplacementResult = {
  readonly outcome: RecoveryCommitOutcome;
  /** With `Committed`: the ids of the workspaces that the new vault was proved to open.
   * The service lists the workspaces, so one it left out is only missing here. */
  readonly proven?: readonly string[];
  /** Workspace that stopped the replacement when `outcome === 'Pending'`. */
  readonly workspace?: string;
  readonly step?: RecoveryReplacementStep;
};

export type RecoveryReplacementPort = {
  /** Save a new file and reserve its vault; the current one keeps working. */
  readonly begin: () => Promise<RecoveryCancelled | { readonly outcome: 'begun' }>;
  /** From the new file, prove every workspace and retire the old vault. A suspected
   * leak (`compromised`) revokes the old file first. */
  readonly finish: (input: {
    readonly compromised: boolean;
  }) => Promise<RecoveryCancelled | RecoveryReplacementResult>;
  /** One-step whole-vault replacement with a new file, passkey, or password. */
  readonly replace: (input: {
    readonly method: RecoveryUnlockMethod;
    readonly compromised: boolean;
    readonly password?: string;
    readonly label?: string;
  }) => Promise<RecoveryCancelled | RecoveryReplacementResult>;
  /** Continue an unfinished replacement by unlocking the replacing vault. */
  readonly continue: (input: {
    readonly method?: RecoveryUnlockMethod;
    readonly compromised: boolean;
    readonly options?: RecoveryUnlockOptions;
  }) => Promise<RecoveryCancelled | RecoveryReplacementResult>;
  /** Give up an unfinished replacement. `unconfirmed`: this device could not tell whether
   * the new vault's recovery access was cut off, as when another device started it. */
  readonly abandon: () => Promise<RecoveryReplacementResult & { readonly unconfirmed?: true }>;
};

export type RecoveryUnlockMethod = 'file' | 'passkey' | 'password';
export type RecoveryUnlockOptions = { readonly password?: string };
export type RecoveryMethodsSummary = {
  readonly hasFile: boolean;
  readonly hasPassword: boolean;
  readonly hasPasskey: boolean | null;
};
export type RecoveryCancelled = { readonly outcome: 'cancelled' };
/** `Committed` is the only finished outcome. `Pending` (and, for a restore,
 * `Unconfirmed`) is shown as still waiting; a restore's `not-backed-up` says the file
 * does not cover that workspace yet; any other value (conflict, failure) is a failure. */
export type RecoveryCommitOutcome = string;
/** Only `Committed` with `recoverable` counts as a finished, verified setup. */
export type RecoverySetupResult = {
  readonly outcome: RecoveryCommitOutcome;
  readonly recoverable: boolean;
};
export type RecoveryRestoreResult = {
  /** Admission succeeded with newer epoch keys still awaiting repair. */
  readonly partialEpochKey?: boolean;
  /** Present when the host knows which workspace the row is; names may repeat. */
  readonly workspaceId?: string;
  readonly name: string;
  readonly outcome: RecoveryCommitOutcome;
};
/** A settled passkey removal. When the removal settled but the list could not be read
 * again, return the outcome without lists: the section keeps the outcome instead of
 * reporting a failure, and the user opens the list again to see it. */
export type RecoveryPasskeyRemoval =
  | ({ readonly outcome: 'removed' | 'incomplete' } & RecoveryPasskeys)
  | {
      readonly outcome: 'removed' | 'incomplete';
      readonly passkeys?: undefined;
      readonly pending?: undefined;
    };
export type RecoveryPasskey = { readonly entryId: string; readonly label: string };
export type RecoveryPasskeys = {
  readonly passkeys: readonly RecoveryPasskey[];
  /** Removals that started but did not finish; each can be retried. */
  readonly pending: readonly RecoveryPasskey[];
};
export type RecoverySecurityEvent = {
  /** A key unique within the returned list; it need not be a server id. */
  readonly id: string;
  /** `personal_device_recovered`, `vault_replacement_finished`, or a replacement start. */
  readonly kind: string;
  readonly occurredAt: number;
};
export type RecoveryWorkspaceStatus =
  | { readonly kind: 'notSet' }
  | { readonly kind: 'saved' }
  | { readonly kind: 'verified'; readonly update: number }
  /** Its recovery device was revoked, so only replacing the whole backup covers it again. */
  | { readonly kind: 'revoked' }
  | { readonly kind: 'unknown' };
export type RecoveryPlan = {
  readonly hasVault: boolean;
  /** A replacement of this account's recovery file is unfinished. */
  readonly replacing: boolean;
  /** Known active unlock methods on the current account vault, when available. */
  readonly methods?: RecoveryMethodsSummary;
  /** Known unlock methods on the in-progress replacement vault, when replacing. */
  readonly replacingMethods?: RecoveryMethodsSummary;
  /** Workspaces this host can set up or holds recovery for, with their status. */
  readonly covered: readonly {
    readonly id: string;
    readonly name: string;
    readonly status: RecoveryWorkspaceStatus;
  }[];
  /** Workspaces this host cannot cover yet; a restore can bring them back. */
  readonly uncovered: readonly { readonly id: string; readonly name: string }[];
};

/** What a host composes into the encryption settings' recovery section. A host that
 * implements `port` gets the shared section; `Section` is a host-owned section kept
 * while hosts move to the port. The section owns its account scope. */
export type E2eeRecoveryHost =
  | { readonly port: RecoveryPort }
  | { readonly Section: ComponentType<{ accountId?: string | null }> };

export const E2eeRecoveryHostContext = createContext<E2eeRecoveryHost | null>(null);

/** Where the recovery section is shown. A context, so it also reaches the shared section
 * inside a host-owned one, which receives only the account. */
export type RecoverySectionPlacement = {
  /** The open workspace, which then leads the section with its own status and action. */
  workspaceId?: string;
  /** Of the open workspace. */
  ledgerDevices?: LedgerDevices;
  /** Opens another workspace that this device cannot back up from here. */
  onOpenOtherWorkspace?: (workspaceId: string) => void;
  /** For someone who cannot open a workspace: no backup lists or setup. */
  restoreOnly?: boolean;
  onRestored?: () => void;
  onOpenWorkspace?: () => void;
  onBackToWorkspaces?: () => void;
};
export const RecoverySectionPlacementContext = createContext<RecoverySectionPlacement>({});

/** This host's recovery port: the composed host's, else the desktop main-process
 * vault, else undefined. Enabled by default; desktop main independently honors
 * `LODY_E2EE_RECOVERY_VAULT=off` as an emergency kill switch. */
export function useRecoveryPort(): RecoveryPort | undefined {
  const host = useContext(E2eeRecoveryHostContext);
  const enabled = useAtomValue(e2eeRecoveryVaultFeatureEnabledAtom);
  // The IPC proxy is new on every call; build the desktop port once.
  const [desktop] = useState(() => {
    const e2ee = getIpcServices()?.e2ee;
    return e2ee ? desktopRecoveryPort(e2ee) : undefined;
  });
  if (!enabled) return undefined;
  if (host) return 'port' in host ? host.port : undefined;
  return desktop;
}
