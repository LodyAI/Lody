// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BinaryStatus } from '../src/hooks/use-machine-acp-binary-actions';
import { useIntelMacMachines, type MacUpdateCandidate } from '../src/hooks/use-intel-mac-machines';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let result: ReturnType<typeof useIntelMacMachines>;
beforeEach(() => {
  vi.useFakeTimers();
  root = createRoot(document.createElement('div'));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

const render = async (
  machines: readonly MacUpdateCandidate[],
  answer: (id: string) => Promise<BinaryStatus>
) => {
  function Probe() {
    result = useIntelMacMachines(machines, ({ machineId }) => answer(machineId));
    return null;
  }
  await act(async () => root.render(<Probe />));
};
const mac = (id: string): MacUpdateCandidate => ({ id, os: 'darwin', cliVersion: '1.0.0' });

it('offers a release to Apple silicon and other systems but never to an Intel Mac', async () => {
  const machines = [
    mac('intel'),
    mac('apple'),
    mac('no-platform'),
    { id: 'linux', os: 'linux', cliVersion: '1.0.0' },
  ];
  const asked: string[] = [];
  await render(machines, async (id) => {
    asked.push(id);
    return {
      status: 'not-installed',
      platformArch: { intel: 'darwin-x64', apple: 'darwin-arm64' }[id],
    };
  });
  expect(machines.filter(result.canOfferRelease).map((machine) => machine.id)).toEqual([
    'apple',
    'no-platform',
    'linux',
  ]);
  expect(asked).not.toContain('linux');
  await expect(result.readIntelMac(mac('intel'))).resolves.toBe(true);
  expect(asked.filter((id) => id === 'intel')).toHaveLength(1);
});

it('withholds the offer until an unreachable Mac answers, then recovers without a reload', async () => {
  let reachable = false;
  await render([mac('apple')], async () => {
    if (!reachable) throw new Error('timeout');
    return { status: 'installed', platformArch: 'darwin-arm64' };
  });
  expect(result.canOfferRelease(mac('apple'))).toBe(false);
  reachable = true;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000);
  });
  expect(result.canOfferRelease(mac('apple'))).toBe(true);
});
