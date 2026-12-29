// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformContext } from '@lody/platform/react';
import { createLocalPlatformProvider } from '@lody/platform';
import {
  serializeMemberGitIdentityRow,
  workspaceFlockKeys,
  type WorkspaceId,
} from '@lody/shared';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { userAtom } from '../src/atoms';
import { GitCommitIdentitySection } from '../src/components/settings/git-commit-identity-setting';
import { initI18n } from '../src/i18n';
import { TEST_CLOUD_PLATFORM } from './test-platform';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function createWorkspace(
  workspaceId: string,
  rows: Array<[readonly string[], unknown]>,
  options: {
    failPutOnce?: boolean;
  } = {}
) {
  const store = new Map(rows.map(([key, value]) => [JSON.stringify(key), { key, value }]));
  const listeners = new Set<(batch: unknown) => void>();
  let open!: () => void;
  let fail!: (error: Error) => void;
  let opened = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  let remainingPutFailures = options.failPutOnce ? 1 : 0;
  let openAttempts = 0;

  const flock = {
    scan: (scanOptions?: { prefix?: readonly unknown[] }) =>
      [...store.values()].filter(({ key }) => key[0] === scanOptions?.prefix?.[0]),
    subscribe: (listener: (batch: unknown) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  const put = (key: readonly string[], value: unknown) => {
    store.set(JSON.stringify(key), { key, value });
    for (const listener of listeners) listener({ events: [{ key, value }] });
  };

  const remove = (key: readonly string[]) => {
    store.delete(JSON.stringify(key));
    for (const listener of listeners) listener({ events: [{ key, value: undefined }] });
  };

  const putSpy = vi.fn(async (_docId: string, key: readonly string[], value: unknown) => {
    if (remainingPutFailures > 0) {
      remainingPutFailures -= 1;
      throw new Error('QuotaExceededError');
    }
    put(key, value);
  });

  const deleteSpy = vi.fn(async (_docId: string, key: readonly string[]) => {
    remove(key);
  });

  const runtime = {
    workspaceId: workspaceId as WorkspaceId,
    repo: {
      openFlockDoc: async () => {
        openAttempts += 1;
        await opened;
        return {
          flock,
          joinRoom: async () => ({
            unsubscribe: () => {},
            firstSyncedWithRemote: Promise.resolve(),
          }),
          syncOnce: async () => {},
        };
      },
    },
    writer: {
      flockRowPut: putSpy,
      flockRowDelete: deleteSpy,
    },
  } as unknown as WorkspaceRuntime;

  return {
    runtime,
    open,
    fail,
    recoverOpen: () => {
      opened = Promise.resolve();
    },
    getOpenAttempts: () => openAttempts,
    putSpy,
    deleteSpy,
    rowOf: (key: readonly string[]) => store.get(JSON.stringify(key))?.value,
  };
}

class TestPointerEvent extends MouseEvent {
  readonly pointerType: string;

  constructor(type: string, init: MouseEventInit & { pointerType?: string } = {}) {
    super(type, init);
    this.pointerType = init.pointerType ?? '';
  }
}

const settle = async () => {
  await act(async () => {
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
  });
};

const pointerClick = async (element: HTMLElement) => {
  const init = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse', detail: 1 };
  await act(async () => {
    element.dispatchEvent(new TestPointerEvent('pointermove', init));
    element.dispatchEvent(new TestPointerEvent('pointerdown', init));
    element.dispatchEvent(new MouseEvent('mousedown', init));
    element.focus();
    element.dispatchEvent(new TestPointerEvent('pointerup', init));
    element.dispatchEvent(new MouseEvent('mouseup', init));
    element.click();
  });
  // Base UI defers mouse opening until the frame after focus; microtasks do not advance it.
  await act(async () => vi.advanceTimersToNextFrame());
  await settle();
};

describe('GitCommitIdentitySection failure recovery', () => {
  let root: Root;
  let container: HTMLDivElement;
  let store: ReturnType<typeof createStore>;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    await initI18n('en');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    store = createStore();
    store.set(userAtom, {
      id: 'user-1',
      name: 'Alice',
      email: 'alice@example.com',
    } as never);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const renderSection = () =>
    act(() => {
      root.render(
        <Provider store={store}>
          <PlatformContext.Provider
            value={createLocalPlatformProvider({
              session: TEST_CLOUD_PLATFORM.identity.session,
              workspaces: TEST_CLOUD_PLATFORM.workspaces.state,
            })}
          >
            <GitCommitIdentitySection />
          </PlatformContext.Provider>
        </Provider>
      );
    });

  it('blocks writes until the workspace catalog loads and recovers from load failures via Retry', async () => {
    const existingCustom = serializeMemberGitIdentityRow({
      mode: 'custom',
      overrideMyMachine: false,
      customName: 'Alice Work',
      customEmail: 'alice@corp.example',
      updatedAt: 100,
    });
    const workspace = createWorkspace('ws-1', [[workspaceFlockKeys.gitId('user-1'), existingCustom]]);
    store.set(runtimeAtom, workspace.runtime);
    renderSection();
    await settle();

    const trigger = container.querySelector('button[aria-haspopup="listbox"]') as HTMLButtonElement | null;
    const toggle = container.querySelector('button[role="switch"]') as HTMLButtonElement | null;
    expect(trigger?.disabled).toBe(true);
    expect(toggle?.disabled).toBe(true);
    expect(container.textContent).toContain('Loading your Git commit identity');

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    workspace.fail(new Error('IndexedDB unavailable'));
    await settle();
    consoleError.mockRestore();

    expect(container.textContent).toContain('Could not load your saved Git commit identity');
    const retryButton = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Retry'
    );
    expect(retryButton).toBeDefined();

    workspace.recoverOpen();
    await act(async () => {
      retryButton!.click();
    });
    await settle();

    expect(workspace.getOpenAttempts()).toBeGreaterThanOrEqual(2);
    expect(workspace.putSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Alice Work <alice@corp.example>');
    expect((container.querySelector('button[role="switch"]') as HTMLButtonElement | null)?.disabled).toBe(false);
  });

  it('rolls back mode selection after a failed write and allows retrying the same option once recovered', async () => {
    const existingCustom = serializeMemberGitIdentityRow({
      mode: 'custom',
      overrideMyMachine: true,
      customName: 'Alice Work',
      customEmail: 'alice@corp.example',
      updatedAt: 100,
    });
    const workspace = createWorkspace(
      'ws-2',
      [[workspaceFlockKeys.gitId('user-1'), existingCustom]],
      { failPutOnce: true }
    );
    store.set(runtimeAtom, workspace.runtime);
    renderSection();
    workspace.open();
    await settle();

    expect(container.textContent).toContain('Alice Work <alice@corp.example>');

    const openSelectAndChoose = async (labelText: string) => {
      const trigger = container.querySelector('button[aria-haspopup="listbox"]') as HTMLButtonElement;
      await pointerClick(trigger);
      const option = Array.from(document.querySelectorAll('[role="option"]')).find(
        (el) => el.textContent?.trim() === labelText
      ) as HTMLElement | undefined;
      expect(option).toBeDefined();
      await pointerClick(option!);
    };

    await openSelectAndChoose('Machine Git config only');
    expect(workspace.putSpy).toHaveBeenCalledTimes(1);
    expect(workspace.rowOf(workspaceFlockKeys.gitId('user-1'))).toEqual(existingCustom);
    expect(container.textContent).toContain('Alice Work <alice@corp.example>');

    await openSelectAndChoose('Machine Git config only');
    expect(workspace.putSpy).toHaveBeenCalledTimes(2);
    expect(workspace.rowOf(workspaceFlockKeys.gitId('user-1'))).toMatchObject({
      m: 'd',
      o: true,
    });
  });
});
