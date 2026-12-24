import { lazyWorkspaceLayout, useWorkspaceLayoutReady } from '../startup-assets';
import { Suspense, type ReactNode } from 'react';
import { useAtom } from 'jotai';
import { useLocation, useMatchRoute, useParams } from '@tanstack/react-router';
import * as stylex from '@stylexjs/stylex';
import { mobileDrawerOpenAtom } from '../../atoms';
import { ErrorBoundary } from '../error-boundary';
import { LoroAppSidebar } from '../loro-app-sidebar';
import { MobileSidebarDrawer } from './mobile-sidebar-drawer';
import { GlobalInboxIsland, WorkspaceInboxProvider } from '../../inbox';
import { TerminalDockHost } from '../terminal-dock-host';
import {
  getMobileMainLayoutContentClassName,
  getMobileMainLayoutRootClassName,
} from '../workspace-layout-utils';
import { themeColors } from '../../style/theme-colors.stylex';

const styles = stylex.create({
  sidebar: { height: '100%' },
  content: {
    position: 'relative',
    minHeight: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    overflow: 'hidden',
  },
  fallback: {
    height: '100%',
    width: '100%',
    backgroundColor: themeColors.background,
  },
});

/* Lazy so the (mobile-only) home/project + session stack — and its heavy
   `ChatLanding` / `SessionDetail` dependency graphs — are not pulled into the
   shared `main-layout` chunk. Desktop renders `WebWorkspaceLayout` and never
   loads this; on mobile it loads on first stack render, matching the prior
   per-route lazy loading of those surfaces. */
const MobileWorkspaceStack = lazyWorkspaceLayout(async () => ({
  default: (await import('./mobile-workspace-stack')).MobileWorkspaceStack,
}));

/* The legacy `MobileBottomNavigation` (chat / archive / settings / more)
   was deleted in the 2026-05 mobile redesign. Each route now owns its
   own bottom chrome: the chat landing + project detail render the
   shared MobileWorkspaceTabBar, the session view shows a back chip in
   the header instead, and the settings layout draws the same tabbar
   at its bottom. The workspace layout therefore renders no bottom bar
   of its own. */

export function MobileWorkspaceLayout({
  children,
  workspaceReady = true,
}: {
  children: ReactNode;
  /** Do not mount the workspace-owned stack while route/runtime scope is converging. */
  workspaceReady?: boolean;
}) {
  // Only the pathname drives this layout (error boundary resets), so
  // search-only navigations don't re-render the whole mobile shell.
  const pathname = useLocation({ select: (l) => l.pathname });
  const [drawerOpen, setDrawerOpen] = useAtom(mobileDrawerOpenAtom);
  const params = useParams({ strict: false });
  const workspaceName = params.workspaceName;
  const matchRoute = useMatchRoute();

  /* Mobile renders chat, Today, and session routes inside MobileWorkspaceStack
     instead of <Outlet/> so the base stays mounted underneath. */
  const onStackRoute =
    workspaceName != null &&
    (matchRoute({ to: '/$workspaceName/chat' }) !== false ||
      matchRoute({ to: '/$workspaceName/sessions/$sessionId' }) !== false ||
      matchRoute({ to: '/$workspaceName/today' }) !== false);

  useWorkspaceLayoutReady(workspaceReady && !onStackRoute);

  return (
    <WorkspaceInboxProvider>
      <div className={getMobileMainLayoutRootClassName()}>
        <MobileSidebarDrawer open={drawerOpen} onOpenChange={setDrawerOpen} width={320}>
          <ErrorBoundary name="AppSidebar" variant="section" resetKeys={[pathname]}>
            <LoroAppSidebar xstyle={styles.sidebar} />
          </ErrorBoundary>
        </MobileSidebarDrawer>

        <div className={getMobileMainLayoutContentClassName()}>
          <div {...stylex.props(styles.content)}>
            <GlobalInboxIsland />
            <ErrorBoundary name="AppContent" variant="section" resetKeys={[pathname]}>
              {/* On a stack route the stack owns the *visible* surface; on every
                 other route it renders nothing and the route `<Outlet/>` (inside
                 `children`) is the page. `children` is ALWAYS rendered either way
                 — it is the whole `_auth.tsx` subtree, not just the Outlet:
                   - On mobile the `/chat` + `/sessions/$sessionId` route
                     components return `null` visually, but still run their
                     effects — notably ChatRoute publishing the home/project
                     context to `mobileWorkspaceBaseContextAtom`, which the stack
                     reads to keep the right page beneath an open session.
                   - It also carries the always-on globals (route tracker,
                     command handlers, …) that must keep
                     running on these — the most common — mobile pages.
                 The stack is layered on top; since the route components render
                 nothing on mobile there is no duplicate content. */}
              {workspaceReady && onStackRoute && workspaceName != null && (
                <Suspense fallback={<div {...stylex.props(styles.fallback)} />}>
                  <MobileWorkspaceStack workspaceName={workspaceName} />
                </Suspense>
              )}
              {children}
            </ErrorBoundary>
          </div>
          <TerminalDockHost />
        </div>
      </div>
    </WorkspaceInboxProvider>
  );
}
