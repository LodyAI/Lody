// @vitest-environment jsdom
import type { StartupAssets } from '../src/router';
import type { SessionId } from '@lody/shared';
import React, { act, useState, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

const moduleGate = vi.hoisted(() => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve, mounted: false };
});
vi.mock('../src/components/main-layout', async () => {
  await moduleGate.promise;
  return {
    MainLayout: ({
      children,
      workspaceReady = true,
    }: {
      children: React.ReactNode;
      workspaceReady?: boolean;
    }) => {
      const [value, setValue] = useState(0);
      useEffect(() => {
        moduleGate.mounted = true;
      }, []);
      return (
        <button data-ready={workspaceReady} onClick={() => setValue(value + 1)}>
          {value}:{children}
        </button>
      );
    },
  };
});
import { PreloadedMainLayout, preloadMainLayout } from '../src/components/preloaded-main-layout';
import { lazyWorkspaceLayout } from '../src/components/startup-assets';
import { BootShellProvider } from '../src/components/boot-shell';
import { BOOT_SHELL_MARKUP } from '../src/lib/boot-shell';

const roots: ReturnType<typeof createRoot>[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  host.startup = undefined;
  vi.unstubAllGlobals();
});

it('prepares without mounting, renders ready code immediately, and retains cold layout state', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const coldContainer = document.createElement('div');
  coldContainer.innerHTML = BOOT_SHELL_MARKUP;
  const coldRoot = createRoot(coldContainer);
  roots.push(coldRoot);
  const tree = (label: string, workspaceReady = true) => (
    <BootShellProvider path="/acme/chat">
      <PreloadedMainLayout workspaceReady={workspaceReady}>{label}</PreloadedMainLayout>
    </BootShellProvider>
  );
  await act(async () => coldRoot.render(tree('cold', false)));
  const frame = coldContainer.querySelector('[data-lody-boot-shell]');
  expect(frame).not.toBeNull();
  expect(coldContainer.querySelector('button')).toBeNull();
  const loading = preloadMainLayout();
  expect(moduleGate.mounted).toBe(false);
  await act(async () => {
    moduleGate.resolve();
    await loading;
  });
  expect(coldContainer.querySelector('[data-lody-boot-shell]')).toBeNull();
  expect(coldContainer.querySelector('.lody-boot-shell')).toBe(frame);
  expect(frame?.hasAttribute('inert')).toBe(true);
  expect(coldContainer.querySelector('button')?.textContent).toBe('0:cold');
  expect(coldContainer.querySelector('button')?.getAttribute('data-ready')).toBe('false');
  await act(async () => coldContainer.querySelector('button')!.click());
  await act(async () => coldRoot.render(tree('updated')));
  expect(coldContainer.querySelector('button')?.textContent).toBe('1:updated');
  expect(coldContainer.querySelector('button')?.getAttribute('data-ready')).toBe('true');

  const warmContainer = document.createElement('div');
  const warmRoot = createRoot(warmContainer);
  roots.push(warmRoot);
  // A synchronous commit must contain the prepared content, without a fallback.
  act(() => warmRoot.render(tree('warm')));
  expect(warmContainer.querySelector('button')?.textContent).toBe('0:warm');
  expect(warmContainer.querySelector('[data-lody-boot-shell]')).toBeNull();
});

vi.mock('../src/components/sessions/session-detail', () => ({
  default: ({ sessionId }: { sessionId: string }) => <article>{sessionId}</article>,
}));

it('can commit the destination session synchronously after the desktop idle warm-up', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { getSessionDetailComponent, preloadSessionDetail } =
    await import('../src/components/session-detail-code');
  await preloadSessionDetail();
  const Detail = getSessionDetailComponent();
  const container = document.createElement('div');
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <React.Suspense fallback={null}>
        <Detail sessionId={'new-session' as SessionId} />
      </React.Suspense>
    )
  );
  expect(container.querySelector('article')?.textContent).toBe('new-session');
});

