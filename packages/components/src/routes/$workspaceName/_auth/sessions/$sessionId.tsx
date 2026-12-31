import type { SessionId } from '@lody/shared';
import { Suspense, useRef } from 'react';
import { createFileRoute, redirect } from '@tanstack/react-router';
import { AppThemeShell } from '@/components/app-theme-shell';
import { getSessionDetailComponent } from '@/components/session-detail-code';
import { BotHostedSessionGate } from '@/components/bot/bot-hosted-session';
import { useIsMobile } from '@/hooks/use-mobile';
import { readStoredLastActiveTabState } from '@/lib/session-draft-tabs';
import { formatSessionTabSearch } from '@/lib/session-tab-url';
import {
  parsePrBaseUrlSearchParam,
  parsePrRepoSearchParam,
} from '@/components/sessions/pr-tab-target';

export type SessionDetailSearch = {
  panel?: string;
  tab?: string;
  /** When set, opens the PR/MR sidebar tab (desktop) or full-screen PR/MR view (mobile). */
  pr?: number;
  /** Optional repo path pairing for `?pr=<number>` (supports multi-segment GitLab groups). */
  prRepo?: string;
  /** Optional GitLab host base URL pairing for `?pr=<number>` (distinguishes self-hosted hosts). */
  prBaseUrl?: string;
  /** When true, opens the full-screen Browser view on mobile. */
  browser?: boolean;
  /** When true, opens the full-screen iOS Simulator view on mobile. */
  simulator?: boolean;
  /** A Bot's conversation asked for on its own page instead of beside the Bot. */
  full?: boolean;
};

const SessionDetailRoute = () => {
  const { sessionId } = Route.useParams();
  const search = Route.useSearch();
  const SessionDetail = useRef(getSessionDetailComponent()).current;
  const isMobile = useIsMobile();

  /* Do NOT wrap `SessionDetail` in `useDeferredValue` to make session switches
     interruptible. It renders faster, but `SessionDetail` IS the session
     identity boundary: it owns the composer's send path (`addSessionHistory` +
     `requestSessionDispatch(session.id, …)`) and registers the global
     `session.archiveCurrent` / `toggleCurrentPinned` / `renameCurrent` commands
     for whichever session it currently holds. Deferring it keeps the PREVIOUS
     session interactive while the URL and sidebar already show the next one, so
     a message typed in that window is written to the session the user just left
     — and no DOM-level guard closes it, because the command registry is not in
     the DOM. Any interruptible-switch work has to put the deferral boundary
     BELOW session identity (read-only transcript only). */

  /* On mobile the session detail is rendered by `MobileWorkspaceStack` as a
     drawer layered over the persistent home/project base, so back reveals the
     base live (mirroring the session ↔ PR relationship). The stack reads this
     route's params/search directly, so the route itself renders nothing. */
  if (isMobile) {
    return null;
  }

  // The side panel has no pull request, browser or simulator view of a conversation.
  const full =
    search.full === true ||
    search.pr !== undefined ||
    search.browser === true ||
    search.simulator === true;

  return (
    <BotHostedSessionGate sessionId={sessionId} full={full}>
      <AppThemeShell>
        <Suspense fallback={null}>
          <SessionDetail
            sessionId={sessionId as SessionId}
            urlTab={search.tab}
            urlPrNumber={search.pr}
            urlPrRepo={search.prRepo}
            urlPrBaseUrl={search.prBaseUrl}
            urlBrowser={search.browser}
            urlSimulator={search.simulator}
          />
        </Suspense>
      </AppThemeShell>
    </BotHostedSessionGate>
  );
};

const parsePrNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number.parseInt(value, 10);
    if (parsed > 0) return parsed;
  }
  return undefined;
};

const parseFlag = (value: unknown): boolean | undefined => {
  if (value === true || value === 1) return true;
  if (typeof value === 'string') {
    const normalized = value.toLowerCase();
    if (normalized === '1' || normalized === 'true') return true;
  }
  return undefined;
};

export const Route = createFileRoute('/$workspaceName/_auth/sessions/$sessionId')({
  validateSearch: (search: Record<string, unknown>): SessionDetailSearch => {
    const pr = parsePrNumber(search.pr);
    return {
      ...search,
      panel: typeof search.panel === 'string' ? search.panel : undefined,
      tab: typeof search.tab === 'string' ? search.tab : undefined,
      pr,
      prRepo: pr !== undefined ? parsePrRepoSearchParam(search.prRepo) : undefined,
      prBaseUrl: pr !== undefined ? parsePrBaseUrlSearchParam(search.prBaseUrl) : undefined,
      browser: parseFlag(search.browser),
      simulator: parseFlag(search.simulator),
      full: parseFlag(search.full),
    };
  },
  /* Entry-scoped last-active-tab restoration. An ABSENT `?tab` means "no
     explicit choice" (external entries: sidebar rows, notifications, pasted
     URLs) and is filled in from the per-session last-active store as ONE
     replace redirect before anything renders. In-session tab activation
     always writes an explicit value — the parent tab included
     (`formatExplicitSessionTabSearch`) — so a user's return to the parent is
     never re-restored, and the replace keeps tab-less entries out of the
     history stack. SessionDetail may also replace a positively closed current
     tab with an open neighbour or `empty`; missing metadata never redirects. */
  beforeLoad: ({ params, search }) => {
    if (search.tab !== undefined) {
      return;
    }
    const storedTabId = readStoredLastActiveTabState(params.sessionId as SessionId)?.sessionTabId;
    const tab = storedTabId ? formatSessionTabSearch(storedTabId, params.sessionId) : undefined;
    if (tab === undefined) {
      return;
    }
    throw redirect({
      to: '/$workspaceName/sessions/$sessionId',
      params,
      search: { ...search, tab },
      replace: true,
    });
  },
  component: SessionDetailRoute,
});
