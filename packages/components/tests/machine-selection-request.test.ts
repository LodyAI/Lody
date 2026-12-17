import { describe, expect, it } from 'vitest';
import type { MachineId } from '@lody/shared';
import { resolveSelectedMachineId } from '../src/components/settings/machine-selection-request';

const available = (machineId: MachineId) => machineId !== 'gone';

describe('resolveSelectedMachineId', () => {
  it('a new request wins over a stale override', () => {
    expect(
      resolveSelectedMachineId({
        requested: 'req-new' as MachineId,
        override: { request: 'req-old' as MachineId, machineId: 'user-pick' as MachineId },
        available,
        fallback: null,
      })
    ).toBe('req-new');
  });

  it('the override under the current request wins', () => {
    expect(
      resolveSelectedMachineId({
        requested: 'req-new' as MachineId,
        override: { request: 'req-new' as MachineId, machineId: 'user-pick' as MachineId },
        available,
        fallback: null,
      })
    ).toBe('user-pick');
  });

  it('an unavailable requested machine falls back', () => {
    expect(
      resolveSelectedMachineId({
        requested: 'gone' as MachineId,
        override: null,
        available,
        fallback: 'local' as MachineId,
      })
    ).toBe('local');
  });

  it('a null request with no override falls back', () => {
    expect(
      resolveSelectedMachineId({
        requested: null,
        override: null,
        available,
        fallback: 'local' as MachineId,
      })
    ).toBe('local');
  });
});
