type DaemonPhase =
  | 'disabled'
  | 'pending_configuration'
  | 'running'
  | 'start_failed'
  | 'faulted';
type MachinePref = 'default' | 'custom';

let daemonPhase: DaemonPhase = 'disabled';
let savedMachinePref: MachinePref = 'default';
let readbackMachinePref: MachinePref = 'default';
let secretExposedInPrefs = false;
let vaultKeyState: 'absent' | 'key1' = 'absent';
let vaultWriteFailed = false;
let vaultKeyConflict = false;

export const enableDaemon = (
  outcome: 'pending_configuration' | 'running' | 'start_failed'
) => {
  if (daemonPhase !== 'disabled') return;
  daemonPhase = outcome;
};

export const faultRunningDaemon = () => {
  if (daemonPhase !== 'running') return;
  daemonPhase = 'faulted';
};

export const disableDaemon = () => {
  if (daemonPhase === 'disabled') return;
  daemonPhase = 'disabled';
};

export const saveMachinePreference = (nextPref: MachinePref) => {
  if (savedMachinePref === nextPref && vaultKeyState === 'key1') return;
  savedMachinePref = nextPref;
  readbackMachinePref = nextPref;
  vaultKeyState = 'key1';
};

export const writeVaultSecret = () => {
  if (vaultKeyState === 'key1') return;
  vaultKeyState = 'key1';
};

export const resetDaemonAndVault = () => {
  if (daemonPhase !== 'disabled') return;
  if (savedMachinePref === 'default' && vaultKeyState === 'absent') return;
  savedMachinePref = 'default';
  readbackMachinePref = 'default';
  vaultKeyState = 'absent';
};

export const machinePrefReadbackConsistent = (): boolean =>
  readbackMachinePref === savedMachinePref && !secretExposedInPrefs;

export const vaultWriteNeverPoisonedByRead = (): boolean => !vaultWriteFailed;

export const vaultSingleKeyIdentity = (): boolean => !vaultKeyConflict;
