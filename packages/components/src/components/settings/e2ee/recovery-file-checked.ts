/** When the account's recovery file last opened on this device. Every host opens a new file
 * again right after writing it, which counts for a file saved later or put in the place of
 * an old one. The file that created the vault waits for the test the person is asked for
 * next. Display only: it proves nothing about other devices. */
const checkedKey = (accountId: string) => `lody:e2ee:recovery-checked:${accountId}`;

export function readRecoveryFileChecked(accountId: string | null | undefined): number | null {
  if (!accountId) return null;
  try {
    const value = Number(localStorage.getItem(checkedKey(accountId)));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

export function writeRecoveryFileChecked(accountId: string | null | undefined, at: number | null) {
  if (!accountId) return;
  try {
    if (at === null) localStorage.removeItem(checkedKey(accountId));
    else localStorage.setItem(checkedKey(accountId), String(at));
  } catch {
    // Storage can be unavailable; the date is only a convenience.
  }
}
