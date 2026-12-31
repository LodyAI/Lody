import { loadSettingsModal } from './settings/settings-code';
import { WorkspaceCodeWarmup } from './workspace-code-warmup';
import { MagpieImportDialogContainer } from './settings/magpie-import-dialog-container';
import { useWorkspaceBadge } from '@/hooks/use-workspace-badge';
import { useAgentRoleSchemaReconciliation } from '@/hooks/use-agent-role-schema-reconciliation';
import { useE2eeDeviceNotesWriter } from '@/hooks/use-e2ee-device-notes';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import { useWorkspaceWindowOwner, WorkspaceWindowOwnerContext } from '@/lib/desktop-window';
import { type ReactNode, lazy, Suspense, useEffect, useState, useLayoutEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useScheduleRegistrySync } from '@/hooks/use-schedules';
import { useIsCompactDesktop, useIsMobile } from '../hooks/use-mobile';
import { syncCompactDesktopLayoutAtom } from '@/atoms/layout-state';
import { lazyWorkspaceLayout, useWorkspaceLayoutReady } from './startup-assets';
import { WebWorkspaceLayout } from './web-workspace-layout';

/* Lazy so the mobile layout graph (including `TerminalDockHost` → the lazy
   xterm chunk) stays out of the desktop boot chunk. `useIsMobile` resolves
   synchronously, so mobile loads this on first render; desktop never does. */
const MobileWorkspaceLayout = lazyWorkspaceLayout(async () => ({
  default: (await import('./mobile/mobile-workspace-layout')).MobileWorkspaceLayout,
}));
import { BugReportDialogContainer } from './bug-report/bug-report-dialog-container';
import { LodyAgentSpotlightHost } from './feature-spotlight/lody-agent-spotlight-host';
import { JoinCommunityDialogContainer } from './settings/join-community-dialog-container';
import { StuckConnectionBannerContainer } from './stuck-connection-banner';
import { annualReviewOpenAtom, settingsDialogOpenAtom } from '@/atoms';
import { loadAnnualReviewDialog } from '@/lib/workspace-route-code';
import { ProjectEditorHost } from './settings/project-editor-host';
import { PromptShortcutProvider } from '../providers/prompt-shortcut-provider';

const DesktopSettingsModal = lazy(loadSettingsModal);

function DeferredDesktopSettingsModal() {
  const open = useAtomValue(settingsDialogOpenAtom);
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (open) setOpened(true);
  }, [open]);
  return open || opened ? (
    <Suspense fallback={null}>
      <DesktopSettingsModal />
    </Suspense>
  ) : null;
}

const AnnualReviewDialog = lazy(loadAnnualReviewDialog);

function DeferredAnnualReviewDialog() {
  const open = useAtomValue(annualReviewOpenAtom);
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (open) setOpened(true);
  }, [open]);
  return open || opened ? (
    <Suspense fallback={null}>
      <AnnualReviewDialog />
    </Suspense>
  ) : null;
}
export {
  getMobileMainLayoutContentClassName,
  getMobileMainLayoutRootClassName,
} from './workspace-layout-utils';

export function WorkspaceRuntimeShell({
  children,
  workspaceReady = true,
}: {
  children: ReactNode;
  workspaceReady?: boolean;
}) {
  const isMobile = useIsMobile();
  useWorkspaceLayoutReady(workspaceReady && !isMobile);
  if (isMobile) {
    return (
      <Suspense fallback={null}>
        <MobileWorkspaceLayout workspaceReady={workspaceReady}>{children}</MobileWorkspaceLayout>
      </Suspense>
    );
  }

  return <WebWorkspaceLayout>{children}</WebWorkspaceLayout>;
}

function WorkspaceBadge() {
  useWorkspaceBadge();
  return null;
}

function AgentRoleSchemaReconciliation() {
  useAgentRoleSchemaReconciliation();
  return null;
}

function E2eeDeviceNotesWriter() {
  useE2eeDeviceNotesWriter();
  return null;
}

// Only encrypted workspaces load it.
const E2eeJoinRequests = lazy(() =>
  import('./e2ee-join-requests').then((module) => ({ default: module.E2eeJoinRequests }))
);

function OpenWorkspaceJoinRequests() {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  if (runtime?.contentMode !== 'e2ee' || !runtime.accountId) return null;
  const { accountId, workspaceId } = runtime;
  return (
    <Suspense fallback={null}>
      <E2eeJoinRequests
        key={`${accountId}:${workspaceId}`}
        accountId={accountId}
        workspaceId={workspaceId}
      />
    </Suspense>
  );
}

function ScheduleRegistrySync() {
  useScheduleRegistrySync();
  return null;
}

/**
 * Bridges the viewport's compact-desktop flag into atom state so commands and
 * derived visibility (which cannot call hooks) see the same presentation.
 * Runs in a layout effect so the compact sidebar suppression applies before
 * first paint — no open-overlay flash when a narrow window mounts.
 */
function CompactDesktopLayoutSync() {
  const compact = useIsCompactDesktop();
  const syncCompact = useSetAtom(syncCompactDesktopLayoutAtom);
  useLayoutEffect(() => {
    syncCompact(compact);
  }, [compact, syncCompact]);
  return null;
}

export function MainLayout({
  children,
  workspaceReady = true,
}: {
  children: ReactNode;
  /**
   * Keeps the navigation shell mounted while a new workspace scope converges,
   * without starting workspace-owned background work or mobile content stacks.
   */
  workspaceReady?: boolean;
}) {
  const workspace = useAtomValue(currentWorkspaceSlugAtom);
  const owner = useWorkspaceWindowOwner(workspaceReady ? workspace : null);

  return (
    <WorkspaceWindowOwnerContext value={owner}>
      <PromptShortcutProvider enabled={workspaceReady}>
        {workspaceReady ? <WorkspaceCodeWarmup /> : null}
        <CompactDesktopLayoutSync />
        <WorkspaceRuntimeShell workspaceReady={workspaceReady}>
          {children}
          {workspaceReady ? <ScheduleRegistrySync /> : null}
          {owner && workspaceReady ? <WorkspaceBadge /> : null}
          {owner && workspaceReady ? <AgentRoleSchemaReconciliation /> : null}
          {owner && workspaceReady ? <E2eeDeviceNotesWriter /> : null}
          {workspaceReady ? <OpenWorkspaceJoinRequests /> : null}
          {workspaceReady ? <BugReportDialogContainer /> : null}
          <JoinCommunityDialogContainer />
          <StuckConnectionBannerContainer />
          {workspaceReady ? <DeferredDesktopSettingsModal /> : null}
          {workspaceReady ? <DeferredAnnualReviewDialog /> : null}
          {owner && workspaceReady ? <LodyAgentSpotlightHost /> : null}
          {workspaceReady ? <MagpieImportDialogContainer /> : null}
          {workspaceReady ? <ProjectEditorHost /> : null}
        </WorkspaceRuntimeShell>
      </PromptShortcutProvider>
    </WorkspaceWindowOwnerContext>
  );
}
