import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Failure-only diagnostics for the intermittent "namespace file survives a wipe"
 * failure. Take the snapshot before the wipe, then assert
 * `expect(existsSync(file), report()).toBe(false)`: the report is empty while the
 * file is gone. A new birth time means something recreated the file; the old one
 * means it was never deleted. Everything is read synchronously, so it neither
 * waits nor gives the namespace time to change.
 */
export function snapshotNativeNamespace(dataDir: string, workspaceId: string) {
  const hex = Buffer.from(workspaceId).toString('hex');
  const file = join(dataDir, 'namespaces', `ns_${hex}.sqlite3`);
  const read = <T>(value: () => T) => {
    try {
      return value();
    } catch (error) {
      return String(error);
    }
  };
  const describe = () =>
    read(() => {
      const { ino, birthtimeMs, size } = statSync(file);
      return { ino, birthtimeMs, size };
    });
  const before = describe();
  const takenAt = new Date().toISOString();
  return () =>
    existsSync(file)
      ? JSON.stringify(
          {
            file,
            before,
            takenAt,
            now: describe(),
            failedAt: new Date().toISOString(),
            namespaces: read(() => readdirSync(join(dataDir, 'namespaces'))),
            pendingWipeMarker: existsSync(join(dataDir, 'pending-wipes', `${hex}.json`)),
            hostLog: read(() =>
              readFileSync(join(dataDir, 'host.log'), 'utf8').trimEnd().split('\n').slice(-20)
            ),
          },
          null,
          2
        )
      : '';
}
