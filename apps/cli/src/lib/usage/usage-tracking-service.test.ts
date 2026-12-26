import { readAntigravityPromptUsage } from '../../agent/antigravity-usage';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { ConvexHttpClient } from 'convex/browser';
import type { Logger } from '@/utils/logger';
import { UsageTrackingService, type RecordSessionUsageInput } from './usage-tracking-service';
import { parseLodyExtensionMessage } from '@/agent/drivers/extensions/lody-extensions';
import { LODY_EXTENSION_METHODS } from 'acp-extension-core';

type Payload = Omit<RecordSessionUsageInput, 'update'> & RecordSessionUsageInput['update'];
const logger: Logger = {
  info() {},
  warn() {},
  error() {},
  success() {},
  debug() {},
  trace() {},
  setLevel() {},
  child: () => logger,
  close: async () => {},
};
const input = (
  tokens: number,
  cliType: RecordSessionUsageInput['cliType'] = 'grok'
): RecordSessionUsageInput => {
  const usage = {
    inputTokens: tokens,
    outputTokens: 20,
    cacheReadInputTokens: 30,
    cacheCreationInputTokens: 40,
    reasoningOutputTokens: 50,
  };
  return {
    workspaceId: 'w',
    sessionId: 's',
    acpSessionId: 'a',
    userId: 'u',
    machineId: 'm',
    cliType,
    update: { sessionId: 'a', usage, modelUsage: { synthetic: { ...usage } } },
  };
};
function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('usage delivery', () => {
  let service: UsageTrackingService;
  let persisted: Payload[];
  let deliver: (payload: Payload) => Promise<{ success: boolean }>;
  beforeEach(() => {
    persisted = [];
    deliver = async (payload) => {
      // Mirror the legacy endpoint's strict field sets, including the different
      // aggregate/model scopes. Extra fields reject the whole mutation.
      const counters = [
        'inputTokens',
        'outputTokens',
        'cacheReadInputTokens',
        'cacheCreationInputTokens',
        'reasoningOutputTokens',
        'costUSD',
      ];
      const assertFields = (row: object, allowed: string[]) => {
        if (Object.keys(row).some((key) => !allowed.includes(key))) {
          throw new Error('Unexpected usage field');
        }
      };
      assertFields(payload.usage, [...counters, 'contextWindow']);
      for (const row of Object.values(payload.modelUsage ?? {})) {
        assertFields(row, [...counters, 'webSearchRequests']);
      }
      persisted.push(structuredClone(payload));
      return { success: true };
    };
    vi.spyOn(ConvexHttpClient.prototype, 'mutation').mockImplementation(async (_method, args) =>
      deliver(args as Payload)
    );
    service = new UsageTrackingService({
      convexUrl: 'https://synthetic.convex.cloud',
      cliToken: 'synthetic',
      logger,
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it('persists scoped snapshots independently across model switches, retries and adapter restarts', async () => {
    const report = (scopeId: string, model: string, tokens: number) => {
      const usage = { inputTokens: tokens, outputTokens: 0, cacheReadInputTokens: 0 };
      const event = parseLodyExtensionMessage({
        method: LODY_EXTENSION_METHODS.sessionUsageUpdate,
        sessionId: 'native',
        params: {
          sessionId: 'native',
          usage,
          modelUsage: { [model]: usage },
          _meta: { lody: { usageScopeId: scopeId } },
        },
      });
      if (event?.type !== 'usage' || !event.accountingId)
        throw new Error('Missing accounting scope');
      service.recordSessionUsageUpdate({
        ...input(0, 'claude'),
        acpSessionId: event.accountingId,
        update: event.update,
      });
    };
    report('a', 'model-a', 10000);
    report('b', 'model-b', 1000);
    report('b', 'model-b', 2000);
    await service.flushSessionUsage('s');
    report('b', 'model-b', 2000); // Replay uses the same hosted idempotency key.
    await service.flushSessionUsage('s');
    service = new UsageTrackingService({
      convexUrl: 'https://synthetic.convex.cloud',
      cliToken: 'synthetic',
      logger,
    });
    // The restarted adapter's counters start from zero under a new scope and
    // must count in full, not be hidden below the earlier, larger scopes.
    report('c', 'model-b', 500);
    await service.flushSessionUsage('s');
    const stored = new Map<string, number>();
    for (const payload of persisted) {
      for (const [model, usage] of Object.entries(payload.modelUsage ?? {})) {
        const key = `${payload.acpSessionId}:${model}`;
        stored.set(key, Math.max(stored.get(key) ?? 0, usage.inputTokens));
      }
    }
    expect([...stored.entries()]).toEqual([
      ['native:scope:a:model-a', 10000],
      ['native:scope:b:model-b', 2000],
      ['native:scope:c:model-b', 500],
    ]);
    expect([...stored.values()].reduce((a, b) => a + b, 0)).toBe(12500);
  });

  it('delivers custom adapter costs without inventing prices for known model names', async () => {
    const report = input(100, 'custom');
    const usage = { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 0 };
    report.update.usage = { ...usage, costUSD: 0.75 };
    report.update.modelUsage = {
      'gpt-5.6': { ...usage, costUSD: 0.5 },
      'gpt-5.5': { ...usage },
    };
    service.recordSessionUsageUpdate(report);
    await service.flushSessionUsage('s');
    expect(persisted[0]).toMatchObject({
      cliType: 'custom',
      usage: { ...usage, costUSD: 0.75 },
      modelUsage: { 'gpt-5.6': { ...usage, costUSD: 0.5 }, 'gpt-5.5': usage },
    });
    expect(persisted[0]?.modelUsage?.['gpt-5.5'].costUSD).toBeUndefined();
  });

  it('persists Antigravity context capacity alongside tokens without putting it in per-model counters', async () => {
    const update = readAntigravityPromptUsage(
      { usage: { inputTokens: 100, outputTokens: 5 } },
      'native',
      'gemini-4-hydrogen',
      1048576
    );
    if (!update) throw new Error('Missing native usage');
    service.recordSessionUsageUpdate({
      ...input(0, 'antigravity'),
      acpSessionId: 'native:scope:first',
      update,
    });
    await service.flushSessionUsage('s');
    expect(persisted).toEqual([
      expect.objectContaining({
        cliType: 'antigravity',
        acpSessionId: 'native:scope:first',
        usage: {
          inputTokens: 100,
          outputTokens: 5,
          cacheReadInputTokens: 0,
          contextWindow: 1048576,
        },
        modelUsage: {
          'gemini-4-hydrogen': {
            inputTokens: 100,
            outputTokens: 5,
            cacheReadInputTokens: 0,
            costUSD: expect.closeTo(0.0001875, 10),
          },
        },
      }),
    ]);
  });

  it('projects provider fields without losing token buckets, known costs or unknown costs', async () => {
    const report = input(100);
    Object.assign(report, {
      title: 'PRIVATE TITLE',
      prompt: 'PRIVATE PROMPT',
      path: '/private/project',
    });
    Object.assign(report.update, { prompt: 'PRIVATE PROMPT' });
    Object.assign(report.update.usage, { title: 'PRIVATE TITLE' });
    report.update.usage.webSearchRequests = 2;
    report.update.usage.contextWindow = 128000;
    report.update.usage.costUSD = 0.25;
    report.update.modelUsage = {
      synthetic: { ...report.update.usage },
      unknown: { ...input(50).update.usage, contextWindow: 64000 },
    };
    service.recordSessionUsageUpdate(report);
    await service.flushSessionUsage('s');
    expect(persisted).toHaveLength(1);
    expect(JSON.stringify(persisted)).not.toMatch(/PRIVATE|private\/project/);
    expect(persisted[0]?.usage).toEqual({
      ...input(100).update.usage,
      contextWindow: 128000,
      costUSD: 0.25,
    });
    expect(persisted[0]?.modelUsage).toEqual({
      synthetic: { ...input(100).update.usage, costUSD: 0.25 },
      unknown: input(50).update.usage,
    });
  });

  it.each(['claude', 'codex', 'kimi', 'grok', 'deepseek'] as const)(
    'delivers %s cumulative snapshots without adding optional delta',
    async (provider) => {
      const first = input(100, provider);
      const next = input(150, provider);
      next.update.modelUsage = { synthetic: { ...next.update.usage, costUSD: 0.125 } };
      next.update.delta = {
        usage: { inputTokens: 50, outputTokens: 0, cacheReadInputTokens: 0 },
        modelUsage: { synthetic: { inputTokens: 50, outputTokens: 0, cacheReadInputTokens: 0 } },
      };
      service.recordSessionUsageUpdate(first);
      await service.flushSessionUsage('s');
      service.recordSessionUsageUpdate(next);
      await service.flushSessionUsage('s');
      expect(persisted.map((p) => p.modelUsage?.synthetic.inputTokens)).toEqual([100, 150]);
      expect(persisted[1]?.cliType).toBe(provider);
      expect(persisted[1]?.modelUsage?.synthetic.costUSD).toBe(0.125);
      // Legacy persistence receives snapshots only; delta is retained at the ACP boundary.
      expect(persisted[1]).not.toHaveProperty('delta');
    }
  );

  it('coalesces Grok cumulative snapshots without adding their delta again', async () => {
    const first = input(100);
    service.recordSessionUsageUpdate(first);
    const latest = input(200);
    latest.update.delta = {
      usage: input(100).update.usage,
      modelUsage: { synthetic: input(100).update.usage },
    };
    service.recordSessionUsageUpdate(latest);
    // Mutating caller-owned input must not change an enqueued bill.
    latest.update.usage.inputTokens = 999;
    const latestModel = latest.update.modelUsage?.synthetic;
    if (latestModel) latestModel.inputTokens = 999;
    await service.flushSessionUsage('s');
    expect(persisted.map((p) => p.usage.inputTokens)).toEqual([200]);
    expect(persisted[0]?.modelUsage?.synthetic).toEqual(input(200).update.usage);
    expect(persisted[0]?.modelUsage?.synthetic.costUSD).toBeUndefined();
    await service.flushSessionUsage('s');
    expect(persisted.map((p) => p.usage.inputTokens)).toEqual([200]);
  });

  it('treats success false as unacknowledged instead of discarding usage', async () => {
    service.recordSessionUsageUpdate(input(100));
    const accept = deliver;
    deliver = async () => ({ success: false });
    await service.flushSessionUsage('s');
    deliver = accept;
    await service.flushSessionUsage('s');
    expect(persisted.map((p) => p.usage.inputTokens)).toEqual([100]);
  });

  it('drains updates arriving during delivery with concurrent flush callers', async () => {
    const entered = deferred();
    const release = deferred();
    const accept = deliver;
    deliver = async (payload) => {
      entered.resolve();
      await release.promise;
      return accept(payload);
    };
    service.recordSessionUsageUpdate(input(100));
    const first = service.flushSessionUsage('s');
    await entered.promise;
    service.recordSessionUsageUpdate(input(200));
    const second = service.flushSessionUsage('s');
    release.resolve();
    await Promise.all([first, second]);
    expect(persisted.map((p) => p.usage.inputTokens)).toEqual([100, 200]);
  });

  it('concurrent flushes do not spin on a rejected request or lose newer usage', async () => {
    const entered = deferred();
    const release = deferred();
    const accept = deliver;
    deliver = async () => {
      entered.resolve();
      await release.promise;
      throw new Error('synthetic');
    };
    service.recordSessionUsageUpdate(input(100));
    const first = service.flushSessionUsage('s');
    await entered.promise;
    service.recordSessionUsageUpdate(input(200));
    const second = service.flushSessionUsage('s');
    release.resolve();
    await Promise.all([first, second]);
    deliver = accept;
    await service.flushSessionUsage('s');
    expect(persisted.map((p) => p.usage.inputTokens)).toEqual([100, 200]);
  });

  it('prices Codex gpt-6.3-astra usage including effort suffixes and leaves cache-write unpriced', async () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 400_000,
      cacheReadInputTokens: 2_000_000,
      reasoningOutputTokens: 600_000,
    };
    const report = input(0, 'codex');
    report.update.usage = { ...usage };
    report.update.modelUsage = {
      'gpt-6.3-astra': { ...usage },
      'gpt-6.3-astra/high': { ...usage },
      'gpt-6.3-astra/max': { ...usage, cacheCreationInputTokens: 10 },
    };
    service.recordSessionUsageUpdate(report);
    await service.flushSessionUsage('s');
    expect(persisted[0]?.modelUsage?.['gpt-6.3-astra'].costUSD).toBeCloseTo(48.8, 10);
    expect(persisted[0]?.modelUsage?.['gpt-6.3-astra/high'].costUSD).toBeCloseTo(48.8, 10);
    expect(persisted[0]?.modelUsage?.['gpt-6.3-astra/max'].costUSD).toBeUndefined();
  });

  it('prices Antigravity Gemini 4 usage including effort suffixes and leaves cache-write unpriced', async () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 400_000,
      cacheReadInputTokens: 2_000_000,
      reasoningOutputTokens: 600_000,
    };
    const report = input(0, 'antigravity');
    report.update.usage = { ...usage };
    report.update.modelUsage = {
      'gemini-4-carbon': { ...usage },
      'gemini-4-neon': { ...usage },
      'gemini-4-neon/high': { ...usage },
      'gemini-4-hydrogen': { ...usage },
      'gemini-helium': { ...usage },
      'gemini-4-neon/xhigh': { ...usage, cacheCreationInputTokens: 10 },
    };
    service.recordSessionUsageUpdate(report);
    await service.flushSessionUsage('s');
    expect(persisted[0]?.modelUsage?.['gemini-4-carbon'].costUSD).toBeCloseTo(24.4, 10);
    expect(persisted[0]?.modelUsage?.['gemini-4-neon'].costUSD).toBeCloseTo(18.3, 10);
    expect(persisted[0]?.modelUsage?.['gemini-4-neon/high'].costUSD).toBeCloseTo(18.3, 10);
    expect(persisted[0]?.modelUsage?.['gemini-4-hydrogen'].costUSD).toBeCloseTo(9.15, 10);
    expect(persisted[0]?.modelUsage?.['gemini-helium'].costUSD).toBeCloseTo(9.15, 10);
    expect(persisted[0]?.modelUsage?.['gemini-4-neon/xhigh'].costUSD).toBeUndefined();
  });

  it('forwards native Codex resets after acknowledgement without inventing history or cost', async () => {
    service.recordSessionUsageUpdate(input(1000, 'codex'));
    await service.flushSessionUsage('s');
    const reset = input(0, 'codex');
    reset.update.usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 };
    reset.update.modelUsage = { synthetic: { ...reset.update.usage } };
    service.recordSessionUsageUpdate(reset);
    await service.flushSessionUsage('s');
    service.recordSessionUsageUpdate(input(50, 'codex'));
    await service.flushSessionUsage('s');
    await service.flushSessionUsage('s');
    expect(persisted.map((p) => p.modelUsage?.synthetic.inputTokens)).toEqual([1000, 0, 50]);
    expect(persisted[2]?.modelUsage?.synthetic.costUSD).toBeUndefined();
  });

  it('preserves cumulative model snapshots independently of aggregate usage', async () => {
    const update = input(1000, 'codex');
    update.update.delta = {
      usage: update.update.usage,
      modelUsage: { synthetic: update.update.usage },
    };
    service.recordSessionUsageUpdate(update);
    await service.flushSessionUsage('s');
    const next = input(1050, 'codex');
    next.update.usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 };
    next.update.delta = { usage: next.update.usage, modelUsage: { synthetic: next.update.usage } };
    service.recordSessionUsageUpdate(next);
    await service.flushSessionUsage('s');
    expect(persisted.map((p) => p.modelUsage?.synthetic.inputTokens)).toEqual([1000, 1050]);
  });

  it('isolates ACP sessions and skips an unusable model map without blocking the queue', async () => {
    const missing = input(1);
    delete missing.update.modelUsage;
    service.recordSessionUsageUpdate(missing);
    await service.flushSessionUsage('s');
    expect(persisted).toEqual([]);
    service.recordSessionUsageUpdate(input(100));
    service.recordSessionUsageUpdate({ ...input(200), acpSessionId: 'b' });
    await service.flushSessionUsage('s');
    expect(persisted.map((p) => [p.acpSessionId, p.usage.inputTokens])).toEqual([
      ['a', 100],
      ['b', 200],
    ]);
  });

  it('flushes pending usage scoped to one workspace without touching other workspaces', async () => {
    await service.flushWorkspaceUsage('ws-empty');
    expect(persisted).toEqual([]);

    service.recordSessionUsageUpdate({ ...input(100), workspaceId: 'ws-a', sessionId: 's1' });
    service.recordSessionUsageUpdate({
      ...input(200),
      workspaceId: 'ws-a',
      sessionId: 's2',
      acpSessionId: 'a2',
    });
    service.recordSessionUsageUpdate({ ...input(300), workspaceId: 'ws-b', sessionId: 's3' });

    await service.flushWorkspaceUsage('ws-a');
    expect(persisted.map((p) => [p.workspaceId, p.sessionId, p.usage.inputTokens]).sort()).toEqual([
      ['ws-a', 's1', 100],
      ['ws-a', 's2', 200],
    ]);

    await service.flushWorkspaceUsage('ws-a');
    expect(persisted).toHaveLength(2);

    await service.flushWorkspaceUsage('ws-b');
    expect(persisted.at(-1)).toMatchObject({
      workspaceId: 'ws-b',
      sessionId: 's3',
      usage: { inputTokens: 300 },
    });
  });

  it('shares in-flight drains across workspace and session flushes and retains failed keys for retry', async () => {
    const s1Gate = deferred();
    let failS2Once = true;
    const baseDeliver = deliver;
    deliver = async (payload) => {
      if (payload.sessionId === 's1') {
        await s1Gate.promise;
      }
      if (payload.sessionId === 's2' && failS2Once) {
        failS2Once = false;
        throw new Error('transient convex error');
      }
      return baseDeliver(payload);
    };

    service.recordSessionUsageUpdate({ ...input(110), sessionId: 's1' });
    service.recordSessionUsageUpdate({ ...input(220), sessionId: 's2' });

    const wsFlush = service.flushWorkspaceUsage('w');
    const sessionFlush = service.flushSessionUsage('s1');
    s1Gate.resolve();
    await Promise.all([wsFlush, sessionFlush]);

    expect(persisted.map((p) => [p.sessionId, p.usage.inputTokens])).toEqual([['s1', 110]]);

    await service.flushWorkspaceUsage('w');
    expect(persisted.map((p) => [p.sessionId, p.usage.inputTokens])).toEqual([
      ['s1', 110],
      ['s2', 220],
    ]);
  });
});
