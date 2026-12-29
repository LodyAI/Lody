import fs from 'node:fs';
import { randomBytes } from 'node:crypto';

const WINDOWS_RENAME_ATTEMPTS = 10;
const WINDOWS_RENAME_WAIT_MS = 20;

/** Windows refuses the rename while another process, such as a virus scanner, has the file open. */
function replaceFileSync(temporary: string, file: string): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(temporary, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (
        process.platform !== 'win32' ||
        attempt === WINDOWS_RENAME_ATTEMPTS ||
        !['EPERM', 'EACCES', 'EBUSY'].includes(code)
      )
        throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WINDOWS_RENAME_WAIT_MS);
    }
  }
}

/**
 * Atomically replace a file with explicit POSIX permissions (no symlink following). An
 * interrupted write leaves the earlier file complete. Windows has no mode bits: the file
 * takes the protection of its directory.
 */
export function writeFileAtomicSync(file: string, contents: string, mode = 0o600): void {
  const temporary = `${file}.${randomBytes(16).toString('hex')}.tmp`;
  // Exclusive creation avoids following an existing symlink or reusing its permissions.
  const descriptor = fs.openSync(temporary, 'wx', mode);
  try {
    try {
      fs.writeFileSync(descriptor, contents, 'utf8');
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    replaceFileSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** Publish a complete owner-only credential file, including when replacing legacy permissions. */
export function writePrivateCredentialFile(file: string, contents: string): void {
  writeFileAtomicSync(file, contents, 0o600);
}
