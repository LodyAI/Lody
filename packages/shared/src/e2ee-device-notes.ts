import { z } from 'zod';

/**
 * Readable notes about the devices of an encrypted workspace: one small Flock document
 * inside its encrypted content (specs/e2ee/device-notes.md). Notes are display text only.
 * Nothing here may feed verification, authorization, key delivery or the safety code.
 */
export const getE2eeDeviceNotesFlockDocId = (workspaceId: string): string => `${workspaceId}:dn`;

export const E2EE_DEVICE_LABEL_MAX = 128;
const DEVICE_ID = /^[0-9a-f]{64}$/;

/** Two families, so an approver and the device itself never overwrite each other. */
export const e2eeDeviceNoteKeys = {
  approved: (deviceId: string): string[] => ['approved', deviceId],
  self: (deviceId: string): string[] => ['self', deviceId],
};

/** Untrusted device text: one line, no control or direction-changing characters, bounded. */
export function cleanE2eeDeviceLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/[\p{Cf}\p{Cs}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  let label = '';
  for (const character of text) {
    if (label.length + character.length > E2EE_DEVICE_LABEL_MAX) break;
    label += character;
  }
  return label.trim() || undefined;
}

const Label = z.unknown().transform(cleanE2eeDeviceLabel);
const ApprovedRow = z.object({
  v: z.literal(1),
  label: Label.optional(),
  /** Approver's clock, Unix milliseconds. 8.64e15 is the largest representable date. */
  at: z.number().int().positive().max(8.64e15),
});
const SelfRow = z.object({ v: z.literal(1), label: Label });

export interface E2eeDeviceNote {
  readonly label?: string;
  /** Who wrote the label: the approving device, or the device about itself. */
  readonly labelBy?: 'approver' | 'device';
  /** Present only when an approver recorded it; never inferred. */
  readonly approvedAt?: number;
}
export type E2eeDeviceNotes = ReadonlyMap<string, E2eeDeviceNote>;

/** Unknown families, versions and malformed rows are ignored, never an error. */
export function readE2eeDeviceNotes(flock: {
  scan(): Iterable<{ key: readonly unknown[]; value?: unknown }>;
}): E2eeDeviceNotes {
  const notes = new Map<string, E2eeDeviceNote>();
  for (const { key, value } of flock.scan()) {
    const [family, deviceId] = key;
    if (key.length !== 2 || typeof deviceId !== 'string' || !DEVICE_ID.test(deviceId)) continue;
    const current = notes.get(deviceId);
    if (family === 'approved') {
      const row = ApprovedRow.safeParse(value);
      if (!row.success) continue;
      notes.set(deviceId, {
        ...current,
        ...(row.data.label ? { label: row.data.label, labelBy: 'approver' } : {}),
        approvedAt: row.data.at,
      });
    } else if (family === 'self' && current?.labelBy !== 'approver') {
      const row = SelfRow.safeParse(value);
      if (row.success && row.data.label)
        notes.set(deviceId, { ...current, label: row.data.label, labelBy: 'device' });
    }
  }
  return notes;
}

export type E2eeDeviceNoteWrite =
  | {
      readonly by: 'approver';
      readonly deviceId: string;
      readonly label?: string;
      readonly at: number;
    }
  | { readonly by: 'device'; readonly deviceId: string; readonly label: string };

type NotesFlock = Parameters<typeof readE2eeDeviceNotes>[0] & {
  get(key: string[]): unknown;
  put(key: string[], value: never): void;
  txn<T>(work: () => T): T;
};
export interface E2eeDeviceNotesRepo {
  openFlockDoc(flockDocId: string): Promise<{
    readonly flock: NotesFlock;
    syncOnce(): Promise<{ readonly outcome: string }>;
  }>;
}

/**
 * Writes each note once and returns true when the server has the document. It reads the
 * remote document first, so an existing row is never replaced; false or a throw means
 * retry later. The caller has already seen every device in its verified ledger.
 */
