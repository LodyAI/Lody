import { describe, expect, it } from 'vitest';
import type { MachineProtocolCapabilities } from '@lody/shared';
import { resolveAgentManagementBlock } from '../src/lib/agent-management';

const current = { machineAgentConfig: 1 } as MachineProtocolCapabilities;
const ready = {
  encrypted: true,
  isLocal: false,
  online: true,
  channelAvailable: true,
  accountId: 'owner',
  machine: { ownerUserId: 'owner', protocolCapabilities: current },
};

describe('who may manage the Agents of a machine from here', () => {
  it('lets the owner manage an online, current machine remotely', () => {
    expect(resolveAgentManagementBlock(ready)).toBeUndefined();
  });

  it.each([
    ['another member', { accountId: 'admin' }, 'not-owner'],
    [
      'a machine without a known owner',
      { machine: { protocolCapabilities: current } },
      'not-owner',
    ],
    ['an older machine', { machine: { ownerUserId: 'owner' } }, 'outdated'],
    ['an older machine on this computer', { isLocal: true, machine: {} }, 'outdated'],
    ['a machine that is off', { online: false }, 'offline'],
    ['an app without the encrypted channel', { channelAvailable: false }, 'no-channel'],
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

  it('leaves ordinary workspaces as they are', () => {
    expect(
      resolveAgentManagementBlock({ ...ready, encrypted: false, online: false, machine: {} })
    ).toBeUndefined();
  });
});
