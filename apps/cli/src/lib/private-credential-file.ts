import fs from 'node:fs';
import { randomBytes } from 'node:crypto';

/** Atomically replace a file with explicit POSIX permissions (no symlink following). */
export function writeFileAtomicSync(file: string, contents: string, mode = 0o600): void {
  if (process.platform === 'win32') {
    fs.writeFileSync(file, contents, 'utf8');
    return;
  }
  const temporary = `${file}.${randomBytes(16).toString('hex')}.tmp`;
  // Exclusive creation avoids following an existing symlink or reusing its permissions.
  const descriptor = fs.openSync(temporary, 'wx', mode);
  try {
    try {
      fs.writeFileSync(descriptor, contents, 'utf8');
    } finally {
      fs.closeSync(descriptor);
    }
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** Publish a complete owner-only credential file, including when replacing legacy permissions. */
export function writePrivateCredentialFile(file: string, contents: string): void {
  writeFileAtomicSync(file, contents, 0o600);
}
