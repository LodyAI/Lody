import type { Meta, StoryObj } from '@storybook/react';
import { fn } from 'storybook/test';
import { PluginInspector, type PluginInspection } from '@/components/settings/plugin-inspector';
import { pluginManifestSchema } from '@lody/shared/plugins/manifest-schema';

const manifest = pluginManifestSchema.parse({
  id: 'workflow-monitor',
  sdk: '^1.0.0',
  version: '1.0.0',
  title: 'Workflow Monitor',
  machine: 'internal',
  permissions: ['sessions.write', 'workflow.autonomous'],
  config: {
    apiKey: {
      type: 'secret',
      label: 'Webhook Secret',
      scope: 'machine',
      required: true,
    },
    endpoint: {
      type: 'string',
      label: 'Endpoint URL',
      scope: 'both',
      required: true,
    },
  },
});

const baseInspection: PluginInspection = {
  manifest,
  lifecycle: 'Running',
  phase: 'running',
  registrations: ['query: workflow.status', 'event: session.turn.completed'],
  pendingWork: [],
  diagnostics: [],
  logs: [
    '2026-12-05T10:00:00.000Z [start] Starting generation #1',
    '2026-12-05T10:00:00.012Z [start] Generation #1 running (2 registration(s))',
  ],
  preferences: { endpoint: 'https://hooks.example.test' },
  configured: ['apiKey', 'endpoint'],
};

const meta: Meta<typeof PluginInspector> = {
  title: 'Settings/PluginInspector',
  component: PluginInspector,
  args: {
    inspection: baseInspection,
    canControl: true,
    perform: fn(async () => {}),
  },
};

export default meta;
type Story = StoryObj<typeof PluginInspector>;

export const Running: Story = {};

export const PendingConfiguration: Story = {
  args: {
    inspection: {
      ...baseInspection,
      lifecycle: 'PendingConfiguration',
      phase: 'pending_configuration',
      registrations: [],
      configured: [],
      preferences: {},
      restartBlocker: {
        code: 'missing_configuration',
        missingFields: ['apiKey', 'endpoint'],
      },
      recoveryActions: ['configure', 'disable'],
      diagnostics: ['Missing required configuration: apiKey, endpoint.'],
      logs: ['2026-12-05T10:01:00.000Z [configuration] Missing required configuration: endpoint'],
    },
  },
};

export const StartFailed: Story = {
  args: {
    inspection: {
      ...baseInspection,
      lifecycle: 'Faulted',
      phase: 'start_failed',
      registrations: [],
      lastError: {
        stage: 'start',
        message: 'Schema migration version 3 unsupported',
        at: '2026-12-05T10:02:00.000Z',
      },
      recoveryActions: ['configure', 'reload', 'disable'],
      diagnostics: ['[start] Schema migration version 3 unsupported'],
      logs: [
        '2026-12-05T10:02:00.000Z [start] Starting generation #2',
        '2026-12-05T10:02:00.015Z [start] Startup failed for generation #2: Schema migration version 3 unsupported',
        '2026-12-05T10:02:00.016Z [stop] Generation #2 stopped',
      ],
    },
  },
};

export const DrainingPendingWork: Story = {
  args: {
    inspection: {
      ...baseInspection,
      lifecycle: 'Stopping',
      phase: 'draining',
      pendingWork: ['event: session.turn.completed', 'tool: review'],
      restartBlocker: { code: 'pending_work' },
      recoveryActions: ['wait_pending_work', 'restart_daemon'],
      diagnostics: [
        'Draining unfinished work (event: session.turn.completed, tool: review); authority is revoked and replacement waits for completion.',
      ],
      logs: [
        '2026-12-05T10:03:00.000Z [stop] Stopping generation #1 (draining: event: session.turn.completed, tool: review)',
        '2026-12-05T10:03:02.000Z [stop] Shutdown wait timed out; generation #1 remains fenced (draining: event: session.turn.completed, tool: review)',
      ],
    },
  },
};

export const ClosingStuck: Story = {
  args: {
    inspection: {
      ...baseInspection,
      lifecycle: 'Stopping',
      phase: 'closing',
      pendingWork: ['cleanup'],
      restartBlocker: { code: 'closing' },
      recoveryActions: ['wait_cleanup', 'restart_daemon'],
      diagnostics: ['Cleanup in progress (cleanup); replacement waits for cleanup to finish.'],
      logs: [
        '2026-12-05T10:04:00.000Z [stop] Stopping generation #1',
        '2026-12-05T10:04:02.000Z [stop] Shutdown wait timed out; generation #1 remains fenced (closing: cleanup)',
      ],
    },
  },
};

export const CleanupFailedRetryable: Story = {
  args: {
    inspection: {
      ...baseInspection,
      lifecycle: 'Faulted',
      phase: 'cleanup_failed',
      pendingWork: [],
      lastError: {
        stage: 'cleanup',
        message: 'SQLite checkpoint handle busy',
        at: '2026-12-05T10:05:00.050Z',
      },
      restartBlocker: { code: 'cleanup_failed' },
      recoveryActions: ['reload', 'disable', 'restart_daemon'],
      diagnostics: [
        'Cleanup failed; generation remains fenced until cleanup retry succeeds.',
        '[cleanup] SQLite checkpoint handle busy',
      ],
      logs: [
        '2026-12-05T10:05:00.000Z [stop] Stopping generation #1',
        '2026-12-05T10:05:00.050Z [cleanup] Cleanup failed for generation #1: SQLite checkpoint handle busy',
      ],
    },
  },
};

export const RetiredCleanupFailed: Story = {
  args: {
    inspection: {
      ...baseInspection,
      lifecycle: 'Faulted',
      phase: 'cleanup_failed',
      pendingWork: [],
      lastError: {
        stage: 'cleanup',
        message: 'Socket release rejected during host disposal',
        at: '2026-12-05T10:06:00.050Z',
      },
      restartBlocker: { code: 'retired_cleanup_failed' },
      recoveryActions: ['restart_daemon'],
      diagnostics: [
        'Cleanup failed in a retired host; generation remains fenced until daemon restart.',
        '[cleanup] Socket release rejected during host disposal',
      ],
      logs: [
        '2026-12-05T10:06:00.050Z [fence] Replacement blocked: previous generation cleanup failed in a retired host',
      ],
    },
  },
};
