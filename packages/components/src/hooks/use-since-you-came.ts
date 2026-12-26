import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { SessionId } from '@lody/shared';
import { createStorySessionsAtom } from '@/atoms/annual-review';
import { getAllAgentConfigAtom } from '@/atoms/agents';
import { docMetaCacheReadyAtom } from '@/atoms/doc-meta';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { getAgentDisplayName } from '@/components/icons/agent-icon';
import { useVisibleLocalProjects } from '@/hooks/use-visible-local-projects';
import {
  buildSinceYouCameStory,
  readStoryQuotes,
  type ReadStoryTurns,
  type SinceYouCameStory,
  type StoryQuotes,
  type StorySessionInput,
} from '@/lib/annual-review';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';

export type SinceYouCameState =
  | { readonly status: 'loading' | 'empty' }
  | {
      readonly status: 'ready';
      readonly story: SinceYouCameStory;
      readonly quotes: StoryQuotes;
      /** Whose notes these are; the same on every visit from this device. */
      readonly owner: string;
    };

/** The opening line is a quote, so give local history a moment before starting without it. */
const QUOTES_GRACE_MS = 1500;
/** Folder names come from their machines, which may be offline. */
const PROJECT_NAMES_GRACE_MS = 1500;

const readTurnsFrom =
  (runtime: WorkspaceRuntime): ReadStoryTurns =>
  (sessionId, from, limit) =>
    runtime.withSessionStore(sessionId as SessionId, async (store) => {
      const history = store.sessionData.history;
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

  if (!visit) return { status: 'loading' };
  if (!story) return { status: needsNames ? 'loading' : 'empty' };
  if (quotes?.story !== story) return { status: 'loading' };
  return { status: 'ready', story, quotes: quotes.quotes, owner: visit };
}
