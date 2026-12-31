// @vitest-environment jsdom

import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { getDefaultStore } from 'jotai';
import type {
  MachineLifecycleCapability,
  AgentConfigId,
  AgentConfigMeta,
  MachineId,
} from '@lody/shared';
import {
  MachineBatchUpdateDialog,
  type BatchUpdateMachine,
} from '../src/components/settings/machine-batch-update-dialog';
import { developerModeEnabledAtom, rustDaemonBetaEnabledAtom } from '../src/atoms/settings';
import { initI18n } from '../src/i18n';
import { MachineConnectedResources } from '../src/components/settings/my-machine-connected-resources';

describe('machine-batch-update-dialog', () => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;

  const daemon: MachineLifecycleCapability = {
    launchMode: 'daemon',
    canRemoteRestart: true,
    canRemoteUpgrade: true,
  };
  const studio = (isOnline: boolean, running = 1): BatchUpdateMachine => ({
    id: 'studio',
    name: 'Studio',
    isOwn: true,
    isOnline,
    cliVersion: '1.0.0',
    supportsManagedUpdates: true,
    runningSessionCount: running,
  });

  const flush = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  const button = (text: string) =>
    [...document.body.querySelectorAll('button')].find((candidate) =>
      candidate.textContent?.includes(text)
    );

  describe('update-all dialog keeps per-machine progress for the whole run', () => {
    let root: Root;
    let container: HTMLDivElement;
    beforeEach(async () => {
      await initI18n('en');
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    });
    afterEach(async () => {
      vi.useRealTimers();
      await act(async () => root.unmount());
      container.remove();
    });

    const render = async (props: {
      open: boolean;
      machines: BatchUpdateMachine[];
      probe: (id: string) => Promise<{
        lifecycle: MachineLifecycleCapability;
        intelMac?: boolean;
      }>;
      latestByChannel?: Partial<Record<'stable' | 'nightly', string>> | null;
      requestUpgrade?: (id: string) => Promise<void>;
    }) => {
      await act(async () => {
        root.render(
          createElement(MachineBatchUpdateDialog, {
            onOpenChange: () => {},
            latestByChannel: { stable: '1.1.0' },
            requestUpgrade: async () => {},
            ...props,
          })
        );
      });
      await flush();
    };

    it('shows a status loading indicator with label while probing and before channel versions arrive', async () => {
      const deferred = Promise.withResolvers<{ lifecycle: MachineLifecycleCapability }>();
      await render({
        open: true,
        machines: [studio(true)],
        latestByChannel: null,
        probe: () => deferred.promise,
      });

      const statuses = document.body.querySelectorAll('[role="status"]');
      expect(statuses).toHaveLength(1);
      expect(statuses[0]?.textContent).toContain('Loading');
      expect(button('Update 0 machines')?.disabled).toBe(true);

      await act(async () => deferred.resolve({ lifecycle: daemon }));
      await flush();
      expect(document.body.querySelector('[role="status"]')?.textContent).toContain('Loading');
      expect(button('Update 0 machines')?.disabled).toBe(true);

      await render({
        open: true,
        machines: [studio(true)],
        latestByChannel: { stable: '1.1.0' },
        probe: () => deferred.promise,
      });

      expect(document.body.querySelector('[data-machine-id="studio"]')).not.toBeNull();
      expect(document.body.textContent).toContain('v1.0.0 → v1.1.0');
    });

    it('a machine going offline and new parent callbacks mid-run do not reset the dialog', async () => {
      await render({
        open: true,
        machines: [studio(true)],
        probe: async () => ({ lifecycle: daemon }),
      });
      await act(async () => button('Update 1 machines')?.click());
      await flush();
      expect(document.body.textContent).toContain('Waiting until no conversation is running');

      // The forced/idle switch takes the machine offline and cancels its sessions:
      // the parent rebuilds both the machine list and the probe callback.
      await render({
        open: true,
        machines: [studio(false, 0)],
        probe: async () => ({ lifecycle: daemon }),
      });
      expect(document.body.textContent).toContain('Restarting on the new version');
      expect(button('Update 1 machines')).toBeUndefined();
    });

    it('tells an existing machine to reinstall the standard daemon even with the Rust switch on', async () => {
      const store = getDefaultStore();
      try {
        store.set(developerModeEnabledAtom, true);
        store.set(rustDaemonBetaEnabledAtom, true);
        // A daemon without managed updates is reinstalled, not updated. `--runtime rust` would
        // install a second daemon beside its service on the same data directory.
        await render({
          open: true,
          machines: [{ ...studio(true), supportsManagedUpdates: false }],
          probe: async () => ({ lifecycle: daemon }),
        });
        const text = document.body.textContent ?? '';
        expect(text).toContain('curl -fsSL');
        expect(text).not.toContain('--runtime');
      } finally {
        store.set(developerModeEnabledAtom, false);
        store.set(rustDaemonBetaEnabledAtom, false);
      }
    });

    it('never sends an update to an Intel Mac and says why, while other machines still update', async () => {
      const requested: string[] = [];
      await render({
        open: true,
        machines: [studio(true), { ...studio(true, 0), id: 'intel', name: 'Old Mac' }],
        probe: async (id) => ({ lifecycle: daemon, intelMac: id === 'intel' }),
        requestUpgrade: async (id) => {
          requested.push(id);
        },
      });
      const row = document.body.querySelector('[data-machine-id="intel"]');
      expect(row?.textContent).toContain('new versions require Apple silicon');
      expect(row?.textContent).not.toContain('v1.1.0');
      await act(async () => button('Update 1 machines')?.click());
      await flush();
      expect(requested).toEqual(['studio']);
    });

    it('closing the dialog stops polling machines', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const probe = vi.fn(async () => ({ lifecycle: daemon }));
      await render({ open: true, machines: [studio(true)], probe });
      await act(async () => button('Update 1 machines')?.click());
      await flush();
      const beforeTick = probe.mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(3_000);
      });
      // While open, the accepted machine's update record is polled.
      expect(probe.mock.calls.length).toBeGreaterThan(beforeTick);
      await render({ open: false, machines: [studio(true)], probe });
      const calls = probe.mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      expect(probe.mock.calls.length).toBe(calls);
    });
    it('a machine that went offline before its request was accepted still times out', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      let accept: () => void = () => {};
      const requestUpgrade = () => new Promise<void>((resolve) => (accept = resolve));
      const probe = async () => ({ lifecycle: daemon });
      await render({ open: true, machines: [studio(true)], probe, requestUpgrade });
      await act(async () => button('Update 1 machines')?.click());
      await render({ open: true, machines: [studio(false, 0)], probe, requestUpgrade });
      await act(async () => accept());
      await flush();
      await act(async () => {
        vi.advanceTimersByTime(5 * 60_000 + 3_000);
      });
      expect(document.body.textContent).toContain('Not back online after 5 minutes');
    });
    it('a status read that fails on a cloud outage is retried until the machine answers', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let outage = true;
      const probe = vi.fn(async () => {
        if (outage) throw new Error('HTTP 503 cluster_not_ready');
        return { lifecycle: daemon };
      });
      await render({ open: true, machines: [studio(true)], probe });
      expect(document.body.textContent).toContain(
        "Couldn't reach this machine through Lody's cloud; retrying…"
      );
      expect(document.body.textContent).not.toContain('Could not read whether');
      expect(button('Update 1 machines')).toBeUndefined();

      outage = false;
      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      await flush();
      expect(document.body.textContent).toContain('v1.0.0 → v1.1.0');
      expect(button('Update 1 machines')?.disabled).toBe(false);
    });

    it('after the retries run out the row names the failure and offers a manual retry', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let outage = true;
      const probe = vi.fn(async () => {
        if (outage) throw new Error('HTTP 503 cluster_not_ready');
        return { lifecycle: daemon };
      });
      await render({ open: true, machines: [studio(true)], probe });
      for (const delay of [5_000, 15_000, 30_000]) {
        await act(async () => {
          vi.advanceTimersByTime(delay);
        });
        await flush();
      }
      expect(document.body.textContent).toContain(
        "Couldn't reach this machine through Lody's cloud. Try again in a moment."
      );
      expect(document.body.textContent).toContain('HTTP 503 cluster_not_ready');
      const attempts = probe.mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(120_000);
      });
      expect(probe.mock.calls.length).toBe(attempts);

      outage = false;
      await act(async () => button('Retry')?.click());
      await flush();
      expect(document.body.textContent).toContain('v1.0.0 → v1.1.0');
    });

    it('closing and reopening the dialog during a run keeps each machine’s progress', async () => {
      const probe = async () => ({ lifecycle: daemon });
      await render({ open: true, machines: [studio(true)], probe });
      await act(async () => button('Update 1 machines')?.click());
      await flush();
      expect(document.body.textContent).toContain('Waiting until no conversation is running');
      await render({ open: false, machines: [studio(true)], probe });
      await render({ open: true, machines: [studio(true)], probe });
      expect(document.body.textContent).toContain('Waiting until no conversation is running');
      expect(button('Update 1 machines')).toBeUndefined();
    });
  });
});

