import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'

// Default handlers run these types instead of displaying them: programs,
// installers, scripts that an OS or interpreter launcher executes on open,
// shortcuts and URL locators that open another target, and Linux launchers.
// Every other file opens like a double-click in the file manager.
const MAC_BUNDLE_SUFFIX = /\.(?:app|workflow|scptd|bundle|plugin|kext|osax|action|pkg|mpkg)$/iu
const RUNNABLE_SUFFIXES = new Set([
  // Shell scripts and terminal launchers.
  '.sh',
  '.bash',
  '.zsh',
  '.csh',
  '.tcsh',
  '.ksh',
  '.fish',
  '.command',
  '.tool',
  '.terminal',
  '.term',
  // Interpreter launchers (Python Launcher, py.exe, Perl, Ruby) and Java.
  '.py',
  '.pyw',
  '.pyz',
  '.pyzw',
  '.pl',
  '.rb',
  '.rbw',
  '.jar',
  // macOS installers, disk images, profiles, locators and settings panes.
  '.app',
  '.pkg',
  '.mpkg',
  '.dmg',
  '.mobileconfig',
  '.prefpane',
  '.saver',
  '.webloc',
  '.inetloc',
  '.fileloc',
  '.workflow',
  '.action',
  // Windows programs, installers, script hosts and shortcuts.
  '.exe',
  '.com',
  '.bat',
  '.cmd',
  '.scr',
  '.pif',
  '.cpl',
  '.msc',
  '.msi',
  '.msp',
  '.mst',
  '.ps1',
  '.psm1',
  '.vbs',
  '.vbe',
  '.jse',
  '.wsf',
  '.wsh',
  '.ws',
  '.wsc',
  '.sct',
  '.hta',
  '.lnk',
  '.url',
  '.scf',
  '.reg',
  '.inf',
  '.chm',
  '.gadget',
  '.diagcab',
  '.xll',
  '.application',
  '.appref-ms',
  '.xbap',
  '.appx',
  '.appxbundle',
  '.msix',
  '.msixbundle',
  '.library-ms',
  '.search-ms',
  '.searchconnector-ms',
  '.settingcontent-ms',
  // Linux launchers and packages.
  '.desktop',
  '.appimage',
  '.run',
  '.deb',
  '.rpm',
  '.snap',
  '.flatpak',
  '.flatpakref',
  '.flatpakrepo'
])
// Windows Script Host runs `.js`; elsewhere its default handler is an editor.
const WINDOWS_RUNNABLE_SUFFIXES = new Set(['.js'])
// An execute bit makes an untyped file a program (Finder runs it in Terminal).
// These types keep their document handler even on 0777 volumes or with Git's bit.
const DOCUMENT_SUFFIXES = new Set([
  '.txt',
  '.md',
  '.mdx',
  '.rst',
  '.log',
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.pdf',
  '.doc',
  '.docx',
  '.odt',
  '.rtf',
  '.xls',
  '.xlsx',
  '.ods',
  '.ppt',
  '.pptx',
  '.odp',
  '.pages',
  '.numbers',
  '.key',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.heic',
  '.bmp',
  '.tif',
  '.tiff',
  '.svg',
  '.mp3',
  '.mp4',
  '.m4a',
  '.m4v',
  '.wav',
  '.ogg',
  '.flac',
  '.webm',
  '.mov',
  '.avi'
])

function isRunnableFile(name: string, mode: number, platform: NodeJS.Platform): boolean {
  // NTFS alternate streams name another payload behind an innocent suffix.
  if (platform === 'win32' && name.includes(':')) return true
  const suffix = extname(name).toLowerCase()
  if (RUNNABLE_SUFFIXES.has(suffix)) return true
  if (platform === 'win32') return WINDOWS_RUNNABLE_SUFFIXES.has(suffix)
  return (mode & 0o111) !== 0 && !DOCUMENT_SUFFIXES.has(suffix)
}

async function isBundleDirectory(directory: string): Promise<boolean> {
  if (!MAC_BUNDLE_SUFFIX.test(basename(directory))) return false
  for (const marker of [join(directory, 'Contents', 'Info.plist'), join(directory, 'Info.plist')]) {
    try {
      if ((await stat(marker)).isFile()) return true
    } catch (error) {
      if (
        !(
          error &&
          typeof error === 'object' &&
          'code' in error &&
          (error.code === 'ENOENT' || error.code === 'ENOTDIR')
        )
      )
        throw error
    }
  }
  return false
}

/** Reject UNC network shares (`\\server\share`, `//server/share`) and Windows device namespaces before touching disk. */
export function isNetworkOrDevicePath(targetPath: string): boolean {
  const trimmed = targetPath.trim()
  return trimmed.length === 0 || /^(?:[\\/]){2}/u.test(trimmed)
}

/** Return the checked real path, so callers never reopen the original symlink. */
export async function resolveOpenableLocalPath(
  targetPath: string,
  platform: NodeJS.Platform = process.platform
): Promise<string | null> {
  if (isNetworkOrDevicePath(targetPath)) return null
  const resolved = await realpath(targetPath)
  if (isNetworkOrDevicePath(resolved)) return null
  const info = await stat(resolved)
  if (info.isDirectory()) {
    // Opening a directory asks the OS to handle that directory, not its ancestors.
    return platform === 'darwin' && MAC_BUNDLE_SUFFIX.test(basename(resolved)) ? null : resolved
  }
  if (!info.isFile() || isRunnableFile(basename(resolved), info.mode, platform)) return null
  if (platform === 'darwin') {
    for (let ancestor = dirname(resolved); ; ancestor = dirname(ancestor)) {
      if (await isBundleDirectory(ancestor)) return null
      if (dirname(ancestor) === ancestor) break
    }
  }
  return resolved
}
