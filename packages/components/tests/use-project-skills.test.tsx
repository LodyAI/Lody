// @vitest-environment jsdom
import { StrictMode, act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProjectSkillGroup } from '@lody/shared';

const state = vi.hoisted(() => ({
  control: vi.fn(),
  cache: new Map<string, unknown>(),
}));

vi.mock('../src/atoms', async () => {
  const { atom } = await import('jotai');
  return {
    userAtom: atom({ id: 'user-1' }),
    getAllAgentConfigAtom: atom([]),
    runtimeAtom: atom({
      requestLocalProjectControl: (request: unknown) => state.control(request),
    }),
  };
});
vi.mock('../src/lib/project-skills-cache', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  peekProjectSkillsCacheEntry: (key: string) => state.cache.get(key) ?? null,
  readProjectSkillsCacheEntry: async (key: string) => state.cache.get(key) ?? null,
  writeProjectSkillsCacheEntry: async (entry: { key: string }) => {
    state.cache.set(entry.key, entry);
  },
}));

import {
  __resetProjectSkillsLoadsForTests,
  useProjectSkills,
} from '../src/hooks/use-project-skills';
import { ProjectSkillsView } from '../src/components/settings/project-skills-tab';
import { initI18n } from '../src/i18n';
import { getLocalProjectSkillsCacheKey } from '../src/lib/project-skills-cache';
import { KNOWN_SKILL_DIRS_VERSION } from '@lody/shared';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const container = document.createElement('div');
const root = createRoot(container);
afterEach(async () => {
  await act(async () => root.render(null));
  __resetProjectSkillsLoadsForTests();
  state.control.mockReset();
  state.cache.clear();
});

const group = (
  scope: ProjectSkillGroup['scope'],
  dir: string,
  name: string
): ProjectSkillGroup => ({
  scope,
  dir,
  truncated: false,
  skills: [
    { id: `${dir}/${name}`, name, relativePath: `${dir}/${name}/SKILL.md`, isSymlink: false },
  ],
});

function RefreshProbe() {
  const skills = useProjectSkills({
    kind: 'local',
    workspaceId: 'ws',
    machineId: 'machine-1',
    localProjectId: 'lp-1',
  });
  return (
    <button type="button" onClick={skills.refresh}>
      {skills.status}
    </button>
  );
}

function Probe({ gateway }: { gateway?: string }) {
  const skills = useProjectSkills(
    {
      kind: 'local',
      workspaceId: 'ws',
      machineId: 'machine-1',
      localProjectId: 'lp-1',
    },
    gateway
  );
  return (
    <span>
      {skills.status}:{skills.rawGroups.map((g) => g.skills[0]?.name).join(',')}
    </span>
  );
}

it('sends the cached fingerprints and keeps the half the host reports unchanged', async () => {
  const key = getLocalProjectSkillsCacheKey('user-1', 'ws', 'machine-1', 'lp-1');
  state.cache.set(key, {
    key,
    source: 'local',
    groups: [
      group('project', '.agents/skills', 'Review'),
      group('global', '~/.claude/skills', 'Old'),
    ],
    contentFingerprint: 'project:P1|global:G1',
    knownDirsVersion: KNOWN_SKILL_DIRS_VERSION,
    fetchedAt: 1,
  });
  state.control.mockImplementation(async (request: { type: string }) =>
    request.type === 'local-project/list-skills'
      ? {
          ok: true,
          type: request.type,
          result: { groups: [], contentFingerprint: 'P1', unchanged: true },
        }
      : {
          ok: true,
          type: request.type,
          result: {
            groups: [group('global', '~/.claude/skills', 'Deploy')],
            contentFingerprint: 'G2',
          },
        }
  );

  await act(async () => root.render(<Probe />));
  await act(async () => {});

  expect(state.control.mock.calls.map(([request]) => request.knownFingerprint)).toEqual([
    'P1',
    'G1',
  ]);
  expect(container.textContent).toBe('ready:Review,Deploy');
  expect(state.cache.get(key)).toMatchObject({ contentFingerprint: 'project:P1|global:G2' });
});

