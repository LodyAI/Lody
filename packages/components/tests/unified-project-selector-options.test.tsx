// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalProjectId, MachineId } from '@lody/shared';

import {
  UnifiedProjectSelectorView,
  type UnifiedLocalProjectOption,
  type UnifiedProjectSelection,
} from '../src/components/chat/unified-project-selector';
import { AcpSessionSelect } from '../src/components/shared/acp-session-select';
import { Tooltip } from '@lody/ui/tooltip';
import { createTestI18n, withTestI18n } from './test-i18n';

const testI18n = createTestI18n({ interpolate: false });

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const machineId = 'machine-1' as MachineId;
const localProjects = Array.from({ length: 30 }, (_, index) => {
  const localProjectId = `project-${index + 1}` as LocalProjectId;
  return {
    key: `${machineId}:${localProjectId}`,
    machineId,
    localProjectId,
    name: `Project ${index + 1}`,
    rootPath: `/work/project-${index + 1}`,
    lastUsedAt: 30 - index,
  };
}) satisfies UnifiedLocalProjectOption[];

describe('UnifiedProjectSelectorView options', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = '';
  });

  it('renders the 20 most recent projects and searches the complete list', async () => {
    await act(async () => {
      root.render(
        withTestI18n(
          <Tooltip.Provider>
            <UnifiedProjectSelectorView
              value={{ kind: 'none' }}
              onChange={vi.fn()}
              localProjects={localProjects}
              onAddLocalProject={vi.fn()}
              onConnectGitRepo={vi.fn()}
              renderLimit={20}
            />
          </Tooltip.Provider>,
          testI18n
        )
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('button');
    expect(trigger).toBeInstanceOf(HTMLButtonElement);

    await act(async () => {
      trigger?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
    });

    const projectItems = Array.from(
      document.querySelectorAll<HTMLElement>('[role^="menuitem"]')
    ).filter((item) => item.textContent?.startsWith('Project '));

    expect(projectItems.map((item) => item.textContent)).toEqual(
      localProjects.slice(0, 20).map((project) => project.name)
    );

    const searchInput = document.querySelector<HTMLInputElement>(
      'input[placeholder="Search projects"]'
    );
    expect(searchInput).toBeInstanceOf(HTMLInputElement);
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      valueSetter?.call(searchInput, 'Project 25');
      searchInput?.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });

    const searchedProjectItems = Array.from(
      document.querySelectorAll<HTMLElement>('[role^="menuitem"]')
    ).filter((item) => item.textContent?.startsWith('Project '));
    expect(searchedProjectItems.map((item) => item.textContent)).toEqual(['Project 25']);
  });

  it('includes recently used GitHub repositories in the bounded mixed list', async () => {
    await act(async () => {
      root.render(
        withTestI18n(
          <Tooltip.Provider>
            <UnifiedProjectSelectorView
              value={{ kind: 'none' }}
              onChange={vi.fn()}
              localProjects={localProjects}
              repositories={[{ fullName: 'loro-dev/lody' }]}
              latestMessageAtByRepo={new Map([['loro-dev/lody', 100]])}
              onAddLocalProject={vi.fn()}
              onConnectGitRepo={vi.fn()}
              renderLimit={20}
            />
          </Tooltip.Provider>,
          testI18n
        )
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('button');
    await act(async () => {
      trigger?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
    });

    const projectItems = Array.from(
      document.querySelectorAll<HTMLElement>('[role^="menuitem"]')
    ).filter(
      (item) =>
        item.textContent?.startsWith('Project ') || item.textContent?.includes('loro-dev/lody')
    );
    expect(projectItems).toHaveLength(20);
    expect(projectItems[0]?.textContent).toContain('loro-dev/lody');
    expect(projectItems.some((item) => item.textContent?.startsWith('Project 20'))).toBe(false);
  });

  it('reserves a source slot for a GitHub repository with no usage history', async () => {
    await act(async () => {
      root.render(
        withTestI18n(
          <Tooltip.Provider>
            <UnifiedProjectSelectorView
              value={{ kind: 'none' }}
              onChange={vi.fn()}
              localProjects={localProjects}
              repositories={[{ fullName: 'loro-dev/new-repository' }]}
              latestMessageAtByRepo={new Map()}
              onAddLocalProject={vi.fn()}
              onConnectGitRepo={vi.fn()}
              renderLimit={20}
            />
          </Tooltip.Provider>,
          testI18n
        )
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('button');
    await act(async () => {
      trigger?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
    });

    const projectItems = Array.from(
      document.querySelectorAll<HTMLElement>('[role^="menuitem"]')
    ).filter(
      (item) =>
        item.textContent?.startsWith('Project ') ||
        item.textContent?.includes('loro-dev/new-repository')
    );
    expect(projectItems).toHaveLength(20);
    expect(projectItems.at(-1)?.textContent).toContain('loro-dev/new-repository');
    expect(projectItems.some((item) => item.textContent?.startsWith('Project 20'))).toBe(false);
  });

  it('selects an enabled GitLab project with its machine, subgroup and branch in the bounded picker', async () => {
    const remoteRepo = {
      provider: 'gitlab' as const,
      baseUrl: 'https://git.example/team',
      repoPath: 'org/web/api',
    };
    function Picker() {
      const [value, setValue] = useState<UnifiedProjectSelection>({ kind: 'none' });
      return (
        <>
          <UnifiedProjectSelectorView
            value={value}
            onChange={setValue}
            localProjects={localProjects}
            renderLimit={20}
            gitlabMachineId={machineId}
            gitlabRepositories={[
              { instanceId: 'example-team', remoteRepo, name: 'api', defaultBranch: 'trunk' },
            ]}
            onAddLocalProject={vi.fn()}
            onConnectGitRepo={vi.fn()}
            onAddGitLabProject={vi.fn()}
          />
          <output>{JSON.stringify(value)}</output>
        </>
      );
    }
    await act(async () =>
      root.render(
        withTestI18n(
          <Tooltip.Provider>
            <Picker />
          </Tooltip.Provider>,
          testI18n
        )
      )
    );
    const trigger = container.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
    });
    const items = Array.from(document.querySelectorAll<HTMLElement>('[role^="menuitem"]'));
    expect(items.some((item) => item.textContent === 'Add a GitLab project')).toBe(true);
    await act(async () => items.find((item) => item.textContent?.includes('org/web/api'))!.click());
    expect(JSON.parse(container.querySelector('output')!.textContent!)).toEqual({
      kind: 'gitlab',
      machineId,
      remoteRepo,
      defaultBranch: 'trunk',
    });
    expect(trigger.textContent).toContain('org/web/api');
  });

  it('offers project groups, selects one, and keeps a group it cannot run disabled', async () => {
    const onChange = vi.fn();
    await act(async () => {
      root.render(
        withTestI18n(
          <Tooltip.Provider>
            <UnifiedProjectSelectorView
              value={{ kind: 'none' }}
              onChange={onChange}
              localProjects={[]}
              projectGroups={[
                { projectId: 'shop', name: 'Shop', memberCount: 3, lastUsedAt: 100 },
                {
                  projectId: 'split',
                  name: 'Split',
                  memberCount: 2,
                  lastUsedAt: 50,
                  disabledReason: 'Its local repositories are on different machines',
                },
              ]}
              onAddLocalProject={vi.fn()}
              onConnectGitRepo={vi.fn()}
            />
          </Tooltip.Provider>,
          testI18n
        )
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('button');
    await act(async () => {
      trigger?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
    });

    const groupItems = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')
    ).filter((item) => /Shop|Split/.test(item.textContent ?? ''));
    // Keep raw fallback labels here; interpolation is exercised by the other i18n suites.
    expect(groupItems.map((item) => item.textContent)).toEqual([
      'Shop{{count}} repositories',
      'SplitIts local repositories are on different machines',
    ]);
    expect(groupItems[1]?.getAttribute('aria-disabled')).toBe('true');

    await act(async () => {
      groupItems[0]?.click();
      await Promise.resolve();
    });
    expect(onChange).toHaveBeenCalledWith({ kind: 'group', projectId: 'shop' });
  });

  it('edits a project group from its row without selecting it', async () => {
    const onChange = vi.fn();
    const onEditProjectGroup = vi.fn();
    await act(async () => {
      root.render(
        withTestI18n(
          <Tooltip.Provider>
            <UnifiedProjectSelectorView
              value={{ kind: 'none' }}
              onChange={onChange}
              localProjects={localProjects.slice(0, 1)}
              projectGroups={[{ projectId: 'shop', name: 'Shop', memberCount: 2, lastUsedAt: 100 }]}
              onAddLocalProject={vi.fn()}
              onConnectGitRepo={vi.fn()}
              onEditProjectGroup={onEditProjectGroup}
            />
          </Tooltip.Provider>,
          testI18n
        )
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('button');
    vi.useFakeTimers();
    // A shared worker can have an unrelated bootstrap poll still running.
    const backgroundPoll = setInterval(() => {}, 500);
    try {
      await act(async () => {
        trigger?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
        // Flush only the menu's immediate work, not the shared worker's polling clock.
        await vi.advanceTimersByTimeAsync(0);
      });
    } finally {
      clearInterval(backgroundPoll);
      vi.useRealTimers();
    }

    const editButtons = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitemradio"] button')
    );
    // Only the group row offers editing; a single local project has nothing to edit.
    expect(editButtons.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Edit {{name}}',
    ]);
    await act(async () => {
      editButtons[0]?.click();
      await Promise.resolve();
    });

    expect(onEditProjectGroup).toHaveBeenCalledWith('shop');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('renders a single non-nested button trigger in chip and property-row variants', async () => {
    for (const triggerVariant of ['chip', 'property-row'] as const) {
      await act(async () => {
        root.render(
          withTestI18n(
            <Tooltip.Provider>
              <UnifiedProjectSelectorView
                value={{ kind: 'none' }}
                onChange={vi.fn()}
                localProjects={localProjects.slice(0, 2)}
                onAddLocalProject={vi.fn()}
                onConnectGitRepo={vi.fn()}
                triggerVariant={triggerVariant}
              />
            </Tooltip.Provider>,
            testI18n
          )
        );
      });

      const buttons = container.querySelectorAll('button');
      expect(buttons).toHaveLength(1);
      expect(container.querySelector('button button')).toBeNull();
    }
  });

  it('renders a single non-nested button trigger for AcpSessionSelect', async () => {
    const onChange = vi.fn();
    await act(async () => {
      root.render(
        <Tooltip.Provider>
          <AcpSessionSelect
            value="plan"
            onChange={onChange}
            options={[
              { value: 'plan', label: 'Plan' },
              { value: 'agent', label: 'Agent' },
            ]}
            ariaLabel="Mode"
          />
        </Tooltip.Provider>
      );
    });

    expect(container.querySelectorAll('button')).toHaveLength(1);
    expect(container.querySelector('button button')).toBeNull();

    const trigger = container.querySelector<HTMLButtonElement>('button')!;
    await act(async () => {
      trigger.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
    });
    const agentItem = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')
    ).find((item) => item.textContent === 'Agent');
    expect(agentItem).toBeDefined();
    await act(async () => {
      agentItem!.click();
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toBe('agent');
  });

  it('shows a loading message instead of "No projects found" while project options are still loading', async () => {
    const renderSelector = async (isLoading: boolean) => {
      await act(async () => {
        root.render(
          withTestI18n(
            <Tooltip.Provider>
              <UnifiedProjectSelectorView
                value={{ kind: 'none' }}
                onChange={vi.fn()}
                localProjects={[]}
                isLoading={isLoading}
                onAddLocalProject={vi.fn()}
                onConnectGitRepo={vi.fn()}
              />
            </Tooltip.Provider>,
            testI18n
          )
        );
      });
    };

    await renderSelector(true);
    const trigger = container.querySelector<HTMLButtonElement>('button')!;
    await act(async () => {
      trigger.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
    });
    expect(document.body.textContent).toContain('Loading projects…');
    expect(document.body.textContent).not.toContain('No projects found');

    await renderSelector(false);
    expect(document.body.textContent).toContain('No projects found');
    expect(document.body.textContent).not.toContain('Loading projects…');
  });
});
