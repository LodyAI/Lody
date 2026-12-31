import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { SessionId } from '@lody/shared';
import type { SessionHistoryReader } from '@lody/shared/session-data';
import { userAtom } from '@/atoms';
import { createStorySessionsAtom } from '@/atoms/annual-review';
import { getAllAgentConfigAtom } from '@/atoms/agents';
import { docMetaCacheReadyAtom } from '@/atoms/doc-meta';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { getAgentDisplayName } from '@/components/icons/agent-icon';
import { useOrganization } from '@/hooks/useOrganization';
import { useVisibleLocalProjects } from '@/hooks/use-visible-local-projects';
import {
  buildSinceYouCameStory,
  buildStoryTokens,
  readStoryQuotes,
  type ReadStoryTurns,
  type SinceYouCameStory,
  type StoryIdentity,
  type StoryQuotes,
  type StorySessionInput,
  type StoryTokens,
} from '@/lib/annual-review';
import { useCloudQuery } from '@lody/platform/react';
import { useUsageWorkspaceId } from '@/hooks/use-usage-workspace-id';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { useAppCapability } from '@/lib/app-platform';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { resolveWorkspaceIdentityLogo } from '@/lib/workspace-identity';

export type SinceYouCameState =
  | { readonly status: 'loading' | 'empty' }
  | {
      readonly status: 'ready';
      readonly story: SinceYouCameStory;
      readonly quotes: StoryQuotes;
      /** `null` until they are read, and where there are none. */
      readonly tokens: StoryTokens | null;
      /** `null` until the workspace is known by name. */
      readonly identity: StoryIdentity | null;
      /** Whose notes these are; the same on every visit from this device. */
      readonly owner: string;
    };

/** What an account is called before anyone named it. */
const UNNAMED = new Set(['User', 'Local']);

function useStoryIdentity(workspaceId: string | undefined): StoryIdentity | null {
  const { activeOrganization } = useOrganization();
  const multiWorkspaceAvailable = useAppCapability('multiWorkspace');
  const user = useAtomValue(userAtom);
  /* While workspaces are switched it can still be the one before. */
  const organization = activeOrganization?.id === workspaceId ? activeOrganization : null;
  const name = organization?.name?.trim();
  const logo = resolveWorkspaceIdentityLogo(organization?.logo, multiWorkspaceAvailable);
  const called = user?.name.trim();
  const person = called && !UNNAMED.has(called) && !called.includes('@') ? called : null;
  return useMemo(() => (name ? { workspace: { name, logo }, person } : null), [logo, name, person]);
}

/**
 * The person's own tokens. Usage is kept by the workspace, not on the device, so this is the one
 * thing the page asks for, and it does without when there is no answer. Read once per visit.
 */
function useStoryTokens(visit: string | null, userId: string | null): StoryTokens | null {
  const workspaceId = useUsageWorkspaceId();
  const [read, setRead] = useState<{
    readonly visit: string;
    readonly tokens: StoryTokens | null;
  } | null>(null);
  const done = read !== null && read.visit === visit;
  const timeline = useCloudQuery(
    cloudOperations.usage.getWorkspaceUsageTimeline,
    visit && workspaceId && !done ? { workspaceId, range: 'total' } : 'skip'
  );
  if (visit && userId && workspaceId && timeline?.workspaceId === workspaceId && !done) {
    setRead({ visit, tokens: buildStoryTokens(timeline, userId, Date.now()) });
  }
  return done ? read.tokens : null;
}

/** The opening line is a quote, so give local history a moment before starting without it. */
const QUOTES_GRACE_MS = 1500;
/** Folder names come from their machines, which may be offline. */
const PROJECT_NAMES_GRACE_MS = 1500;

async function readTurnsByIds(history: SessionHistoryReader, turnIds: readonly string[]) {
  if (turnIds.length === 0) return [];
  const entries = history.readTurns
    ? await history.readTurns(turnIds)
    : await Promise.all(turnIds.map((id) => history.readTurn(id)));
  return entries.flatMap((entry) => (entry.state === 'ready' ? [entry.turn] : []));
}

async function readTurnsWithCursor(
  history: SessionHistoryReader,
  from: 'start' | 'end',
  limit: number
) {
  const maxPage =
    history.maxDirectoryPageLimit !== undefined && history.maxDirectoryPageLimit >= 1
      ? Math.trunc(history.maxDirectoryPageLimit)
      : limit;
  const pageStep = (remaining: number) => Math.max(1, Math.min(remaining, maxPage));
  const ids: string[] = [];
  if (from === 'start') {
    if (!history.readOldestDirectoryPage) return null;
    const seen = new Set<string>();
    let page = await history.readOldestDirectoryPage(pageStep(limit));
    for (;;) {
      for (const row of page.rows) {
        if (row.state === 'ready' && row.turnId) ids.push(row.turnId);
        if (ids.length >= limit) break;
      }
      if (
        ids.length >= limit ||
        !page.hasMoreNewer ||
        !page.forwardCursor ||
        !history.readNewerDirectoryPage ||
        seen.has(page.forwardCursor)
      ) {
        break;
      }
      seen.add(page.forwardCursor);
      page = await history.readNewerDirectoryPage(page.forwardCursor, pageStep(limit - ids.length));
    }
    return readTurnsByIds(history, ids.slice(0, limit));
  }
  if (!history.readLatestDirectoryPage) return null;
  const seen = new Set<string>();
  const pages: string[][] = [];
  let collected = 0;
  let page = await history.readLatestDirectoryPage(pageStep(limit));
  for (;;) {
    const pageIds = page.rows.flatMap((row) =>
      row.state === 'ready' && row.turnId ? [row.turnId] : []
    );
    pages.unshift(pageIds);
    collected += pageIds.length;
    if (
      collected >= limit ||
      !page.hasMoreOlder ||
      !page.cursor ||
      !history.readOlderDirectoryPage ||
      seen.has(page.cursor)
    ) {
      break;
    }
    seen.add(page.cursor);
    page = await history.readOlderDirectoryPage(page.cursor, pageStep(limit - collected));
  }
  const ordered = pages.flat();
  return readTurnsByIds(history, ordered.slice(Math.max(0, ordered.length - limit)));
}

