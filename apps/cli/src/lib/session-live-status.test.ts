import { mkdtemp, writeFile, mkdir, appendFile, symlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readAntigravitySwarm } from './antigravity-swarm';
import { SwarmBoardSchema } from '@lody/shared/local-machine-rpc';

import { describe, expect, it } from 'vitest';

import { resolveSessionLiveStatus } from './session-live-status';

const idleExecution = {
  hasActiveTurn: false,
  hasBlockingPendingCreate: false,
  hasReusableSession: false,
};

describe('resolveSessionLiveStatus', () => {
  it('reports an unconfirmed release as busy waiting with its reason, not initializing', () => {
    const live = resolveSessionLiveStatus({
      presence: null,
      execution: {
        ...idleExecution,
        hasActiveTurn: true,
        releaseBlocked: { reason: 'release outage' },
      },
      hasPendingDispatch: false,
    });
    expect(live).toEqual({
      state: 'waiting',
      reason: 'The previous turn has not confirmed releasing its resources: release outage',
    });
    // Fork and MCP treat every state except `unknown` as busy.
    expect(live.state).not.toBe('unknown');
  });

  it('reports an acknowledged pending dispatch as waiting', () => {
    expect(
      resolveSessionLiveStatus({
        presence: null,
        execution: idleExecution,
        hasPendingDispatch: true,
      })
    ).toEqual({ state: 'waiting' });
  });

  it('does not infer idle without positive daemon evidence', () => {
    expect(
      resolveSessionLiveStatus({
        presence: null,
        execution: idleExecution,
        hasPendingDispatch: false,
      })
    ).toEqual({
      state: 'unknown',
      reason: 'No active session presence or pending daemon work was observed.',
    });
  });
});

it('projects a local swarm including worker-only wakeups, partial writes and parked batches without exporting private steps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lody-swarm-'));
  const thread = '00000000-0000-0000-0000-000000000001',
    child = '00000000-0000-0000-0000-000000000002';
  const dir = join(root, thread, '.system_generated', 'swarm');
  const logs = join(root, child, '.system_generated', 'logs');
  const file = join(logs, 'transcript.jsonl');
  const board = join(dir, 'board.jsonl');
  const snapshot = async () => SwarmBoardSchema.parse(await readAntigravitySwarm(thread, root));
  try {
    expect(await readAntigravitySwarm('../foreign', root)).toBeNull();
    expect(await readAntigravitySwarm(thread, root)).toBeNull();
    await mkdir(dir, { recursive: true });
    await mkdir(logs, { recursive: true });
    const worker = {
      role: 'worker',
      conversation_id: child,
      wake_mode: 'mentions',
      phase: 'RUNNING',
      model: 'model',
    };
    const save = () =>
      writeFile(
        join(dir, 'members.json'),
        JSON.stringify({
          members: { worker, coordinator: { role: 'coordinator', conversation_id: thread } },
        })
      );
    await save();
    await writeFile(
      board,
      '{"agent":"coordinator","text":"@worker count","seq":1,"time":"10:01"}\n{"agent":"worker"'
    );
    const step = (index: number, type: string, extra: object = {}) =>
      appendFile(
        file,
        JSON.stringify({ step_index: index, type, status: 'DONE', ...extra }) + '\n'
      );
    await step(0, 'PLANNER_RESPONSE', {
      thinking: 'private',
      tool_calls: [{ name: 'read_board', args: { secret: 'private' } }],
    });
    const first = await snapshot();
    expect(first.posts).toHaveLength(1);
    expect(first.members[1]).toMatchObject({ state: 'working', steps: 1, tool: 'read_board' });
    expect(JSON.stringify(first)).not.toContain('private');
    expect(JSON.stringify(first)).not.toContain(child);
    await appendFile(board, ',"text":"@coordinator ready","seq":2,"time":"10:02"}\n');
    await step(1, 'PLANNER_RESPONSE', {
      tool_calls: [{ name: 'swarm_wait' }, { name: 'run_command' }],
    });
    await step(2, 'GENERIC');
    await step(3, 'GENERIC', { status: 'FAILED' });
    const waiting = await snapshot();
    expect(waiting.posts).toHaveLength(2);
    expect(waiting.members[1]).toMatchObject({ state: 'waiting', steps: 4 });
    await step(4, 'SYSTEM_MESSAGE', { content: 'private' });
    expect((await snapshot()).members[1]?.state).toBe('working');
    await step(5, 'PLANNER_RESPONSE', { content: 'private' });
    expect((await snapshot()).members[1]?.state).toBe('waiting');
    await rm(file);
    await symlink(board, file);
    await expect(snapshot()).rejects.toThrow('Invalid swarm path');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