it('keeps Magpie skill results out of the ordinary provider cache when switching providers', async () => {
  state.control.mockImplementation(
    async (request: { type: string; magpieGatewayUrl?: string }) => ({
      ok: true,
      type: request.type,
      result: {
        groups: request.magpieGatewayUrl
          ? [group('global', '~/.codex/skills/magpie-skills', 'Router')]
          : [],
        contentFingerprint: request.magpieGatewayUrl ? 'router' : 'ordinary',
      },
    })
  );
  await act(async () => root.render(<Probe gateway="http://127.0.0.1:3425" />));
  expect(container.textContent).toBe('ready:Router');
  const key = getLocalProjectSkillsCacheKey('user-1', 'ws', 'machine-1', 'lp-1');
  expect(state.cache.has(key)).toBe(false);
  await act(async () => root.render(<Probe />));
  expect(container.textContent).toBe('ready:');
  expect(state.cache.get(key)).toMatchObject({ groups: [] });
});

it('coalesces preloads from hooks sharing one skills source', async () => {
  let resolveProject: (value: unknown) => void = () => {};
  let resolveGlobal: (value: unknown) => void = () => {};
  const projectResult = new Promise((resolve) => {
    resolveProject = resolve;
  });
  const globalResult = new Promise((resolve) => {
    resolveGlobal = resolve;
  });
  state.control.mockImplementation((request: { type: string }) =>
    request.type === 'local-project/list-skills' ? projectResult : globalResult
  );

  await act(async () =>
    root.render(
      <>
        <Probe />
        <Probe />
      </>
    )
  );
  await act(async () => {});
  expect(state.control).toHaveBeenCalledTimes(2);

  await act(async () => {
    resolveProject({
      ok: true,
      type: 'local-project/list-skills',
      result: {
        groups: [group('project', '.agents/skills', 'Review')],
        contentFingerprint: 'P1',
      },
    });
    resolveGlobal({
      ok: true,
      type: 'local-project/list-global-skills',
      result: { groups: [], contentFingerprint: 'G1' },
    });
  });
  await act(async () => {});
  expect(Array.from(container.querySelectorAll('span')).map((el) => el.textContent)).toEqual([
    'ready:Review',
    'ready:Review',
  ]);
});

it('reuses a fresh skills validation for 60 seconds before revalidating', async () => {
  let clock = 1_000_000;
  const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
  state.control.mockImplementation(async (request: { type: string }) => ({
    ok: true,
    type: request.type,
    result: {
      groups: [],
      contentFingerprint: request.type === 'local-project/list-skills' ? 'P1' : 'G1',
    },
  }));
  try {
    await act(async () => root.render(<Probe />));
    await act(async () => {});
    expect(state.control).toHaveBeenCalledTimes(2);

    await act(async () => root.render(null));
    await act(async () => root.render(<Probe />));
    await act(async () => {});
    expect(state.control).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe('ready:');

    clock += 60_000;
    await act(async () => root.render(null));
    await act(async () => root.render(<Probe />));
    await act(async () => {});
    expect(state.control).toHaveBeenCalledTimes(4);
  } finally {
    now.mockRestore();
  }
});

it('lets an explicit refresh bypass the freshness window', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(5_000_000);
  state.control.mockImplementation(async (request: { type: string }) => ({
    ok: true,
    type: request.type,
    result: {
      groups: [],
      contentFingerprint: request.type === 'local-project/list-skills' ? 'P1' : 'G1',
    },
  }));
  try {
    await act(async () => root.render(<RefreshProbe />));
    await act(async () => {});
    expect(state.control).toHaveBeenCalledTimes(2);

    await act(async () => container.querySelector('button')!.click());
    await act(async () => {});
    expect(state.control).toHaveBeenCalledTimes(4);
  } finally {
    now.mockRestore();
  }
});

