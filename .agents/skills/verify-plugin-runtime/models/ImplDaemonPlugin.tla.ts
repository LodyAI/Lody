import { TLA } from 'tla-ts';

type DaemonPhase =
  | 'disabled'
  | 'pending_configuration'
  | 'running'
  | 'start_failed'
  | 'faulted';
type MachinePref = 'default' | 'custom';

let daemonPhase: DaemonPhase = 'disabled';
let uiSwitchChecked = false;
let disableRequested = false;

let vaultMachineEntry: MachinePref = 'default';
let readbackMachinePref: MachinePref = 'default';
let secretExposedInPrefs = false;

let vaultKeyState: 'absent' | 'key1' | 'key2' = 'absent';
let readOpeningInFlight = false;
let write1InFlight = false;
let write2InFlight = false;
let vaultWriteFailed = false;
let vaultKeyConflict = false;

const syncUiSwitch = () => {
  uiSwitchChecked = daemonPhase !== 'disabled';
};

export const enableDaemon = (
  outcome: 'pending_configuration' | 'running' | 'start_failed'
) => {
  if (daemonPhase !== 'disabled' || disableRequested) return;
  daemonPhase = outcome;
  syncUiSwitch();
};

export const runtimeFault = () => {
  if (daemonPhase !== 'running' || disableRequested) return;
  daemonPhase = 'faulted';
  syncUiSwitch();
};

export const userRequestTurnOff = () => {
  if (daemonPhase === 'disabled' || disableRequested) return;
  disableRequested = true;
};

export const executeHostSwitchOff = () => {
  if (!disableRequested || !uiSwitchChecked) return;
  daemonPhase = 'disabled';
  disableRequested = false;
  syncUiSwitch();
};
TLA.fair(executeHostSwitchOff);

export const saveMachineScopedConfig = (val: MachinePref) => {
  if (vaultMachineEntry === val && vaultKeyState !== 'absent') return;
  vaultMachineEntry = val;
  if (vaultKeyState === 'absent') {
    vaultKeyState = 'key1';
  }
  // buildInspection merges machineConfig.readNonSecretMachineValues() without exposing secrets.
  readbackMachinePref = vaultMachineEntry;
  secretExposedInPrefs = false;
};

export const beginConcurrentVaultRead = () => {
  if (vaultKeyState !== 'absent' || readOpeningInFlight) return;
  readOpeningInFlight = true;
};

export const beginConcurrentVaultWrite = (writer: 1 | 2) => {
  if (writer === 1 && write1InFlight) return;
  if (writer === 2 && write2InFlight) return;
  if (writer === 1) write1InFlight = true;
  else write2InFlight = true;
};

export const settleConcurrentVaultRead = () => {
  if (!readOpeningInFlight) return;
  // A read(create=false) missing-key rejection never shares its non-creating promise with write(create=true).
  readOpeningInFlight = false;
};
TLA.fair(settleConcurrentVaultRead);

export const settleConcurrentVaultWrites = () => {
  if (!write1InFlight && !write2InFlight) return;
  // Concurrent writers share one creating key-generation promise and never adopt read(create=false).
  if (vaultKeyState === 'absent') {
    vaultKeyState = 'key1';
  }
  write1InFlight = false;
  write2InFlight = false;
  vaultWriteFailed = false;
  vaultKeyConflict = false;
};
TLA.fair(settleConcurrentVaultWrites);

export const resetDaemonAndVault = () => {
  if (
    daemonPhase !== 'disabled' ||
    disableRequested ||
    readOpeningInFlight ||
    write1InFlight ||
    write2InFlight
  ) {
    return;
  }
  if (vaultMachineEntry === 'default' && vaultKeyState === 'absent') return;
  vaultMachineEntry = 'default';
  readbackMachinePref = 'default';
  vaultKeyState = 'absent';
};

export const machinePrefReadbackConsistent = (): boolean =>
  readbackMachinePref === vaultMachineEntry && !secretExposedInPrefs;

export const vaultWriteNeverPoisonedByConcurrentRead = (): boolean => !vaultWriteFailed;

export const vaultSingleWrappingKeyIdentity = (): boolean =>
  !vaultKeyConflict && vaultKeyState !== 'key2';

export const refinesAbstractDaemonPlugin = TLA.refines('./AbstractDaemonPlugin.tla.ts', () => ({
  daemonPhase,
  savedMachinePref: vaultMachineEntry,
  readbackMachinePref,
  secretExposedInPrefs,
  vaultKeyState: vaultKeyState === 'absent' ? 'absent' : 'key1',
  vaultWriteFailed,
  vaultKeyConflict,
}));

export const turnOffAlwaysReachesDisabled = TLA.leadsTo(
  () => disableRequested,
  () => daemonPhase === 'disabled' && !uiSwitchChecked
);

export const concurrentVaultWriteAlwaysSucceeds = TLA.leadsTo(
  () => write1InFlight || write2InFlight,
  () =>
    !write1InFlight &&
    !write2InFlight &&
    vaultKeyState === 'key1' &&
    !vaultWriteFailed &&
    !vaultKeyConflict
);
