/**
 * What a surface may offer to do with a session file OUTSIDE the in-app viewer
 * — the file tree's context menu, the side panel's ⋯ menu, and the error card
 * all read this one model.
 *
 * The split it encodes is the whole point: reaching the machine's shell (open
 * with the OS, reveal in the file manager, hand to the configured editor) needs
 * the desktop bridge AND the file's machine to be this machine, while copying
 * the path works anywhere and downloading is what stands in for all of it when
 * the file lives somewhere this client cannot touch. A surface must never
 * present an action from the other side of that line.
 */

export type SessionFileActionPlatform = 'darwin' | 'win32' | 'linux' | 'unknown';

type Translation = (key: string, defaultValue: string, options?: Record<string, unknown>) => string;

export function normalizeSessionFileActionPlatform(
  platform: string | null | undefined
): SessionFileActionPlatform {
  if (platform === 'darwin' || platform === 'win32' || platform === 'linux') return platform;
  return 'unknown';
}

export type LocalFileLinkModifierClickEvent = {
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly button: number;
};

/**
 * Primary modifier-click for local file links in Electron:
 * Cmd+Click on macOS, Ctrl+Click on Windows and Linux. Extra modifiers
 * (Shift/Alt or the other platform modifier) and non-Electron surfaces stay
 * out of this path.
 */
export function isLocalFileLinkModifierClick(
  event: LocalFileLinkModifierClickEvent,
  options: {
    readonly isElectron: boolean;
    readonly platform: SessionFileActionPlatform;
  }
): boolean {
  if (!options.isElectron) return false;
  if (event.button !== 0 || event.shiftKey || event.altKey) return false;
  if (options.platform === 'darwin') return event.metaKey && !event.ctrlKey;
  if (options.platform === 'win32' || options.platform === 'linux') {
    return event.ctrlKey && !event.metaKey;
  }
  return false;
}

/** The file manager has a name on macOS and Windows; elsewhere it does not. */
export function resolveRevealFileLabel(
  platform: SessionFileActionPlatform,
  t: Translation
): string {
  if (platform === 'darwin') return t('sessions.fileActions.revealInFinder', 'Show in Finder');
  if (platform === 'win32')
    return t('sessions.fileActions.revealInExplorer', 'Show in File Explorer');
  return t('sessions.fileActions.revealInFileManager', 'Reveal in file manager');
}

/**
 * Open the session directory in the OS file manager (`shell.openPath`), so the
 * window shows that folder's contents. Distinct from reveal, which selects the
 * path in its parent.
 */
export function resolveOpenFolderInFileManagerLabel(
  platform: SessionFileActionPlatform,
  t: Translation
): string {
  if (platform === 'darwin') return t('sessions.openFolder.finder', 'Open in Finder');
  if (platform === 'win32') return t('sessions.openFolder.explorer', 'Open in File Explorer');
  return t('sessions.openFolder.fileManager', 'Open in file manager');
}

const HTML_PATH = /\.(?:html|htm)$/iu;

/**
 * `shell.openPath` always means "the OS default handler". For HTML that really
 * is a browser, and naming it beats a generic label; for anything else the
 * handler is unknown here, so the label stays generic.
 */
export function resolveOpenFileTarget(filePath: string): 'browser' | 'default-app' {
  return HTML_PATH.test(filePath.trim()) ? 'browser' : 'default-app';
}

export function resolveOpenFileLabel(filePath: string, t: Translation): string {
  return resolveOpenFileTarget(filePath) === 'browser'
    ? t('sessions.fileActions.openInBrowser', 'Open in browser')
    : t('sessions.fileActions.openInDefaultApp', 'Open in default app');
}

export type SessionFileActionAvailability = {
  /** Open with the OS, reveal in the file manager, open in the chosen editor. */
  readonly localHost: boolean;
  /** The remote stand-in for all of the above. */
  readonly download: boolean;
};

export function resolveSessionFileActionAvailability({
  isElectronRenderer,
  isLocalMachine,
  hasHostPath,
  hasFileProvider,
}: {
  readonly isElectronRenderer: boolean;
  readonly isLocalMachine: boolean;
  readonly hasHostPath: boolean;
  readonly hasFileProvider: boolean;
}): SessionFileActionAvailability {
  const localHost = isElectronRenderer && isLocalMachine && hasHostPath;
  // Download is deliberately the complement, not an everywhere action: with the
  // real file one keystroke away, a copy in ~/Downloads is a decoy.
  return { localHost, download: !localHost && hasFileProvider };
}

/**
 * Handing the file to the OS. Optional even when the error card has actions —
 * remote host paths must never be handed to the viewer's shell. Native mobile
 * shares downloaded bytes through the separate onShare action instead.
 */
export type SessionFileLocalHostActions = {
  readonly openTarget: 'browser' | 'default-app';
  /** "Show in Finder" / "Show in File Explorer" — resolved per host OS. */
  readonly revealLabel: string;
  readonly onOpen: () => void;
  readonly onReveal: () => void;
};

/**
 * Ways out of a file Lody itself will not render. Copying the path is always
 * possible — every platform can put text on the clipboard. Native mobile may
 * additionally export complete bytes through the system share sheet.
 */
export type SessionFileErrorActions = {
  readonly onCopyPath: () => void;
  readonly onShare?: () => void;
  readonly sharing?: boolean;
  readonly localHost?: SessionFileLocalHostActions;
};