export async function writeE2eeDeviceNotes(
  repo: E2eeDeviceNotesRepo,
  workspaceId: string,
  writes: readonly E2eeDeviceNoteWrite[]
): Promise<boolean> {
  const handle = await repo.openFlockDoc(getE2eeDeviceNotesFlockDocId(workspaceId));
  if ((await handle.syncOnce()).outcome !== 'synced') return false;
  handle.flock.txn(() => {
    const notes = readE2eeDeviceNotes(handle.flock);
    for (const write of writes) {
      if (!DEVICE_ID.test(write.deviceId)) continue;
      const label = cleanE2eeDeviceLabel(write.label);
      // A device names itself only when nobody has named it yet.
      if (write.by === 'device' && (!label || notes.get(write.deviceId)?.label)) continue;
      const key =
        write.by === 'approver'
          ? e2eeDeviceNoteKeys.approved(write.deviceId)
          : e2eeDeviceNoteKeys.self(write.deviceId);
      if (handle.flock.get(key) !== undefined) continue;
      const row = {
        v: 1,
        ...(label ? { label } : {}),
        ...(write.by === 'approver' ? { at: write.at } : {}),
      };
      handle.flock.put(key, row as never);
    }
  });
  return (await handle.syncOnce()).outcome === 'synced';
}

/** The one text format for a device: "iPhone 16 Pro · iOS 26.1", "Chrome · macOS". */
export function formatE2eeDeviceLabel(device: {
  readonly name?: string;
  readonly model?: string;
  readonly browser?: string;
  readonly os?: string;
  readonly osVersion?: string;
}): string | undefined {
  // An unmapped hardware code ("iPhone19,1") is not a model name anyone recognises.
  const model = device.model?.replace(/^(iPhone|iPad|iPod)\d+,\d+$/, '$1');
  const os = [device.os, device.osVersion].filter(Boolean).join(' ');
  return cleanE2eeDeviceLabel(
    [device.name?.trim(), model?.trim(), device.browser, os].filter(Boolean).join(' · ')
  );
}

export interface BrowserIdentity {
  readonly userAgent: string;
  readonly platform?: string;
  readonly maxTouchPoints?: number;
  readonly userAgentData?: { readonly platform?: string };
}

/** Browser OS versions and hardware models are frozen or omitted, so neither is claimed. */
export function browserOs(browser: BrowserIdentity): string | undefined {
  const platform = browser.platform ?? '';
  if (browser.userAgentData?.platform) return browser.userAgentData.platform;
  if (/iPhone|iPod/.test(platform)) return 'iOS';
  if (/iPad/.test(platform) || (platform === 'MacIntel' && (browser.maxTouchPoints ?? 0) > 1))
    return 'iPadOS';
  if (/Mac/.test(platform)) return 'macOS';
  if (/Win/.test(platform)) return 'Windows';
  if (/Android/.test(browser.userAgent)) return 'Android';
  return /Linux/.test(platform) ? 'Linux' : undefined;
}

/** Order matters: Chromium browsers also say Chrome, and nearly all say Safari. */
const BROWSERS: readonly (readonly [RegExp, string])[] = [
  [/\bEdg(?:e|A|iOS)?\//, 'Edge'],
  [/\b(?:OPR|OPT|OPiOS)\//, 'Opera'],
  [/\bSamsungBrowser\//, 'Samsung Internet'],
  [/\b(?:Firefox|FxiOS)\//, 'Firefox'],
  [/\b(?:Chrome|Chromium|CriOS)\//, 'Chrome'],
  [/\bVersion\/\S+ .*\bSafari\//, 'Safari'],
];
export const browserName = (browser: BrowserIdentity): string | undefined =>
  BROWSERS.find(([pattern]) => pattern.test(browser.userAgent))?.[1];

export const browserDeviceLabel = (browser: BrowserIdentity): string | undefined =>
  formatE2eeDeviceLabel({ browser: browserName(browser), os: browserOs(browser) });

/** The one short form of a ledger deviceId, used on every surface. */
export const shortE2eeDeviceId = (deviceId: string): string => deviceId.slice(0, 8);