const warmup = vi.hoisted(() => ({
  pending: new Set<() => Promise<void>>(),
  visits: [] as string[],
  guard: () => {
    throw new Error('Route data must not run during code warm-up');
  },
}));
vi.mock('../src/lib/idle-task', () => ({
  scheduleIdleTask: (run: () => Promise<void>) => {
    warmup.pending.add(run);
    return () => warmup.pending.delete(run);
  },
}));
const host = vi.hoisted(() => ({ startup: undefined as StartupAssets | undefined }));
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({
    options: { context: { startupAssets: host.startup } },
    routesById: {
      schedule: {
        lazyFn: async () => {
          warmup.visits.push('schedule');
        },
        options: { beforeLoad: warmup.guard },
      },
      split: {
        options: {
          component: Object.assign(() => null, {
            preload: async () => {
              warmup.visits.push('split');
            },
          }),
          loader: warmup.guard,
        },
      },
    },
  }),
}));
vi.mock('../src/components/today/today-page', () => {
  throw new Error('offline');
});
vi.mock('../src/components/archive/archive-view', () => ({ ArchiveView: () => null }));
vi.mock('../src/lib/desktop-window', () => ({ isAuxiliaryWindow: () => false }));
vi.mock('../src/lib/electron', () => ({ isElectronRenderer: () => false }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../src/components/workspace-surface-code', () => ({
  workspaceSurfaceCode: ({ electron }: { electron: boolean }) => [
    async () => {
      warmup.visits.push(electron ? 'electron' : 'web');
    },
  ],
}));

it('warms Web route and surface code between idle turns, survives a failed chunk, and stops on unmount', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { WorkspaceCodeWarmup } = await import('../src/components/workspace-code-warmup');
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  await act(async () => root.render(<WorkspaceCodeWarmup />));
  expect(warmup.visits).toEqual([]);
  while (warmup.pending.size) {
    expect(warmup.pending.size).toBe(1);
    const task = [...warmup.pending][0]!;
    warmup.pending.delete(task);
    await task();
  }
  expect(warmup.visits).toEqual(['schedule', 'split', 'web']);
  await act(async () => root.render(null));
  await act(async () => root.render(<WorkspaceCodeWarmup />));
  expect(warmup.pending.size).toBe(1);
  await act(async () => root.render(null));
  expect(warmup.pending.size).toBe(0);
});

it('retiring a failed mobile layout cancels its recovery and preserves the replacement screen', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  roots.push(root);
  const pending = Promise.withResolvers<'failed'>();
  const owner = Promise.withResolvers<AbortSignal>();
  host.startup = {
    signal: new AbortController().signal,
    ready() {},
    async refreshAndReload() {},
    recover(_error, signal) {
      owner.resolve(signal);
      return pending.promise;
    },
  };
  const Layout = lazyWorkspaceLayout(async () => {
    throw new TypeError('Importing a module script failed.');
  });
  await act(async () =>
    root.render(
      <BootShellProvider path="/acme/chat">
        <React.Suspense fallback={null}>
          <Layout />
        </React.Suspense>
      </BootShellProvider>
    )
  );
  const signal = await owner.promise;
  expect(signal.aborted).toBe(false);
  expect(container.querySelector('[data-lody-boot-shell]')).not.toBeNull();
  await act(async () => root.render(<input defaultValue="draft" />));
  expect(signal.aborted).toBe(true);
  await act(async () => pending.resolve('failed'));
  expect(container.querySelector('input')?.value).toBe('draft');
  expect(container.querySelector('[data-lody-boot-shell]')).toBeNull();
});

it('peeks preloaded route components synchronously and warms settings/pinned column before heavy document viewers', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { loadArchiveView, peekArchiveView } = await import('../src/lib/workspace-route-code');
  await loadArchiveView();
  const ArchiveView = peekArchiveView();
  expect(ArchiveView).toBeTypeOf('function');

  const container = document.createElement('div');
  const root = createRoot(container);
  roots.push(root);
  let fellBack = false;
  function FallbackProbe() {
    fellBack = true;
    return null;
  }
  const Resolved = ArchiveView!;
  act(() =>
    root.render(
      <React.Suspense fallback={<FallbackProbe />}>
        <Resolved />
      </React.Suspense>
    )
  );
  expect(fellBack).toBe(false);

  const actualSurface = await vi.importActual<
    typeof import('../src/components/workspace-surface-code')
  >('../src/components/workspace-surface-code');
  const {
    loadGeneralSettingsComponent,
    loadMachineAgentSettings,
    loadMcpSetting,
    loadSettingsModal,
  } = await import('../src/components/settings/settings-code');
  const { preloadTodayPinnedColumn } =
    await import('../src/components/today/today-pinned-column-code');
  const loaders = [...actualSurface.workspaceSurfaceCode({ mobile: false, electron: false })];
  expect(loaders[0]).toBe(loadSettingsModal);
  expect(loaders[1]).toBe(preloadTodayPinnedColumn);
  // Route warm-up imports the same files, but only a panel's own loader makes it peekable.
  const mobileLoaders = [...actualSurface.workspaceSurfaceCode({ mobile: true, electron: false })];
  for (const load of [loadGeneralSettingsComponent, loadMcpSetting, loadMachineAgentSettings]) {
    expect(loaders).toContain(load);
    expect(mobileLoaders).not.toContain(load);
  }
});
