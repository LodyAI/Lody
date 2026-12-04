import { describe, expect, it } from 'vitest';
import { decodeGoalFromSessionInfoMeta } from './drivers/extensions/lody-extensions';
import {
  isBuiltinMcode,
  isMcodeSteerRefusal,
  readMcodeExtensionMethods,
  steerPromptToText,
  translateMcodeGoalUpdate,
  withMcodeGoalCapability,
  installMcodeGoalRequestTranslation,
} from './mcode-extensions';

const mcodeMeta = {
  'minimax-code/extensions': {
    version: 1,
    methods: [
      'mcode/session/steer',
      'mcode/session/goal/get',
      'mcode/session/goal/patch',
      'mcode/session/goal/clear',
    ],
    notifications: ['mcode/session/goal_update'],
  },
};

describe('mcode extension translation', () => {
  it('reads advertised mcode methods only for builtin mcode', () => {
    expect(isBuiltinMcode({ cliType: 'builtin', agentType: 'mcode' })).toBe(true);
    expect(isBuiltinMcode({ cliType: 'registry', agentType: 'mcode' })).toBe(false);
    expect(readMcodeExtensionMethods(mcodeMeta)).toContain('mcode/session/steer');
    expect(readMcodeExtensionMethods({})).toEqual([]);
  });

  it('advertises out-of-band pause and clear goal control', () => {
    const caps = withMcodeGoalCapability({}, readMcodeExtensionMethods(mcodeMeta));
    expect(caps.goal).toEqual({
      version: 1,
      actions: ['pause', 'clear'],
      controlActions: ['pause', 'clear'],
      promptActions: [],
    });
    expect(withMcodeGoalCapability({}, ['mcode/session/steer']).goal).toBeUndefined();
  });

  it('translates goal updates into Lody session_info_update goal metadata', () => {
    const translated = translateMcodeGoalUpdate('_mcode/session/goal_update', {
      sessionId: 's1',
      goal: {
        objective: 'ship it',
        status: 'budget_limited',
        tokenBudget: 100,
        createdAt: 2000,
        updatedAt: 3000,
      },
    });
    const decoded = decodeGoalFromSessionInfoMeta(
      's1',
      translated?.update._meta as Record<string, unknown>
    );
    expect(decoded.kind).toBe('updated');
    if (decoded.kind === 'updated') {
      expect(decoded.goal.objective).toBe('ship it');
      expect(decoded.goal.status).toBe('blocked');
      expect(decoded.goal.createdAt).toBe(2000);
    }
    const cleared = translateMcodeGoalUpdate('mcode/session/goal_update', {
      sessionId: 's1',
      goal: null,
    });
    expect(
      decodeGoalFromSessionInfoMeta('s1', cleared?.update._meta as Record<string, unknown>).kind
    ).toBe('cleared');
  });

  it('routes Lody goal pause and clear to mcode goal methods', async () => {
    const calls: { method: string; params: unknown }[] = [];
    const connection = {
      async rawRequest<R>(method: string, params?: unknown): Promise<R> {
        calls.push({ method, params });
        if (method === 'mcode/session/goal/patch') {
          return { goal: { objective: 'o', status: 'paused' } } as R;
        }
        return { cleared: true } as R;
      },
    };
    installMcodeGoalRequestTranslation(connection);
    await expect(
      connection.rawRequest('_lody/session/goal', { sessionId: 's1', action: 'pause' })
    ).resolves.toEqual({
      goal: { objective: 'o', status: 'paused' },
    });
    await expect(
      connection.rawRequest('_lody/session/goal', { sessionId: 's1', action: 'clear' })
    ).resolves.toEqual({
      goal: null,
    });
    expect(calls.map((c) => c.method)).toEqual([
      'mcode/session/goal/patch',
      'mcode/session/goal/clear',
    ]);
    expect(calls[0]?.params).toEqual({ sessionId: 's1', status: 'paused' });
  });

  it('accepts text-only steer prompts', () => {
    expect(steerPromptToText([{ type: 'text', text: 'hi' }])).toBe('hi');
    expect(steerPromptToText([{ type: 'image' }])).toBeUndefined();
    expect(steerPromptToText([])).toBeUndefined();
  });

  it('treats mcode steer refusals that queued nothing as not delivered', () => {
    expect(
      isMcodeSteerRefusal({
        code: -32602,
        message:
          'Invalid params: Steering requires an admitted, active ACP prompt Turn for this Session.',
      })
    ).toBe(true);
    expect(
      isMcodeSteerRefusal({
        code: -32603,
        message:
          'MiniMax Code Runtime failed: Session already has an active Turn. nothing was queued.',
        data: { code: 'local_session_busy', retryable: true },
      })
    ).toBe(true);
    expect(isMcodeSteerRefusal({ code: -32603, message: 'boom' })).toBe(false);
  });
});