describe('machine-connected-resources', () => {
  const machineId = 'machine-shared' as MachineId;
  const configs: AgentConfigMeta[] = [
    {
      id: 'config-codex' as AgentConfigId,
      machineId,
      name: 'Codex',
      description: undefined,
      cliType: 'builtin',
      agentType: 'codex',
      env: {},
    },
  ];

  describe('MachineConnectedResources read-only inventory', () => {
    let root: Root | undefined;
    let container: HTMLDivElement | undefined;

    beforeEach(async () => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      await initI18n('en');
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    });

    afterEach(() => {
      if (root) act(() => root?.unmount());
      root = undefined;
      container?.remove();
      container = undefined;
      document.body.innerHTML = '';
    });

    it('shows shared machine metadata to teammates without owner controls', async () => {
      await act(async () => {
        root?.render(
          <MachineConnectedResources
            machineId={machineId}
            configs={configs}
            preloadedProjects={[
              {
                key: 'machine-shared:project-lody',
                name: 'lody',
                rootPath: '/Users/zixuan/Code/lody',
                sharedWithTeam: true,
              },
            ]}
            projectsLoading={false}
            readOnly
            onManageAgents={vi.fn()}
          />
        );
      });

      expect(container?.textContent).toContain('lody');
      expect(container?.textContent).toContain('Codex');
      expect(container?.querySelector('[role="switch"]')).toBeNull();
      expect(container?.textContent).not.toContain('Manage in Agents');
    });
  });
});
