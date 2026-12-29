import { createFileRoute } from '@tanstack/react-router';
// Relative on purpose: the e2ee-client browser suite bundles this route and replaces
// every `@/` import with its injected ports.
import { E2eeWorkspaceConsole } from '../../../components/pages/e2ee-workspace-console';
import {
  E2EE_CONSOLE_TABS,
  type E2eeConsoleTab,
} from '../../../components/pages/e2ee-console-section';
import { useE2eeWorkspaceRemoval } from '../../../components/pages/e2ee-workspace-removal';

const CONSOLE_TAB_SET = new Set<string>(E2EE_CONSOLE_TABS);

type ControlSearch = { tab?: E2eeConsoleTab; blocked?: true };

export const Route = createFileRoute('/workspace/e2ee/$workspaceId')({
  // `tab` keeps links made for the former console working; `blocked` marks a workspace that
  // was already refused, so the page does not send the person back into it.
  validateSearch: (search: Record<string, unknown>): ControlSearch => ({
    ...(typeof search.tab === 'string' && CONSOLE_TAB_SET.has(search.tab)
      ? { tab: search.tab as E2eeConsoleTab }
      : {}),
    ...(search.blocked === true ? { blocked: true as const } : {}),
  }),
  component: WorkspaceControlRoute,
});

const useEmptyRouteSearch = (): ControlSearch => ({});
const useRouteSearch =
  typeof Route.useSearch === 'function' ? Route.useSearch.bind(Route) : useEmptyRouteSearch;

function WorkspaceControlRoute() {
  const { workspaceId } = Route.useParams();
  const { tab, blocked } = useRouteSearch();
  const workspaceRemoval = useE2eeWorkspaceRemoval();
  return (
    <E2eeWorkspaceConsole
      workspaceId={workspaceId}
      presentation="page"
      {...(tab ? { initialTab: tab } : {})}
      {...(blocked ? { blocked } : {})}
      {...(workspaceRemoval ? { workspaceRemoval } : {})}
    />
  );
}
