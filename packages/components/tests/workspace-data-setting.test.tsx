// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toastManager } from '../src/lib/toast';
import {
  WorkspaceDataSetting,
  WorkspaceDataSettingContent,
  type WorkspaceBundleApi,
} from '../src/components/settings/workspace-data-setting';
import type { WorkspaceBundlePlan } from '@lody/shared/workspace-bundle-control';
import {
  recordBootRequestResult,
  resetBootRequestFailuresForTests,
} from '../src/lib/boot-request-failures';
import { WorkspaceRouteTargetProvider } from '../src/providers/workspace-route-target';
import { createTestI18n } from './test-i18n';
import { initI18n } from '../src/i18n';

const mocks = vi.hoisted(() => ({
  activeOrganization: null as { id: string; name: string; slug: string } | null,
  isLocal: false,
  switchOrganization: async (_id: string) => {},
  workspaceBundle: undefined as WorkspaceBundleApi | undefined,
}));

vi.mock('../src/hooks/useOrganization', () => ({
  useOrganization: () => ({
    activeOrganization: mocks.activeOrganization,
    role: 'owner',
    organizations: [
      { id: 'ws_a', slug: 'a' },
      { id: 'ws_b', slug: 'b' },
    ],
    switchOrganization: mocks.switchOrganization,
    refetchActiveOrganization: async () => {},
  }),
}));
vi.mock('../src/lib/app-composition', async (original) => ({
  ...(await original<typeof import('../src/lib/app-composition')>()),
  useIsLocalComposition: () => mocks.isLocal,
}));
vi.mock('../src/lib/electron-ipc-client', async (original) => ({
  ...(await original<typeof import('../src/lib/electron-ipc-client')>()),
  getIpcServices: () => ({ workspaceBundle: mocks.workspaceBundle }),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const plan: WorkspaceBundlePlan = {
  digest: 'd',
  sourceWorkspaceId: 'ws_a',
  targetWorkspaceId: 'ws_b',
  gaps: [{ id: 'session-r', kind: 'roost', reason: 'cannot read' }],
  rooms: [
    {
      id: 'session-1',
      kind: 'conversations',
      counted: true,
      action: 'merge',
      state: 'new',
      label: 'Fix login',
    },
    {
      id: 'session-2',
      kind: 'conversations',
      counted: true,
      action: 'merge',
      state: 'unchanged',
      label: 'Old chat',
    },
    {
      id: 'session-3',
      kind: 'conversations',
      counted: true,
      action: 'skip',
      reason: 'unrelated-same-id',
      label: 'Release notes',
    },
    {
      id: 'schedule-x',
      kind: 'schedules',
      counted: true,
      action: 'merge',
      state: 'merge',
      label: 'Daily digest',
    },
    { id: 'ws_a:sr', kind: 'schedules', counted: false, action: 'merge', state: 'merge' },
    { id: 'ws_a:wf:workspace', kind: 'catalog', counted: true, action: 'merge', state: 'merge' },
    { id: 'ws_a:mf:m1', kind: 'machines', counted: true, action: 'skip', reason: 'machine-room' },
    { id: 'meta', kind: 'other', counted: false, action: 'merge', state: 'merge' },
  ],
};

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function render(api: WorkspaceBundleApi, canManage = true, encrypted = false) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const i18n = createTestI18n({ keyLabels: true, exposeValues: true });
  act(() =>
    root!.render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(WorkspaceDataSettingContent, {
          workspaceId: 'ws_b',
          workspaceName: 'Team',
          canManage,
          encrypted,
          api,
        })
      )
    )
  );
}

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
async function click(id: string) {
  const element = byTestId(id);
  if (!element) throw new Error(`missing ${id}`);
  await act(async () => {
    element.click();
  });
}

function fakeApi(overrides: Partial<WorkspaceBundleApi> = {}): WorkspaceBundleApi {
  return {
    exportWorkspace: async () => ({
      status: 'done',
      summary: { file: '/home/u/Team.lodybundle', rooms: 5, blobs: 2, gaps: [], digest: 'd' },
    }),
    chooseImportFile: async () => ({ status: 'chosen', token: 'tok', fileName: 'in.lodybundle' }),
    previewImport: async () => ({ status: 'planned', plan }),
    importWorkspace: async () => ({
      status: 'done',
      outcome: { plan, result: { imported: 3, skipped: 1, resumed: 0 }, uploadPending: [] },
    }),
    ...overrides,
  };
}

