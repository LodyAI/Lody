import { afterEach, describe, expect, it, vi } from 'vitest';

import { resolveCliTypesSelection } from './start-options';
import { createStartShutdownController, handleLoroMemoryRestart } from './start-shutdown';
import {
  drainMachineTurnsForRestart,
  pauseMachineTurnsIfIdle,
  reserveMachineTurn,
  resetMachineTurnAdmissionForTests,
  activeMachineTurnCount,
} from '@/session/machine-turn-admission';
import type { Logger } from '@/utils/logger';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasBuiltinAgentCredentials } from './builtin-agent-credentials';

function createTestLogger(): Logger {
  let logger: Logger;
  logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    setLevel: vi.fn(),
    setDebug: vi.fn(),
    child: vi.fn(() => logger),
    close: vi.fn(async () => {}),
  };
  return logger;
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolvePromise: (() => void) | null = null;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });

  return {
    promise,
    resolve: () => {
      resolvePromise?.();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('start command cli type selection', () => {
  it('defaults Kimi, Grok, and DeepSeek only when their credentials or settings exist', () => {
    const home = mkdtempSync(join(tmpdir(), 'lody-agent-auth-'));
    try {
      const availability = (env: NodeJS.ProcessEnv = {}) => ({
        kimi: hasBuiltinAgentCredentials('kimi', home, env) && 'configured',
        grok: hasBuiltinAgentCredentials('grok', home, env) && 'configured',
        claude: false as const,
        codex: false as const,
        deepseek: hasBuiltinAgentCredentials('deepseek', home, env) && 'configured',
        antigravity: false as const,
        devin: false as const,
        pi: false as const,
      });
      expect(resolveCliTypesSelection({ availability: availability() }).configuredCliTypes).toEqual(
        []
      );
      expect(
        resolveCliTypesSelection({
          availability: availability({ DEEPSEEK_API_KEY: '   ' }),
        }).configuredCliTypes
      ).toEqual([]);
      expect(
        resolveCliTypesSelection({
          availability: availability({ DEEPSEEK_API_KEY: 'sk-test-deepseek' }),
        }).configuredCliTypes
      ).toEqual(['deepseek']);
      mkdirSync(join(home, '.kimi-code', 'credentials'), { recursive: true });
      writeFileSync(join(home, '.kimi-code', 'credentials', 'kimi-code.json'), '{}');
      expect(resolveCliTypesSelection({ availability: availability() }).configuredCliTypes).toEqual(
        ['kimi']
      );
      mkdirSync(join(home, '.grok'), { recursive: true });
      writeFileSync(join(home, '.grok', 'auth.json'), '{}');
      expect(resolveCliTypesSelection({ availability: availability() }).configuredCliTypes).toEqual(
        ['kimi', 'grok']
      );
      mkdirSync(join(home, '.dsh'), { recursive: true });
      writeFileSync(join(home, '.dsh', 'settings.yaml'), 'llm-deepseek: {}\n');
      expect(resolveCliTypesSelection({ availability: availability() }).configuredCliTypes).toEqual(
        ['kimi', 'grok', 'deepseek']
      );
      expect(
        hasBuiltinAgentCredentials('kimi', home, { KIMI_CODE_HOME: join(home, 'other') })
      ).toBe(false);
      expect(hasBuiltinAgentCredentials('grok', home, { GROK_HOME: join(home, 'other') })).toBe(
        false
      );
      expect(hasBuiltinAgentCredentials('deepseek', home, { DSH_HOME: join(home, 'other') })).toBe(
        false
      );
      mkdirSync(join(home, 'custom-dsh'), { recursive: true });
      writeFileSync(join(home, 'custom-dsh', 'settings.yaml'), 'llm-deepseek: {}\n');
      expect(
        hasBuiltinAgentCredentials('deepseek', home, { DSH_HOME: join(home, 'custom-dsh') })
      ).toBe(true);
      expect(hasBuiltinAgentCredentials('deepseek', home, { DSH_HOME: '~/custom-dsh' })).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('detects Antigravity, Devin and Pi from the files each agent leaves behind', () => {
    const home = mkdtempSync(join(tmpdir(), 'lody-agent-auth-'));
    const detected = (env: NodeJS.ProcessEnv = {}, platform: NodeJS.Platform = 'linux') =>
      (['antigravity', 'devin', 'pi'] as const).filter((type) =>
        hasBuiltinAgentCredentials(type, home, env, platform)
      );
    try {
      // Running any Devin command creates its directories, so they prove nothing.
      mkdirSync(join(home, '.local', 'share', 'devin'), { recursive: true });
      // Gemini CLI shares ~/.gemini with Antigravity.
      mkdirSync(join(home, '.gemini'), { recursive: true });
      expect(detected()).toEqual([]);

      writeFileSync(join(home, '.local', 'share', 'devin', 'credentials.toml'), '');
      expect(detected()).toEqual(['devin']);
      expect(detected({ XDG_DATA_HOME: join(home, 'xdg') })).toEqual([]);
      mkdirSync(join(home, 'xdg', 'devin'), { recursive: true });
      writeFileSync(join(home, 'xdg', 'devin', 'credentials.toml'), '');
      expect(detected({ XDG_DATA_HOME: join(home, 'xdg') })).toEqual(['devin']);

      expect(detected({}, 'win32')).toEqual([]);
      mkdirSync(join(home, 'roaming', 'devin'), { recursive: true });
      writeFileSync(join(home, 'roaming', 'devin', 'credentials.toml'), '');
      expect(detected({ APPDATA: join(home, 'roaming') }, 'win32')).toEqual(['devin']);

      mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
      mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
      expect(detected()).toEqual(['antigravity', 'devin', 'pi']);
      expect(detected({ PI_CODING_AGENT_DIR: join(home, 'missing') })).toEqual([
        'antigravity',
        'devin',
      ]);
      expect(detected({ PI_CODING_AGENT_DIR: '~/.pi/agent' })).toContain('pi');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('defaults to installed CLI types only when a subset is available', () => {
    const result = resolveCliTypesSelection({
      requestedCliTypes: undefined,
      availability: {
        kimi: false,
        grok: false,
        claude: '1.0.0',
        codex: false,
        deepseek: false,
        antigravity: false,
        devin: false,
        pi: false,
      },
    });

    expect(result).toEqual({
      configuredCliTypes: ['claude'],
      cliTypes: ['claude'],
      missing: [],
      invalid: [],
      isDefaultSelection: true,
    });
  });

  it('keeps available requested CLI types and skips missing ones, including deepseek', () => {
    const result = resolveCliTypesSelection({
      requestedCliTypes: ['codex', 'claude', 'deepseek'],
      availability: {
        kimi: false,
        grok: false,
        claude: '1.0.0',
        codex: false,
        deepseek: 'configured',
        antigravity: false,
        devin: false,
        pi: false,
      },
    });

    expect(result).toEqual({
      configuredCliTypes: ['codex', 'claude', 'deepseek'],
      cliTypes: ['claude', 'deepseek'],
      missing: ['codex'],
      invalid: [],
      isDefaultSelection: false,
    });
  });

  it('creates no builtin defaults when no local CLI is installed', () => {
    const result = resolveCliTypesSelection({
      requestedCliTypes: undefined,
      availability: {
        kimi: false,
        grok: false,
        claude: false,
        codex: false,
        deepseek: false,
        antigravity: false,
        devin: false,
        pi: false,
      },
    });

    expect(result).toEqual({
      configuredCliTypes: [],
      cliTypes: [],
      missing: [],
      invalid: [],
      isDefaultSelection: true,
    });
  });
});

describe('start shutdown controller', () => {
  it('reports a failed application cleanup as a failed exit after telemetry flush', async () => {
    const exits: number[] = [];
    let flushed = false;
    const controller = createStartShutdownController({
      signals: [],
      logger: createTestLogger(),
      shutdown: async () => {
        throw new Error('owned shell still alive');
      },
      flushTelemetry: async () => {
        flushed = true;
      },
      exit: (code) => {
        expect(flushed).toBe(true);
        exits.push(code);
      },
    });
    await controller.shutdown();
    expect(exits).toEqual([1]);
  });

  it('preserves explicit lifecycle exit code after graceful shutdown', async () => {
    const logger = createTestLogger();
    const exits: number[] = [];

    const controller = createStartShutdownController({
      signals: ['SIGINT'],
      logger,
      shutdown: async () => {},
      flushTelemetry: async () => {},
      exit: (code) => {
        exits.push(code);
      },
      timeoutMs: 1_000,
    });

    await controller.shutdown({ exitCode: 43, reason: 'machine upgrade requested' });

    expect(exits).toEqual([43]);
    expect(logger.info).toHaveBeenCalledWith(
      '\nShutting down gracefully (machine upgrade requested)...'
    );
  });

  it('forces exit on a repeated signal while shutdown is still pending', async () => {
    const logger = createTestLogger();
    const exits: number[] = [];
    const cleanup = createDeferred();

    const controller = createStartShutdownController({
      signals: ['SIGINT'],
      logger,
      shutdown: () => cleanup.promise,
      flushTelemetry: async () => {},
      exit: (code) => {
        exits.push(code);
      },
      timeoutMs: 1_000,
    });

    const firstShutdown = controller.shutdown('SIGINT');
    await Promise.resolve();

    await controller.shutdown('SIGINT');

    expect(exits).toEqual([130]);
    expect(logger.warn).toHaveBeenCalledWith(
      'Received SIGINT while shutdown is still in progress; forcing exit...'
    );

    cleanup.resolve();
    await firstShutdown;

    expect(exits).toEqual([130]);
  });

  it.each(['cleanup', 'telemetry'])('bounds shutdown (%s)', async (stage) => {
    vi.useFakeTimers();

    const logger = createTestLogger();
    const exits: number[] = [];
    const cleanup = createDeferred();

    const controller = createStartShutdownController({
      signals: ['SIGINT'],
      logger,
      shutdown: () => (stage === 'cleanup' ? cleanup.promise : Promise.resolve()),
      flushTelemetry: () => (stage === 'telemetry' ? cleanup.promise : Promise.resolve()),
      exit: (code) => {
        exits.push(code);
      },
    });

    const shutdownPromise = controller.shutdown('SIGINT');
    await vi.advanceTimersByTimeAsync(6_999);
    expect(exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(exits).toEqual([130]);
    expect(logger.warn).toHaveBeenCalledWith(
      'Graceful shutdown did not finish within 7000ms; forcing exit...'
    );

    cleanup.resolve();
    await shutdownPromise;

    expect(exits).toEqual([130]);
  });

  it('exits 0 on graceful SIGTERM while preserving SIGINT and forced SIGTERM exit codes', async () => {
    const exits: number[] = [];
    const controller = createStartShutdownController({
      signals: ['SIGTERM', 'SIGINT'],
      logger: createTestLogger(),
      shutdown: async () => {},
      flushTelemetry: async () => {},
      exit: (code) => {
        exits.push(code);
      },
    });

    await controller.shutdown('SIGTERM');
    expect(exits).toEqual([0]);

    const repeatedExits: number[] = [];
    const repeatedCleanup = createDeferred();
    const repeatedController = createStartShutdownController({
      signals: ['SIGTERM'],
      logger: createTestLogger(),
      shutdown: () => repeatedCleanup.promise,
      flushTelemetry: async () => {},
      exit: (code) => {
        repeatedExits.push(code);
      },
    });
    const firstSigterm = repeatedController.shutdown('SIGTERM');
    await Promise.resolve();
    await repeatedController.shutdown('SIGTERM');
    expect(repeatedExits).toEqual([143]);
    repeatedCleanup.resolve();
    await firstSigterm;

    const failedExits: number[] = [];
    const failedController = createStartShutdownController({
      signals: ['SIGTERM'],
      logger: createTestLogger(),
      shutdown: async () => {
        throw new Error('cleanup boom');
      },
      flushTelemetry: async () => {},
      exit: (code) => {
        failedExits.push(code);
      },
    });
    await failedController.shutdown('SIGTERM');
    expect(failedExits).toEqual([1]);

    const sigintExits: number[] = [];
    const sigintController = createStartShutdownController({
      signals: ['SIGINT'],
      logger: createTestLogger(),
      shutdown: async () => {},
      flushTelemetry: async () => {},
      exit: (code) => {
        sigintExits.push(code);
      },
    });

    await sigintController.shutdown({ signal: 'SIGINT' });
    expect(sigintExits).toEqual([130]);

    const ipcExits: number[] = [];
    const ipcController = createStartShutdownController({
      signals: ['SIGTERM'],
      logger: createTestLogger(),
      shutdown: async () => {},
      flushTelemetry: async () => {},
      exit: (code) => {
        ipcExits.push(code);
      },
    });

    await ipcController.shutdown({ reason: 'supervisor shutdown' });
    expect(ipcExits).toEqual([0]);
  });
});

describe('Loro memory restart at the process boundary', () => {
  afterEach(() => {
    resetMachineTurnAdmissionForTests();
  });

  const issues: Array<{ code: string; severity: string }> = [];
  const runtimeState = {
    upsertIssue: (issue: { code: string; severity: string }) => void issues.push(issue),
  };

  it('a waiting-for-idle upgrade joins the memory restart instead of forcing exit mid-cleanup', async () => {
    const logger = createTestLogger();
    const exits: number[] = [];
    const cleanup = createDeferred();
    let cleanupFinished = false;
    const controller = createStartShutdownController({
      signals: [],
      logger,
      shutdown: async () => {
        await cleanup.promise;
        // Where `lody/managed-drained` is sent; a forced exit never reaches it.
        cleanupFinished = true;
      },
      flushTelemetry: async () => {},
      exit: (code) => void exits.push(code),
      timeoutMs: 60_000,
    });
    const turn = reserveMachineTurn();
    const restart = handleLoroMemoryRestart({ detail: 'linear memory past its ceiling' }, 60_000, {
      supervised: true,
      logger,
      runtimeState,
      shutdown: (request) => controller.shutdown(request),
      drainTurns: drainMachineTurnsForRestart,
      activeTurnCount: activeMachineTurnCount,
    });

    // The last turn finishes; the waiting-for-idle upgrade then finds the machine idle too.
    turn?.();
    for (let step = 0; step < 10 && vi.mocked(logger.info).mock.calls.length === 0; step++) {
      await Promise.resolve();
    }
    expect(logger.info).toHaveBeenCalledWith(
      '\nShutting down gracefully (Loro WebAssembly memory)...'
    );
    expect(pauseMachineTurnsIfIdle()).toBe(true);
    const upgrade = controller.shutdown({ exitCode: 43, reason: 'machine upgrade requested' });
    await Promise.resolve();
    expect(exits).toEqual([]);

    cleanup.resolve();
    await Promise.all([restart, upgrade]);
    expect(cleanupFinished).toBe(true);
    expect(exits).toEqual([43]);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('forcing exit'));
  });

  it('an upgrade joining during the telemetry flush still exits once with its code', async () => {
    const exits: number[] = [];
    const telemetry = createDeferred();
    let flushStarted = false;
    const controller = createStartShutdownController({
      signals: [],
      logger: createTestLogger(),
      shutdown: async () => {},
      flushTelemetry: async () => {
        flushStarted = true;
        await telemetry.promise;
      },
      exit: (code) => void exits.push(code),
      timeoutMs: 60_000,
    });

    const restart = controller.shutdown({ exitCode: 1, reason: 'Loro WebAssembly memory' });
    for (let step = 0; step < 10 && !flushStarted; step++) await Promise.resolve();
    expect(flushStarted).toBe(true);
    const upgrade = controller.shutdown({ exitCode: 43, reason: 'machine upgrade requested' });
    telemetry.resolve();
    await Promise.all([restart, upgrade]);

    expect(exits).toEqual([43]);
  });

  it('keeps an unsupervised foreground process running and admitting turns', async () => {
    issues.length = 0;
    const logger = createTestLogger();
    const shutdown = vi.fn(async () => {});

    await handleLoroMemoryRestart({ detail: 'linear memory past its ceiling' }, 60_000, {
      supervised: false,
      logger,
      runtimeState,
      shutdown,
      drainTurns: drainMachineTurnsForRestart,
      activeTurnCount: activeMachineTurnCount,
    });

    expect(shutdown).not.toHaveBeenCalled();
    const turn = reserveMachineTurn();
    expect(turn).not.toBeNull();
    turn?.();
    expect(issues).toEqual([
      expect.objectContaining({ code: 'loro_wasm_memory_degraded', severity: 'warning' }),
    ]);
  });
});
