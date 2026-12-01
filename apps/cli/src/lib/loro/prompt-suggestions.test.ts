import { readPromptSuggestion } from '@lody/shared/prompt-suggestions';
import { describe, expect, it, vi } from 'vitest';
import { EphemeralStore } from 'loro-crdt';
import { type WorkspaceId } from '@lody/shared';

const harness = vi.hoisted(() => ({
  transports: [] as Array<{
    options: Record<string, unknown>;
    updates: Uint8Array[];
    receive: (updates: Uint8Array[]) => void;
    unsubscribed: boolean;
  }>,
  joinHandler: null as
    | null
    | ((
        attempt: number,
        options: { onStatusChange: (status: string) => void },
        defaultJoin: () => { ok: true; value: { unsubscribe: () => void } }
      ) => Promise<
        | { ok: true; value: { unsubscribe: () => void } }
        | { ok: false; error: { code: string; message: string } }
      >),
  disposeGate: null as null | Promise<void>,
}));
vi.mock('@loro-dev/streams-crdt/loro', async (original) => ({
  ...(await original<typeof import('@loro-dev/streams-crdt/loro')>()),
  EphemeralStreamCrdt: class {
    private unsubscribe: (() => void) | null = null;
    private readonly updates: Uint8Array[] = [];
    private joinAttempt = 0;
    private readonly record: {
      options: Record<string, unknown>;
      updates: Uint8Array[];
      receive: (updates: Uint8Array[]) => void;
      unsubscribed: boolean;
    };
    constructor(
      private readonly options: {
        webSocket?: unknown;
        adaptor: {
          applyRemoteUpdates: (updates: Uint8Array[]) => void;
          subscribeLocalUpdates: (listener: (update: Uint8Array) => void) => () => void;
        };
      }
    ) {
      this.record = {
        options,
        updates: this.updates,
        receive: options.adaptor.applyRemoteUpdates,
        unsubscribed: false,
      };
      harness.transports.push(this.record);
    }
    async join(options: { onStatusChange: (status: string) => void }) {
      const attempt = ++this.joinAttempt;
      const defaultJoin = () => {
        this.unsubscribe = this.options.adaptor.subscribeLocalUpdates((update) =>
          this.updates.push(update)
        );
        options.onStatusChange('joined');
        return {
          ok: true as const,
          value: {
            unsubscribe: () => {
              this.record.unsubscribed = true;
              this.unsubscribe?.();
            },
          },
        };
      };
      if (harness.joinHandler) {
        return await harness.joinHandler(attempt, options, defaultJoin);
      }
      return defaultJoin();
    }
    async close() {
      this.unsubscribe?.();
    }
    async disposeLegacy() {
      if (harness.disposeGate) await harness.disposeGate;
      this.unsubscribe?.();
    }
  },
}));
import { CliPromptSuggestions } from './prompt-suggestions';
import { CliMachineMonitorRuntime } from './machine-monitor';

