/** Folders that common sync clients manage. iCloud's Desktop and Documents look ordinary. */
const SYNCED =
  /(^|[\\/])(Library[\\/](Mobile Documents|CloudStorage)|iCloud ?Drive|Dropbox|OneDrive|Google ?Drive|Nutstore Files)(?=$|[\\/ (])/i;

/** Whether a sync client probably copies this folder, which can damage an open database. */
export function isSyncedFolder(path: string): boolean {
  return SYNCED.test(path);
}
