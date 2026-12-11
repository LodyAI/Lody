import { Flock } from '@loro-dev/flock-wasm';
import { describe, expect, it } from 'vitest';
import {
  cleanE2eeDeviceLabel,
  e2eeDeviceNoteKeys,
  readE2eeDeviceNotes,
  writeE2eeDeviceNotes,
} from '../src/e2ee-device-notes';

const phone = '1a'.repeat(32);
const laptop = '2b'.repeat(32);
const at = 1_765_366_020_000;
const repoOf = (flock: Flock, outcomes: string[] = []) => ({
  openFlockDoc: async () => ({
    flock: flock as never,
    syncOnce: async () => ({ outcome: outcomes.shift() ?? 'synced' }),
  }),
});

describe('encrypted workspace device notes', () => {
  it('shows what the approver saw over what the device later says about itself', async () => {
    const flock = new Flock();
    await writeE2eeDeviceNotes(repoOf(flock), 'w', [
      { by: 'device', deviceId: phone, label: 'Renamed phone' },
    ]);
    await writeE2eeDeviceNotes(repoOf(flock), 'w', [
      { by: 'approver', deviceId: phone, label: 'iPhone 16 Pro · iOS 26.1', at },
    ]);
    expect(readE2eeDeviceNotes(flock).get(phone)).toEqual({
      label: 'iPhone 16 Pro · iOS 26.1',
      labelBy: 'approver',
      approvedAt: at,
    });
  });

  it('keeps the first approval and never invents a time for a device that named itself', async () => {
    const flock = new Flock();
    await writeE2eeDeviceNotes(repoOf(flock), 'w', [
      { by: 'approver', deviceId: phone, at },
      { by: 'device', deviceId: laptop, label: 'Chrome · macOS' },
    ]);
    await writeE2eeDeviceNotes(repoOf(flock), 'w', [
      { by: 'approver', deviceId: phone, label: 'Other', at: at + 1 },
      { by: 'device', deviceId: phone, label: 'Pixel 9 · Android 16' },
    ]);
    const notes = readE2eeDeviceNotes(flock);
    // An approver that knew no name leaves room for the device's own.
    expect(notes.get(phone)).toEqual({
      label: 'Pixel 9 · Android 16',
      labelBy: 'device',
      approvedAt: at,
    });
    expect(notes.get(laptop)).toEqual({ label: 'Chrome · macOS', labelBy: 'device' });
  });

  it('writes nothing before it has read the remote document', async () => {
    const flock = new Flock();
    const writes = [{ by: 'approver' as const, deviceId: phone, at }];
    expect(await writeE2eeDeviceNotes(repoOf(flock, ['no-route']), 'w', writes)).toBe(false);
    expect(readE2eeDeviceNotes(flock).size).toBe(0);
    expect(await writeE2eeDeviceNotes(repoOf(flock, ['synced', 'failed']), 'w', writes)).toBe(
      false
    );
    expect(await writeE2eeDeviceNotes(repoOf(flock), 'w', writes)).toBe(true);
  });

  it('leaves delivery to the native engine only when the engine owns the document', async () => {
    const flock = new Flock();
    const writes = [{ by: 'approver' as const, deviceId: phone, at }];
    const engine = () => repoOf(flock, ['no-route', 'no-route']);
    expect(await writeE2eeDeviceNotes(engine(), 'w', writes, { engineOwned: true })).toBe(true);
    expect(readE2eeDeviceNotes(flock).get(phone)).toMatchObject({ approvedAt: at });
  });

  it('ignores rows another version or a careless writer left', () => {
    const flock = new Flock();
    flock.put(e2eeDeviceNoteKeys.approved(phone), { v: 2, label: 'future', at } as never);
    flock.put(e2eeDeviceNoteKeys.approved(laptop), { v: 1, label: 'x', at: 'noon' } as never);
    flock.put(['self', 'not-a-device'], { v: 1, label: 'x' } as never);
    flock.put(['other', phone], { v: 1, label: 'x' } as never);
    expect(readE2eeDeviceNotes(flock).size).toBe(0);
  });

  it('keeps labels to one bounded line that cannot reorder the text around it', () => {
    expect(cleanE2eeDeviceLabel(' iPhone\n‮gnp\u0000 ')).toBe('iPhone gnp');
    expect(cleanE2eeDeviceLabel('😀'.repeat(100))).toBe('😀'.repeat(64));
    expect(cleanE2eeDeviceLabel('​ \n')).toBeUndefined();
  });
});