describe('workspace suggestion publisher', () => {
  it('reconciles offline values on attachment and keeps remote text out of the local snapshot', async () => {
    const publisher = new CliPromptSuggestions(
      'workspace' as WorkspaceId,
      { warn: () => {} } as never
    );
    const remote = new EphemeralStore(86_400_000);
    const decode = new EphemeralStore(86_400_000);
    try {
      publisher.state.publish('local', {
        sessionId: 'session',
        result: { type: 'completed', text: 'offline hint' },
      });
      publisher.attachStreams({ streamsBaseUrl: 'https://example.test', auth: async () => 'test' });
      const transport = harness.transports.at(-1)!;
      for (const update of transport.updates) decode.apply(update);
      expect(readPromptSuggestion(decode.getAllStates(), 'local', 'session')).toBe('offline hint');
      remote.set('remote:other', {
        machineId: 'remote',
        sessionId: 'other',
        result: { type: 'completed', text: 'foreign' },
      });
      transport.receive([remote.encodeAll()]);
      expect(
        readPromptSuggestion(publisher.state.store.getAllStates(), 'remote', 'other')
      ).toBeNull();
      await publisher.detachStreams();
      publisher.state.publish('local', {
        sessionId: 'session',
        result: { type: 'completed', text: 'later' },
      });
      decode.apply(publisher.state.encode());
      expect(readPromptSuggestion(decode.getAllStates(), 'local', 'session')).toBe('later');
    } finally {
      await publisher.stop();
      remote.destroy();
      decode.destroy();
    }
  });

  it('shares the workspace gateway WebSocket options for prompt suggestions and machine monitor when enabled', async () => {
    const publisher = new CliPromptSuggestions(
      'workspace-ws' as WorkspaceId,
      { warn: () => {} } as never
    );
    const monitor = new CliMachineMonitorRuntime({
      workspaceId: 'workspace-ws' as WorkspaceId,
      logger: { warn: () => {}, debug: () => {} } as never,
    });
    try {
      const sharedWsAuth = vi.fn(async () => 'shared-ws-token');
      publisher.attachStreams({
        streamsBaseUrl: 'https://streams.example.test',
        auth: async () => 'test',
        webSocketEnabled: true,
        webSocketAuth: sharedWsAuth,
      });
      const suggestionTransport = harness.transports.at(-1)!;
      expect(suggestionTransport.options.webSocket).toEqual({
        enabled: true,
        url: 'https://streams.example.test',
        authPoolKey: 'workspace-ws',
        auth: sharedWsAuth,
      });

      monitor.attachStreams({
        streamsBaseUrl: 'https://streams.example.test',
        auth: async () => 'test',
        webSocketEnabled: true,
        webSocketAuth: sharedWsAuth,
      });
      const monitorTransport = harness.transports.at(-1)!;
      expect(monitorTransport.options.webSocket).toEqual({
        enabled: true,
        url: 'https://streams.example.test',
        authPoolKey: 'workspace-ws',
        auth: sharedWsAuth,
      });
    } finally {
      await publisher.stop();
      await monitor.stop();
    }
  });

  it('retries failed initial join with backoff, warns once per failure streak, and publishes after recovery', async () => {
    vi.useFakeTimers();
    const warnings: string[] = [];
    const decode = new EphemeralStore(86_400_000);
    harness.joinHandler = async (attempt, _options, defaultJoin) => {
      if (attempt <= 2) {
        return { ok: false, error: { code: 'unauthorized', message: '401' } };
      }
      return defaultJoin();
    };
    const publisher = new CliPromptSuggestions(
      'workspace-retry' as WorkspaceId,
      {
        warn: (message: string) => warnings.push(message),
      } as never,
      () => 0.5
    );
    try {
      publisher.state.publish('machine-1', {
        sessionId: 'sess-1',
        result: { type: 'completed', text: 'after recovery' },
      });
      publisher.attachStreams({
        streamsBaseUrl: 'https://streams.example.test',
        auth: async () => 'test',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(warnings).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(warnings).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(2_000);
      const transport = harness.transports.at(-1)!;
      for (const update of transport.updates) decode.apply(update);
      expect(readPromptSuggestion(decode.getAllStates(), 'machine-1', 'sess-1')).toBe(
        'after recovery'
      );

      await publisher.detachStreams();
      expect(transport.unsubscribed).toBe(true);
    } finally {
      harness.joinHandler = null;
      await publisher.stop();
      decode.destroy();
      vi.useRealTimers();
    }
  });

  it('attaches the latest options queued while a previous detach is still closing', async () => {
    let releaseDispose!: () => void;
    harness.disposeGate = new Promise<void>((resolve) => {
      releaseDispose = resolve;
    });
    const publisher = new CliPromptSuggestions(
      'workspace-reattach' as WorkspaceId,
      { warn: () => {} } as never
    );
    try {
      publisher.attachStreams({
        streamsBaseUrl: 'https://old.example.test',
        auth: async () => 'old',
      });
      const firstCount = harness.transports.length;
      const detaching = publisher.detachStreams();

      // Re-attach arrives while disposeLegacy() is still in flight.
      publisher.attachStreams({
        streamsBaseUrl: 'https://new.example.test',
        auth: async () => 'new',
      });
      expect(harness.transports.length).toBe(firstCount);

      releaseDispose();
      await detaching;
      expect(harness.transports.length).toBe(firstCount + 1);
      expect(harness.transports.at(-1)?.options.streamUrl).toContain('https://new.example.test');
    } finally {
      harness.disposeGate = null;
      await publisher.stop();
    }
  });
});
