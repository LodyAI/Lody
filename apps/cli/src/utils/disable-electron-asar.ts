type ElectronProcess = {
  readonly versions: Readonly<Record<string, string | undefined>>;
  noAsar?: boolean;
};

/**
 * The embedded CLI runs unpacked under Electron (`ELECTRON_RUN_AS_NODE=1`), never
 * from inside an `.asar` archive. Disable Electron's `fs` ASAR wrapper so user
 * workspaces containing `.asar` files (such as `node_modules/electron/.../default_app.asar`)
 * are treated as ordinary files instead of read-only virtual directories that leak FDs
 * and fail recursive removal with `ENOTEMPTY`.
 */
export function disableElectronAsar(proc: ElectronProcess = process): boolean {
  if (!proc.versions.electron) {
    return false;
  }
  proc.noAsar = true;
  return true;
}

disableElectronAsar();
