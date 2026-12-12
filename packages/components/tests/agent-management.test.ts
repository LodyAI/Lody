import { describe, expect, it } from 'vitest';
import type { MachineProtocolCapabilities } from '@lody/shared';
import { resolveAgentManagementBlock } from '../src/lib/agent-management';

const current = { machineAgentConfig: 1 } as MachineProtocolCapabilities;
const ready = {
  isLocal: false,
  online: true,
  channelAvailable: true,
  accountId: 'owner',
  sharedCloud: false,
  machine: { ownerUserId: 'owner', protocolCapabilities: current },
};

describe('who may manage the Agents of a machine from here', () => {
  it('lets the owner manage an online, current machine remotely', () => {
    expect(resolveAgentManagementBlock(ready)).toBeUndefined();
  });

  it("lets members manage the workspace's own cloud machine", () => {
    const machine = { ownerUserId: 'svc_ws_workspace', protocolCapabilities: current };
    expect(resolveAgentManagementBlock({ ...ready, machine, sharedCloud: true })).toBeUndefined();
    expect(resolveAgentManagementBlock({ ...ready, machine })).toBe('not-owner');
  });

  it.each([
    ['another member', { accountId: 'admin' }, 'not-owner'],
    [
      'a machine without a known owner',
      { machine: { protocolCapabilities: current } },
      'not-owner',
    ],
    ['an older machine', { machine: { ownerUserId: 'owner' } }, 'outdated'],
    ['an older machine that names no owner', { machine: {} }, 'outdated'],
    ['an older machine on this computer', { isLocal: true, machine: {} }, 'outdated'],
    ['a machine that is off', { online: false }, 'offline'],
    ['an app without a channel to the machine', { channelAvailable: false }, 'no-channel'],
  ])('stops %s', (_name, change, block) => {
    expect(resolveAgentManagementBlock({ ...ready, ...change })).toBe(block);
  });

  it('needs neither presence nor the channel on this computer', () => {
    expect(
      resolveAgentManagementBlock({
        ...ready,
        isLocal: true,
        online: false,
        channelAvailable: false,
      })
    ).toBeUndefined();
  });
});
