import {
  cleanE2eeDeviceLabel,
  writeE2eeDeviceNotes,
  type E2eeDeviceNotesRepo,
  type E2eeDeviceNoteWrite,
} from '@lody/shared/e2ee-device-notes';
import type { E2eeManagementState } from '@lody/platform';
import { z } from 'zod';
import { markE2eeDeviceSelfApproved } from './e2ee-new-device-alert';

/**
 * Approvals waiting to become device notes. One approval can cover workspaces that are not
 * open, so each note is kept locally until its workspace is open and its verified ledger
 * contains the device. Losing a draft loses display text, never an approval.
 */
const DRAFT_PREFIX = 'lody-e2ee-device-note-draft:';
const SELF_PREFIX = 'lody-e2ee-device-note-self:';
const DRAFT_EVENT = 'lody:e2ee-device-note-draft';
/** A device still absent from the verified ledger after this long was never admitted. */
const DRAFT_ABANDONED_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_MS = [5_000, 15_000, 60_000, 300_000] as const;

const Draft = z.object({ label: z.string().optional(), at: z.number().int().positive() });
const DraftKey = z.tuple([z.string(), z.string()]);
type Approval = Extract<E2eeDeviceNoteWrite, { by: 'approver' }>;
const draftKey = (workspaceId: string, deviceId: string) =>
  DRAFT_PREFIX + JSON.stringify([workspaceId, deviceId]);

/**
 * Call when the person approves, with exactly the label the page showed (none when the
 * request carries none). An already admitted device was approved earlier, so this click is
 * not its approval time. Never throws: a note must not affect the approval.
 */
export function rememberE2eeDeviceApproval(
  devices: readonly {
    workspaceId: string;
    deviceId?: string | undefined;
    admitted?: boolean | undefined;
  }[],
  shownLabel?: string,
  at = Date.now()
): void {
  try {
    const label = cleanE2eeDeviceLabel(shownLabel);
    const draft = JSON.stringify({ ...(label ? { label } : {}), at });
    for (const { workspaceId, deviceId, admitted } of devices)
      if (deviceId && !admitted) {
        localStorage.setItem(draftKey(workspaceId, deviceId), draft);
        markE2eeDeviceSelfApproved(localStorage, workspaceId, deviceId);
      }
    window.dispatchEvent(new Event(DRAFT_EVENT));
  } catch {
    // Full or unavailable storage: the device can still add its own name.
  }
}

/**
 * For requests that do not say whether the device is already admitted: reads the verified
 * ledger as of the click. Call it just before the approval and do not await it. Should the
 * approval win that race, or the read fail, no time is recorded rather than a wrong one.
 */
export async function rememberE2eeFirstApproval(
  runtime: { managementState?(workspaceId: string): Promise<E2eeManagementState> },
  workspaceId: string,
  deviceId: string | undefined
): Promise<void> {
  const at = Date.now();
  // Synchronously, so the admission can never be seen before this approval is known.
  if (deviceId) markE2eeDeviceSelfApproved(localStorage, workspaceId, deviceId);
  const state = await runtime.managementState?.(workspaceId).catch(() => undefined);
  if (state && !state.devices.some((device) => device.deviceId === deviceId))
    rememberE2eeDeviceApproval([{ workspaceId, deviceId }], undefined, at);
}

function drafts(workspaceId: string): Approval[] {
  const found: Approval[] = [];
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (!key?.startsWith(DRAFT_PREFIX)) continue;
    try {
      const [workspace, deviceId] = DraftKey.parse(JSON.parse(key.slice(DRAFT_PREFIX.length)));
      if (workspace !== workspaceId) continue;
      const draft = Draft.parse(JSON.parse(localStorage.getItem(key) ?? 'null'));
      found.push({ by: 'approver', deviceId, ...draft });
    } catch {
      // An unreadable draft names no device; leave it for a version that can read it.
    }
  }
  return found;
}

export function clearE2eeDeviceNoteDrafts(workspaceId: string): void {
  for (const draft of drafts(workspaceId))
    localStorage.removeItem(draftKey(workspaceId, draft.deviceId));
}

/** One round: true when nothing is left to write, false to try again later. */
export async function flushE2eeDeviceNotes(input: {
  workspaceId: string;
  repo: E2eeDeviceNotesRepo;
  engineOwned?: boolean;
  managementState: () => Promise<E2eeManagementState>;
  /** This device's own label; undefined while the host is still collecting it. */
  selfLabel: () => string | undefined;
}): Promise<boolean> {
  const { workspaceId } = input;
  const waiting = drafts(workspaceId);
  const { devices } = await input.managementState();
  const admitted = new Set(devices.map((device) => device.deviceId));
  const approvals = waiting.filter((draft) => admitted.has(draft.deviceId));
  const unsettled = waiting.filter((draft) => {
    if (admitted.has(draft.deviceId)) return false;
    if (Date.now() - draft.at < DRAFT_ABANDONED_MS) return true;
    localStorage.removeItem(draftKey(workspaceId, draft.deviceId));
    return false;
  });
  const self = devices.find((device) => device.self && device.kind === 'personal')?.deviceId;
  const selfKey = self && SELF_PREFIX + JSON.stringify([workspaceId, self]);
  const selfPending = !!selfKey && localStorage.getItem(selfKey) === null;
  const label = selfPending ? input.selfLabel() : undefined;
  const writes: E2eeDeviceNoteWrite[] = [...approvals];
  if (self && label) writes.push({ by: 'device', deviceId: self, label });
  if (writes.length > 0) {
    if (!(await writeE2eeDeviceNotes(input.repo, workspaceId, writes, input))) return false;
    for (const draft of approvals) {
      const key = draftKey(workspaceId, draft.deviceId);
      localStorage.removeItem(key);
    }
    if (selfKey && label) localStorage.setItem(selfKey, '1');
  }
  return unsettled.length === 0 && (!selfPending || !!label);
}

/** Runs rounds while the workspace is open: now, after each approval, and with backoff. */
export function startE2eeDeviceNotes(
  input: Parameters<typeof flushE2eeDeviceNotes>[0] & { mayWrite: () => boolean }
): () => void {
  let stopped = false;
  let running = false;
  let again = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async () => {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    clearTimeout(timer);
    let done = false;
    try {
      // A Guest reads the workspace but cannot write to it; a later role change is retried.
      done = input.mayWrite() && (await flushE2eeDeviceNotes(input));
    } catch {
    } finally {
      running = false;
    }
    if (stopped) return;
    if (again) {
      again = false;
      void run();
    } else if (!done) {
      timer = setTimeout(() => void run(), RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]);
      attempt += 1;
    }
  };
  const restart = () => {
    attempt = 0;
    void run();
  };
  window.addEventListener(DRAFT_EVENT, restart);
  void run();
  return () => {
    stopped = true;
    clearTimeout(timer);
    window.removeEventListener(DRAFT_EVENT, restart);
  };
}
