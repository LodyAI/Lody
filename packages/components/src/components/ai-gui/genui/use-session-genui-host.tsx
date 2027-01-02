import type { GenuiConnectorSetupRequest, SessionId } from '@lody/shared';
import { useCallback, useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { openSessionDeepLink, openTodayDeepLink } from '@/lib/session-deep-link';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import { toast } from '@/lib/toast';
import { createGenuiCapabilities, type GenuiCapabilities } from './genui-capabilities';
import { GenuiCapabilitiesContext } from './genui-capabilities-context';
import {
  appendGenuiDiagnosticsNote,
  createGenuiDiagnosticsQueue,
  createStoredGenuiFingerprintStore,
  type GenuiSurfaceReport,
} from './genui-diagnostics';
import { GenuiDiagnosticsContext } from './genui-diagnostics-context';
import { GenuiStateContext } from './genui-state-context';
import {
  appendGenuiStateNote,
  createGenuiStateTracker,
  type GenuiSurfaceStateReport,
} from './genui-state-feedback';
import { GenuiSurfaceScopeContext } from './genui-surface-scope-context';

export interface SessionGenuiTurnNotes {
  readonly sessionId: SessionId;
  readonly recordDiagnostic: (report: GenuiSurfaceReport) => void;
  readonly recordState: (report: GenuiSurfaceStateReport) => void;
  readonly formatTurnPrompt: (prompt: string) => string;
  readonly markTurnSent: () => void;
}

/**
 * Per-session GenUI diagnostic queue (persisted by session fingerprint store) and
 * surface state tracker. Call before `useSessionSendPipeline` so turn submission can
 * attach pending notes and clear them on acceptance.
 */
export function useSessionGenuiTurnNotes(sessionId: SessionId): SessionGenuiTurnNotes {
  const diagnostics = useMemo(
    () =>
      createGenuiDiagnosticsQueue({
        fingerprintStore: createStoredGenuiFingerprintStore(
          `lody:genui-diagnostics:v1:${sessionId}`
        ),
      }),
    [sessionId]
  );
  const stateTracker = useMemo(() => createGenuiStateTracker(), [sessionId]);

  const formatTurnPrompt = useCallback(
    (prompt: string) =>
      appendGenuiStateNote(
        appendGenuiDiagnosticsNote(prompt, diagnostics.formatNote()),
        stateTracker.formatNote()
      ),
    [diagnostics, stateTracker]
  );

  const markTurnSent = useCallback(() => {
    diagnostics.clear();
    stateTracker.markSent();
  }, [diagnostics, stateTracker]);

  return useMemo(
    () => ({
      sessionId,
      recordDiagnostic: diagnostics.record,
      recordState: stateTracker.record,
      formatTurnPrompt,
      markTurnSent,
    }),
    [diagnostics.record, formatTurnPrompt, markTurnSent, sessionId, stateTracker.record]
  );
}

export interface UseSessionGenuiHostOptions {
  readonly workspaceId?: string | null;
  readonly currentUserId?: string | null;
  readonly isArchivedSession?: boolean;
  readonly sendPrompt: (prompt: string) => void;
  readonly fillPrompt?: (text: string) => void;
  readonly copyText?: (text: string) => Promise<void> | void;
  readonly openFile?: (filePath: string) => void;
  readonly onNavigateSession?: (target: SessionNavigationTarget) => void;
  readonly openConnectorSetup?: (request: GenuiConnectorSetupRequest) => void;
}

export interface SessionGenuiHost {
  readonly surfaceScope: string;
  readonly recordDiagnostic: (report: GenuiSurfaceReport) => void;
  readonly recordState: (report: GenuiSurfaceStateReport) => void;
  readonly capabilities: GenuiCapabilities;
}

/**
 * Builds the shared `lody.*` GenUI host capabilities and context bundle for both
 * regular chat sessions and Bot chat surfaces.
 */
export function useSessionGenuiHost(
  turnNotes: SessionGenuiTurnNotes,
  {
    workspaceId,
    currentUserId,
    isArchivedSession = false,
    sendPrompt,
    fillPrompt,
    copyText,
    openFile,
    onNavigateSession,
    openConnectorSetup,
  }: UseSessionGenuiHostOptions
): SessionGenuiHost {
  const { t } = useTranslation();

  const capabilities = useMemo(
    () =>
      createGenuiCapabilities({
        workspaceId,
        currentUserId,
        sendPrompt,
        fillPrompt: isArchivedSession ? undefined : fillPrompt,
        copyText,
        openFile,
        openSession: onNavigateSession
          ? (target) => {
              if (target.workspaceId && target.workspaceId !== workspaceId) {
                openSessionDeepLink(target);
                return;
              }
              onNavigateSession(target);
            }
          : undefined,
        openToday: onNavigateSession ? openTodayDeepLink : undefined,
        openConnectorSetup: isArchivedSession ? undefined : openConnectorSetup,
        showToast: (message, tone) => {
          if (tone === 'success') toast.success(message);
          else if (tone === 'warning') toast.warning(message);
          else if (tone === 'danger') toast.error(message);
          else toast.info(message);
        },
        copiedLabel: t('common.copied', 'Copied'),
        copyFailedLabel: t('sessions.copyFailed', 'Unable to copy'),
        downloadTooLargeLabel: t(
          'sessions.genui.downloadTooLarge',
          'Download content exceeds size limit'
        ),
        sessionUnavailableLabel: t('deepLink.openFailed', 'Unable to open this conversation.'),
      }),
    [
      copyText,
      currentUserId,
      fillPrompt,
      isArchivedSession,
      onNavigateSession,
      openConnectorSetup,
      openFile,
      sendPrompt,
      t,
      workspaceId,
    ]
  );

  return useMemo(
    () => ({
      surfaceScope: `session:${turnNotes.sessionId}`,
      recordDiagnostic: turnNotes.recordDiagnostic,
      recordState: turnNotes.recordState,
      capabilities,
    }),
    [capabilities, turnNotes.recordDiagnostic, turnNotes.recordState, turnNotes.sessionId]
  );
}

export function SessionGenuiProvider({
  host,
  includeSurfaceScope = false,
  children,
}: {
  readonly host: SessionGenuiHost;
  readonly includeSurfaceScope?: boolean;
  readonly children: ReactNode;
}) {
  const inner = (
    <GenuiDiagnosticsContext.Provider value={host.recordDiagnostic}>
      <GenuiStateContext.Provider value={host.recordState}>
        <GenuiCapabilitiesContext.Provider value={host.capabilities}>
          {children}
        </GenuiCapabilitiesContext.Provider>
      </GenuiStateContext.Provider>
    </GenuiDiagnosticsContext.Provider>
  );
  if (!includeSurfaceScope) return inner;
  return (
    <GenuiSurfaceScopeContext.Provider value={host.surfaceScope}>
      {inner}
    </GenuiSurfaceScopeContext.Provider>
  );
}
