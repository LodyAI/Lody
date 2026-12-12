import { describe, expect, it } from 'vitest';
import type { AgentConfigId, MachineId, SessionId, SessionMeta } from '@lody/shared';
import {
  resolveSessionLaunchConfig,
  type AgentConfigLaunchFields,
} from './session-launch-config-resolver';

const machineId = 'machine-1' as MachineId;
const sessionId = 'session-1' as SessionId;
const known = 'known' as AgentConfigId;

const resolve = (
  meta: Partial<SessionMeta> & Record<string, unknown>,
  read: () => Promise<AgentConfigLaunchFields> = async () => ({
    customAcp: { command: 'saved-agent' },
    runtimeOverrides: undefined,
    env: { SAVED: '1' },
  })
) =>
  resolveSessionLaunchConfig({
    workspaceDocument: {
      getAgentConfigById: async (id, machine) =>
        id === known && machine === machineId ? await read() : null,
    },
    machineId,
    sessionId,
    sessionMeta: { id: sessionId, machineId, ...meta } as unknown as SessionMeta,
    logger: { debug: () => {} },
  });

describe('resolveSessionLaunchConfig', () => {
  const stored = {
    customAcp: { command: 'session-agent' },
    env: { SESSION: '1' },
    worktreeSetup: { scripts: { bash: 'session-script' } },
  };

  it("takes launch settings from this machine's Agent and nothing from the session", async () => {
    const expected = {
      source: 'agent-config',
      config: { customAcp: { command: 'saved-agent' }, env: { SAVED: '1' } },
    };
    expect(await resolve({ ...stored, agentConfigId: known })).toEqual(expected);
    expect(
      await resolve({ ...stored, agentConfigId: known, machineId: 'machine-2' as MachineId })
    ).toEqual(expected);
  });

  it.each([
    ['names no Agent', undefined, undefined],
    ['names an unknown Agent', 'gone' as AgentConfigId, undefined],
    [
      'names an Agent that cannot be read',
      known,
      async () => {
        throw new Error('unreadable');
      },
    ],
  ])('has no launch settings when the session %s', async (_name, agentConfigId, read) => {
    expect(await resolve({ ...stored, agentConfigId }, read)).toEqual({
      source: 'none',
      config: undefined,
    });
  });
});
