import { z } from 'zod';

const PREFIX = 'lody.e2ee.addPhonePrompt.v1:';
/** Where the recovery reminder before the setup card kept that it was closed for good. */
const OLD_REMINDER_PREFIX = 'lody.e2ee.recoveryNoticeDismissed.v1:';
const DAY_MS = 24 * 60 * 60 * 1000;

const Setup = z.object({
  /** How this device came into the workspace; absent when nobody recorded it. */
  arrival: z.enum(['created', 'joined', 'linked', 'unknown']).optional(),
  hiddenAt: z.number().optional(),
  hides: z.number().optional(),
  /** The card was on screen here before. */
  seen: z.boolean().optional(),
});
/** `linked`: another device of the same person let this one in. */
export type E2eeArrival = 'created' | 'joined' | 'linked';
/** What this device remembers about its setup card. What is done is never read from here. */
type E2eeSetup = z.infer<typeof Setup> & {
  /** False once the person closed the reminder that this card replaced. */
  remindsRecovery: boolean;
};

const setupKey = (accountId: string, workspaceId: string) => `${PREFIX}${accountId}:${workspaceId}`;

function parseSetup(raw: string | null): z.infer<typeof Setup> {
  // The first version only suggested a phone, and wrote these two words.
  if (raw === 'offered') return { arrival: 'unknown' };
  if (raw === null || raw === 'done') return {};
  try {
    return Setup.parse(JSON.parse(raw));
  } catch {
    return {};
  }
}

/** This device just created, joined or was let into the workspace: its Home shows what is
 * still open there. */
export function recordE2eeArrival(
  storage: Storage,
  accountId: string,
  workspaceId: string,
  arrival: E2eeArrival
) {
  try {
    const key = setupKey(accountId, workspaceId);
    // A hidden card stays hidden when a completed join is reported again.
    if (storage.getItem(key) === null) storage.setItem(key, JSON.stringify({ arrival }));
  } catch {
    // Display only: losing the card must not fail a creation or join.
  }
}

export function readE2eeSetup(
  storage: Storage | null,
  accountId: string,
  workspaceId: string
): E2eeSetup {
  try {
    if (!storage) return { remindsRecovery: true };
    const setup = parseSetup(storage.getItem(setupKey(accountId, workspaceId)));
    // Whoever closed the old reminder came in before arrivals were told apart.
    if (setup.arrival && setup.arrival !== 'unknown') return { ...setup, remindsRecovery: true };
    return storage.getItem(`${OLD_REMINDER_PREFIX}${accountId}:${workspaceId}`) === '1'
      ? { remindsRecovery: false }
      : { ...setup, remindsRecovery: true };
  } catch {
    return { remindsRecovery: true };
  }
}

/** From the next visit on, the card starts with its finished lines folded. */
export function markE2eeSetupSeen(storage: Storage | null, accountId: string, workspaceId: string) {
  try {
    const key = setupKey(accountId, workspaceId);
    const setup = parseSetup(storage?.getItem(key) ?? null);
    // Without an arrival nothing is finished, and a later arrival still has to be recorded.
    if (setup.arrival && !setup.seen)
      storage?.setItem(key, JSON.stringify({ ...setup, seen: true }));
  } catch {
    // Display only: the next visit starts unfolded, too.
  }
}

/** Returns the hidden setup, which holds for this visit even where nothing can be stored. */
export function hideE2eeSetup(
  storage: Storage | null,
  accountId: string,
  workspaceId: string,
  setup: E2eeSetup,
  now: number
): E2eeSetup {
  const { arrival, hides = 0 } = setup;
  const hidden = { arrival, seen: true, hiddenAt: now, hides: hides + 1 };
  try {
    storage?.setItem(setupKey(accountId, workspaceId), JSON.stringify(hidden));
  } catch {
    // It comes back with the next visit.
  }
  return { ...setup, ...hidden };
}

/** A hidden card returns after 7 days, and after that every 30, but only while this is the
 * person's one device in the workspace and recovery is missing (`atRisk`). */
export function isE2eeSetupHidden(
  { hiddenAt, hides = 1 }: Pick<E2eeSetup, 'hiddenAt' | 'hides'>,
  { atRisk, now }: { atRisk: boolean; now: number }
) {
  if (hiddenAt === undefined) return false;
  return !atRisk || now < hiddenAt + (hides > 1 ? 30 : 7) * DAY_MS;
}