it('offers a Clear button on empty skill search results that resets the query', async () => {
  await initI18n('en');
  await act(async () =>
    root.render(
      <ProjectSkillsView
        status="ready"
        stale={false}
        onRefresh={() => {}}
        groups={[
          {
            scope: 'project',
            dir: '.agents/skills',
            registration: 'registered',
            truncated: false,
            skills: [
              {
                id: 'review',
                name: 'code-review',
                relativePath: '.agents/skills/code-review/SKILL.md',
                isSymlink: false,
              },
            ],
          },
        ]}
      />
    )
  );
  const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
  expect(container.textContent).toContain('code-review');

  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      search,
      'missing-skill'
    );
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(container.textContent).toContain('No matching skills');
  const clearButton = Array.from(container.querySelectorAll('button')).find(
    (el) => el.textContent === 'Clear'
  );
  expect(clearButton).toBeDefined();

  await act(async () => clearButton!.click());
  expect(search.value).toBe('');
  expect(container.textContent).toContain('code-review');
});

it('hydrates fresh cached skills synchronously within 60s and honors manual refresh under StrictMode', async () => {
  const key = getLocalProjectSkillsCacheKey('user-1', 'ws', 'machine-1', 'lp-1');
  state.cache.set(key, {
    key,
    source: 'local',
    groups: [group('project', '.agents/skills', 'CachedSkill')],
    contentFingerprint: 'project:P1|global:G1',
    knownDirsVersion: KNOWN_SKILL_DIRS_VERSION,
    fetchedAt: Date.now(),
  });
  state.control.mockImplementation(async (request: { type: string }) =>
    request.type === 'local-project/list-skills'
      ? {
          ok: true,
          type: request.type,
          result: {
            groups: [group('project', '.agents/skills', 'RefreshedSkill')],
            contentFingerprint: 'P2',
          },
        }
      : {
          ok: true,
          type: request.type,
          result: { groups: [], contentFingerprint: 'G1' },
        }
  );

  let firstFrameStatus: string | null = null;
  let triggerRefresh: (() => void) | null = null;
  function StrictProbe() {
    const skills = useProjectSkills({
      kind: 'local',
      workspaceId: 'ws',
      machineId: 'machine-1',
      localProjectId: 'lp-1',
    });
    if (firstFrameStatus === null) firstFrameStatus = skills.status;
    triggerRefresh = skills.refresh;
    return (
      <span>
        {skills.status}:{skills.rawGroups.map((g) => g.skills[0]?.name).join(',')}
      </span>
    );
  }

  await act(async () =>
    root.render(
      <StrictMode>
        <StrictProbe />
      </StrictMode>
    )
  );
  expect(firstFrameStatus).toBe('ready');
  expect(container.textContent).toBe('ready:CachedSkill');
  expect(state.control).not.toHaveBeenCalled();

  await act(async () => {
    triggerRefresh?.();
  });
  await act(async () => {});
  expect(state.control).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('ready:RefreshedSkill');
});

it('transitions an uncached mount to loading while pending and to error with the message on rejection', async () => {
  let rejectRpc!: (error: Error) => void;
  state.control.mockImplementation(
    () =>
      new Promise((_resolve, reject) => {
        rejectRpc = reject;
      })
  );

  let latestSkills: ReturnType<typeof useProjectSkills> | null = null;
  function UncachedProbe() {
    const skills = useProjectSkills({
      kind: 'local',
      workspaceId: 'ws',
      machineId: 'machine-1',
      localProjectId: 'lp-uncached',
    });
    latestSkills = skills;
    return (
      <span>
        {skills.status}:{skills.error ?? ''}
      </span>
    );
  }

  await act(async () => root.render(<UncachedProbe />));
  await act(async () => {});
  expect(latestSkills?.status).toBe('loading');
  expect(latestSkills?.stale).toBe(false);
  expect(container.textContent).toBe('loading:');

  await act(async () => {
    rejectRpc(new Error('Skills RPC failed'));
  });
  await act(async () => {});
  expect(latestSkills?.status).toBe('error');
  expect(latestSkills?.error).toBe('Skills RPC failed');
  expect(latestSkills?.stale).toBe(false);
  expect(container.textContent).toBe('error:Skills RPC failed');
});