describe('workspace data settings', () => {
  it('shows where the export was saved and what it contains', async () => {
    render(fakeApi());
    await click('workspace-bundle-export');
    const result = byTestId('workspace-bundle-export-result')?.textContent ?? '';
    expect(result).toContain('/home/u/Team.lodybundle');
    expect(result).toContain('5');
  });

  it('reviews the plan before importing and reports the result', async () => {
    render(fakeApi());
    await click('workspace-bundle-choose');
    const review = byTestId('workspace-bundle-review')?.textContent ?? '';
    expect(review).toContain('Release notes');
    expect(review).toContain('settings.workspaceData.kinds.conversations');
    expect(review).toContain('settings.workspaceData.skipReasons.unrelatedSameId');
    // People see names and plain reasons, never storage ids or internal row counts.
    for (const internal of ['session-3', 'ws_a:mf:m1', 'unrelated-same-id', 'review.metadata'])
      expect(review).not.toContain(internal);
    expect(byTestId('workspace-bundle-import-result')).toBeNull();
    await click('workspace-bundle-confirm');
    expect(byTestId('workspace-bundle-review')).toBeNull();
    expect(byTestId('workspace-bundle-import-result')?.textContent).toContain('3');
  });

  it('reports a refused import on the page, or as a toast once the page was left', async () => {
    const reported = vi.spyOn(toastManager, 'add');
    try {
      let refuse!: () => void;
      const api = () =>
        fakeApi({
          importWorkspace: () =>
            new Promise((resolve) => {
              refuse = () => resolve({ status: 'error', message: 'disk is full' });
            }),
        });
      const start = async () => {
        render(api());
        await click('workspace-bundle-choose');
        await click('workspace-bundle-confirm');
      };
      await start();
      await act(async () => refuse());
      expect(byTestId('workspace-bundle-error')?.textContent).toBe('disk is full');
      expect(reported).not.toHaveBeenCalled();
      act(() => root!.unmount());
      host!.remove();

      await start();
      act(() => root!.unmount());
      await act(async () => refuse());
      expect(reported).toHaveBeenCalledWith(
        expect.objectContaining({ description: 'disk is full' })
      );
    } finally {
      reported.mockRestore();
    }
  });

  it('keeps nothing when the person cancels the review', async () => {
    render(
      fakeApi({ importWorkspace: async () => ({ status: 'error', message: 'should not run' }) })
    );
    await click('workspace-bundle-choose');
    await click('workspace-bundle-cancel');
    expect(byTestId('workspace-bundle-review')).toBeNull();
    expect(byTestId('workspace-bundle-import-result')).toBeNull();
  });

  it('never exports from or imports into a workspace the route has left', async () => {
    const exported: string[] = [];
    const imported: string[] = [];
    const api = fakeApi();
    mocks.workspaceBundle = {
      ...api,
      exportWorkspace: (input) => {
        exported.push(input.workspaceId);
        return api.exportWorkspace(input);
      },
      importWorkspace: (input) => {
        imported.push(input.workspaceId);
        return api.importWorkspace(input);
      },
    };
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const i18n = createTestI18n({ keyLabels: true, exposeValues: true });
    const open = (routeSlug: string, active: string) => {
      mocks.activeOrganization = { id: `ws_${active}`, name: active, slug: active };
      return act(async () =>
        root!.render(
          <I18nextProvider i18n={i18n}>
            <WorkspaceRouteTargetProvider slug={routeSlug}>
              <WorkspaceDataSetting />
            </WorkspaceRouteTargetProvider>
          </I18nextProvider>
        )
      );
    };

    await open('a', 'a');
    await click('workspace-bundle-choose');
    expect(byTestId('workspace-bundle-review')).not.toBeNull();

    // The route is on the next workspace while the server still answers with the previous one.
    await open('b', 'a');
    expect(byTestId('workspace-bundle-export')).toBeNull();
    expect(byTestId('workspace-bundle-choose')).toBeNull();
    expect(byTestId('workspace-bundle-confirm')).toBeNull();
    expect(host.textContent).toContain('settings.workspaceData.lead');

    await open('b', 'b');
    expect(byTestId('workspace-bundle-confirm')).toBeNull();
    await click('workspace-bundle-export');
    expect(exported).toEqual(['ws_b']);

    // Both can also change in one commit; a plan reviewed for one never reaches the other.
    await click('workspace-bundle-choose');
    await open('a', 'a');
    expect(byTestId('workspace-bundle-confirm')).toBeNull();
    expect(imported).toEqual([]);

    // A local workspace without a slug has the route `local` and its id as the slug.
    mocks.isLocal = true;
    await open('local', 'c');
    await click('workspace-bundle-export');
    expect(exported).toEqual(['ws_b', 'ws_c']);
    mocks.isLocal = false;
  });

  it('offers a retry when switching to the routed workspace failed', async () => {
    mocks.workspaceBundle = fakeApi();
    mocks.activeOrganization = { id: 'ws_a', name: 'a', slug: 'a' };
    mocks.switchOrganization = async (id) => {
      mocks.activeOrganization = { id, name: 'b', slug: 'b' };
      recordBootRequestResult('switch_organization', null);
    };
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const i18n = createTestI18n({ keyLabels: true, exposeValues: true });
    const page = () => (
      <I18nextProvider i18n={i18n}>
        <WorkspaceRouteTargetProvider slug="b">
          <WorkspaceDataSetting />
        </WorkspaceRouteTargetProvider>
      </I18nextProvider>
    );
    try {
      await act(async () => root!.render(page()));
      expect(host.querySelector('[role="alert"]')).toBeNull();

      await act(async () => recordBootRequestResult('switch_organization', new Error('offline')));
      expect(byTestId('workspace-bundle-export')).toBeNull();
      const retry = host.querySelector<HTMLElement>('[role="alert"] button');
      await act(async () => retry!.click());
      await act(async () => root!.render(page()));
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(byTestId('workspace-bundle-export')).not.toBeNull();
    } finally {
      resetBootRequestFailuresForTests();
    }
  });

  it('offers no actions to members', () => {
    render(fakeApi(), false);
    expect(byTestId('workspace-bundle-export')).toBeNull();
    expect(byTestId('workspace-bundle-choose')).toBeNull();
    expect(byTestId('workspace-bundle-members-note')).not.toBeNull();
  });

  it('explains unavailability and offers no actions in encrypted workspaces', () => {
    render(fakeApi(), true, true);
    expect(byTestId('workspace-bundle-export')).toBeNull();
    expect(byTestId('workspace-bundle-choose')).toBeNull();
    expect(byTestId('workspace-bundle-e2ee-note')?.textContent).toContain(
      'settings.workspaceData.e2eeUnavailable'
    );
  });

  it('uses singular and plural phrasing for missing bundle gaps', async () => {
    const i18n = await initI18n('en');
    const renderWithGaps = async (gapsCount: number) => {
      host?.remove();
      host = document.createElement('div');
      document.body.append(host);
      root = createRoot(host);
      const gaps = Array.from({ length: gapsCount }, (_, idx) => ({
        id: `session-r-${idx}`,
        kind: 'roost' as const,
        reason: 'cannot read',
      }));
      await act(async () =>
        root!.render(
          createElement(
            I18nextProvider,
            { i18n },
            createElement(WorkspaceDataSettingContent, {
              workspaceId: 'ws_b',
              workspaceName: 'Team',
              canManage: true,
              api: fakeApi({
                previewImport: async () => ({
                  status: 'planned',
                  plan: { ...plan, gaps },
                }),
              }),
            })
          )
        )
      );
      await click('workspace-bundle-choose');
      return byTestId('workspace-bundle-review')?.textContent ?? '';
    };

    expect(await renderWithGaps(1)).toContain("1 item wasn't included when this bundle was made.");
    await act(async () => root?.unmount());
    expect(await renderWithGaps(2)).toContain(
      "2 items weren't included when this bundle was made."
    );
  });
});