const readTurnsFrom =
  (runtime: WorkspaceRuntime): ReadStoryTurns =>
  (sessionId, from, limit) =>
    runtime.withSessionStore(sessionId as SessionId, async (store) => {
      if (limit <= 0) return [];
      const history = store.sessionData.history;
      const cursorTurns = await readTurnsWithCursor(history, from, limit);
      if (cursorTurns !== null) return cursorTurns;
      if (history.readLatestDirectoryPage || history.readOldestDirectoryPage) return [];
      const count = await history.count();
      const start = from === 'start' ? 0 : Math.max(0, count - limit);
      const entries = await history.readRange(start, Math.min(count, start + limit));
      return entries.flatMap((entry) => (entry.state === 'ready' ? [entry.turn] : []));
    });

/**
 * Reads this person's story from what is already on the device. It is built
 * once per visit: a session that moves while the page is open must not start
 * the film over.
 */
export function useSinceYouCame(): SinceYouCameState {
  const userId = useWorkspaceLocalAccountId();
  const metaReady = useAtomValue(docMetaCacheReadyAtom);
  const sessionsAtom = useMemo(() => createStorySessionsAtom(userId), [userId]);
  const sessions = useAtomValue(sessionsAtom);
  const agentConfigs = useAtomValue(getAllAgentConfigAtom);
  const machines = useAtomValue(getMachineMetaMapAtom);
  const { projects: localProjects, isLoading: localProjectsLoading } = useVisibleLocalProjects();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);

  const identity = useStoryIdentity(runtime?.workspaceId);

  const visit = runtime && userId && metaReady ? `${runtime.workspaceId}:${userId}` : null;
  const [frozen, setFrozen] = useState<{
    readonly visit: string;
    readonly story: SinceYouCameStory;
  } | null>(null);
  const [quotes, setQuotes] = useState<{
    readonly story: SinceYouCameStory;
    readonly quotes: StoryQuotes;
  } | null>(null);

  const [waitedForNames, setWaitedForNames] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setWaitedForNames(true), PROJECT_NAMES_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, []);

  const story = frozen && frozen.visit === visit ? frozen.story : null;
  const needsNames =
    localProjectsLoading &&
    !waitedForNames &&
    sessions.some((session) => !session.project && session.localProjectId);
  if (visit && !story && !needsNames && sessions.length > 0) {
    const configNames = new Map(agentConfigs.map((config) => [config.id as string, config.name]));
    const projectNames = new Map(
      [...localProjects.values()].map(({ project }) => [project.id as string, project.name])
    );
    const companionName = (session: StorySessionInput): string =>
      (session.agentConfigId && configNames.get(session.agentConfigId)?.trim()) ||
      getAgentDisplayName(
        session.cliType as Parameters<typeof getAgentDisplayName>[0],
        session.agentType
      ) ||
      session.agentType;
    const built = buildSinceYouCameStory({
      sessions: sessions.map((session) =>
        session.project || !session.localProjectId
          ? session
          : { ...session, project: projectNames.get(session.localProjectId) }
      ),
      now: Date.now(),
      seedKey: visit,
      machineNames: new Map(
        [...machines].map(([id, machine]) => [id as string, machine.name ?? ''])
      ),
      companionName,
    });
    if (built) setFrozen({ visit, story: built });
  }

  useEffect(() => {
    if (!story || !runtime) return undefined;
    let current = true;
    const settle = (found: StoryQuotes) => {
      if (current) setQuotes({ story, quotes: found });
    };
    const grace = window.setTimeout(() => settle({}), QUOTES_GRACE_MS);
    void readStoryQuotes(story, readTurnsFrom(runtime)).then((found) => {
      window.clearTimeout(grace);
      settle(found);
    });
    return () => {
      current = false;
      window.clearTimeout(grace);
    };
  }, [runtime, story]);

  const tokens = useStoryTokens(story ? visit : null, userId);

  if (!visit) return { status: 'loading' };
  if (!story) return { status: needsNames ? 'loading' : 'empty' };
  if (quotes?.story !== story) return { status: 'loading' };
  return { status: 'ready', story, quotes: quotes.quotes, tokens, identity, owner: visit };
}
