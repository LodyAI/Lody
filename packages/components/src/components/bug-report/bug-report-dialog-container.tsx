import { collectClientDiagnostics } from '@/lib/client-diagnostics';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { MachineId } from '@lody/shared';
import { bugReportDialogOpenAtom, currentWorkspaceIdAtom, userAtom } from '@/atoms';
import { runtimeAtom } from '@/atoms/runtime';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { withoutEncryptedSharedMachines } from '@/lib/visible-machine-index';
import { useOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { readStoredAuthToken } from '@/lib/auth-bootstrap';
import { readChatLandingDefaults } from '@/lib/chat-landing-defaults';
import {
  attachClientDiagnostics,
  attachNativeDiagnostics,
  mintBugReportRequestToken,
  submitWebBugReport,
} from '@/lib/bug-report-api';
import { getIpcServices } from '@/lib/electron-ipc-client';
import {
  NATIVE_ENGINE_DIAGNOSTICS_MAX_BYTES,
  NativeEngineDiagnosticsSchema,
} from '@lody/cloud-api/native-engine-diagnostics';
import { toast } from '@/lib/toast';
import { appendClientBuildInfo } from '@/lib/client-build-info';
import { buildClientLogUploadWithin, recordClientLog } from '@/lib/client-log';
import {
  BugReportDialog,
  type BugReportMachineOption,
  type BugReportSubmitState,
} from './bug-report-dialog';

const CLIENT_LOG_UPLOAD_WAIT_MS = 5000;
const REPORT_TOAST = 'bug-report';

type PendingReport = {
  workspaceId: string;
  reporterUserId: string;
  bugReportId: string;
  diagnostics: string;
  withLogs: boolean;
  attachment: 'client' | 'native';
};

/**
 * The desktop's native engine diagnostics for an encrypted workspace, as the text
 * the dialog shows and sends. Anything outside the protocol's strict shape or
 * size is never offered.
 */
async function loadNativeDiagnosticsPreview(workspaceId: string): Promise<string | null> {
  const collect = getIpcServices()?.app.collectNativeDiagnostics;
  if (!collect) return null;
  const parsed = NativeEngineDiagnosticsSchema.safeParse(
    await collect(workspaceId).catch(() => null)
  );
  // Only a workspace this desktop actually runs on the engine has anything to show.
  if (!parsed.success || !parsed.data.workspace.attached) return null;
  const preview = JSON.stringify(parsed.data, null, 2);
  return new TextEncoder().encode(preview).byteLength <= NATIVE_ENGINE_DIAGNOSTICS_MAX_BYTES
    ? preview
    : null;
}

export function BugReportDialogContainer() {
  const { t } = useTranslation();
  const [open, setOpen] = useAtom(bugReportDialogOpenAtom);
  // Same machine source as the chat landing picker / sidebar: includes
  // machines shared with the team, not just the ones whose meta rooms this
  // client happens to have cached.
  const visibleMachineIndex = useVisibleMachineMetas();
  // Log collection uses ordinary machine RPC, which encrypted shared machines never offer.
  const visibleMachines = useMemo(
    () => withoutEncryptedSharedMachines(visibleMachineIndex.machines, visibleMachineIndex),
    [visibleMachineIndex]
  );
  const onlineMachineIds = useOnlineMachineIds();
  const user = useAtomValue(userAtom);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const runtime = useAtomValue(runtimeAtom);
  const contentMode = useAtomValue(workspaceContentModeAtom);
  const descriptor = contentMode?.workspaceId === workspaceId ? contentMode.descriptor : null;
  const reportMode: 'ordinary' | 'e2ee' | 'unknown' =
    workspaceId == null
      ? 'unknown'
      : (descriptor && 'contentMode' in descriptor && descriptor.contentMode === 'e2ee') ||
          (runtime?.workspaceId === workspaceId && runtime.contentMode === 'e2ee')
        ? 'e2ee'
        : descriptor &&
            (('contentMode' in descriptor &&
              descriptor.contentMode === 'plaintext' &&
              descriptor.contentModeVersion === 1) ||
              ('admission' in descriptor && descriptor.admission === 'legacy-unclassified'))
          ? 'ordinary'
          : 'unknown';
  const descriptionOnly = reportMode !== 'ordinary';
  const [state, setState] = useState<BugReportSubmitState>({ status: 'idle' });
  const openRef = useRef(open);
  openRef.current = open;
  const stateRef = useRef(state);
  stateRef.current = state;
  // Set while a toast brings the dialog back to show a report's outcome.
  const showing = useRef(false);
  // Encrypted workspaces may attach counts-only native diagnostics, previewed and
  // included by default: the user sees the exact text and can leave it out.
  const [nativePreview, setNativePreview] = useState<{
    workspaceId: string;
    text: string;
  } | null>(null);
  const [nativeIncluded, setNativeIncluded] = useState(true);
  useEffect(() => {
    setNativePreview(null);
    setNativeIncluded(true);
    if (!open || reportMode !== 'e2ee' || !workspaceId) return undefined;
    let active = true;
    void loadNativeDiagnosticsPreview(workspaceId).then((text) => {
      if (active && text) setNativePreview({ workspaceId, text });
    });
    return () => {
      active = false;
    };
  }, [open, reportMode, workspaceId]);
  const nativeDiagnostics =
    nativePreview && nativePreview.workspaceId === workspaceId ? nativePreview.text : null;
  const pendingReport = useRef<PendingReport | null>(null);
  const submitting = useRef(false);
  const submissionGeneration = useRef(0);
  const attachment = useRef<AbortController | null>(null);

  const cancelSubmission = useCallback(() => {
    submissionGeneration.current += 1;
    toast.dismiss(REPORT_TOAST);
    submitting.current = false;
    const active = attachment.current;
    attachment.current = null;
    active?.abort();
    pendingReport.current = null;
  }, []);

  useEffect(() => {
    setState({ status: 'idle' });
    return cancelSubmission;
  }, [workspaceId, user?.id, cancelSubmission]);

  const show = useCallback(() => {
    toast.dismiss(REPORT_TOAST);
    showing.current = true;
    setOpen(true);
  }, [setOpen]);

  // Any other way in starts a new report once the previous one is filed. Its
  // diagnostics finish uploading; only their status has nowhere left to show.
  useEffect(() => {
    if (!open) return;
    if (!showing.current && stateRef.current.status === 'success') {
      attachment.current = null;
      pendingReport.current = null;
      setState({ status: 'idle' });
    }
    showing.current = false;
  }, [open]);

  // The dialog closed on submit, so a toast carries the outcome and the way back.
  const reportOutcome = useCallback(
    (outcome: { error: string } | { filed: true }) => {
      if (openRef.current) toast.dismiss(REPORT_TOAST);
      else if ('error' in outcome)
        toast.error(outcome.error, {
          id: REPORT_TOAST,
          duration: 0,
          action: { label: t('common.edit', 'Edit'), onClick: show },
        });
      else
        toast.success(t('bugReport.successTitle', 'Bug report uploaded'), {
          id: REPORT_TOAST,
          action: { label: t('common.view', 'View'), onClick: show },
        });
    },
    [show, t]
  );

  const uploadDiagnostics = useCallback(
    async (report: PendingReport) => {
      attachment.current?.abort();
      const controller = new AbortController();
      attachment.current = controller;
      pendingReport.current = report;
      const saved = {
        status: 'success' as const,
        bugReportId: report.bugReportId,
        withLogs: report.withLogs,
        attachment: report.attachment,
      };
      // The report is already durable. Optional diagnostics must never hold its ID
      // or dismissal hostage, including during a retry.
      setState({ ...saved, clientDiagnostics: 'uploading' });
      reportOutcome({ filed: true });
      let attached = false;
      try {
        const attach =
          report.attachment === 'native' ? attachNativeDiagnostics : attachClientDiagnostics;
        attached = (
          await attach({
            workspaceId: report.workspaceId,
            bugReportId: report.bugReportId,
            diagnostics: report.diagnostics,
            sessionToken: readStoredAuthToken() ?? '',
            signal: controller.signal,
          })
        ).ok;
      } catch {
        // A missing host capability must not undo an already-created report either.
      }
      if (attachment.current !== controller) return;
      attachment.current = null;
      if (attached) pendingReport.current = null;
      setState({ ...saved, clientDiagnostics: attached ? 'uploaded' : 'failed' });
      if (!attached && !openRef.current)
        toast.error(
          report.attachment === 'native'
            ? t('bugReport.nativeDiagnosticsFailed')
            : t('bugReport.clientDiagnosticsFailed'),
          { id: REPORT_TOAST, action: { label: t('common.view', 'View'), onClick: show } }
        );
    },
    [reportOutcome, show, t]
  );

  // Offline machines cannot answer the log-upload RPC, so they are not listed.
  const machines = useMemo<BugReportMachineOption[]>(() => {
    const options: BugReportMachineOption[] = [];
    if (descriptionOnly) return options;
    for (const [id, meta] of visibleMachines) {
      if (!onlineMachineIds.has(id)) continue;
      options.push({ id, name: meta.name || id });
    }
    return options.sort((a, b) => a.name.localeCompare(b.name));
  }, [descriptionOnly, visibleMachines, onlineMachineIds]);

  // Preselect the user's most recently used machine (the chat-landing default
  // persisted per workspace) when it is online; otherwise fall back to any
  // online machine. With no online machine the report defaults to
  // client diagnostics only.
  const initialMachineId = useMemo<MachineId | null>(() => {
    if (machines.length === 0) {
      return null;
    }
    const lastUsedMachineId = readChatLandingDefaults(workspaceId)?.machineId ?? null;
    const lastUsed = machines.find((machine) => machine.id === lastUsedMachineId);
    return (lastUsed ?? machines[0])?.id ?? null;
  }, [machines, workspaceId]);

  const settle = useCallback(
    (next: Extract<BugReportSubmitState, { status: 'success' | 'error' }>) => {
      setState(next);
      reportOutcome(next.status === 'error' ? { error: next.message } : { filed: true });
    },
    [reportOutcome]
  );

  const handleSubmit = useCallback(
    async ({ machineId, description }: { machineId: MachineId | null; description: string }) => {
      const reporterUserId = user?.id;
      if (!reporterUserId || !workspaceId) {
        setState({
          status: 'error',
          message: t('bugReport.notReady', 'Workspace connection is not ready yet.'),
        });
        return;
      }
      if (submitting.current) return;
      submitting.current = true;
      const generation = ++submissionGeneration.current;
      const isCurrent = () => submissionGeneration.current === generation;
      setState({ status: 'submitting' });
      setOpen(false);
      toast(
        machineId != null
          ? t('bugReport.submitting', 'Uploading logs...')
          : t('bugReport.submittingNoLogs', 'Submitting...'),
        { id: REPORT_TOAST, duration: 0 }
      );
      const finish = (bugReportId: string, withLogs: boolean) => {
        if (isCurrent())
          void uploadDiagnostics({
            workspaceId,
            reporterUserId,
            bugReportId,
            diagnostics,
            withLogs,
            attachment: 'client',
          });
      };
      let diagnostics: string;
      try {
        const reportDescription = appendClientBuildInfo(description);
        if (descriptionOnly) {
          const result = await submitWebBugReport({
            workspaceId,
            description: reportDescription,
            sessionToken: readStoredAuthToken() ?? '',
          });
          if (!isCurrent()) return;
          if (result.ok && reportMode === 'e2ee' && nativeDiagnostics && nativeIncluded) {
            void uploadDiagnostics({
              workspaceId,
              reporterUserId,
              bugReportId: result.bugReportId,
              diagnostics: nativeDiagnostics,
              withLogs: false,
              attachment: 'native',
            });
            return;
          }
          settle(
            result.ok
              ? {
                  status: 'success',
                  bugReportId: result.bugReportId,
                  withLogs: false,
                  clientDiagnostics: 'omitted',
                }
              : { status: 'error', message: result.error }
          );
          return;
        }
        diagnostics = await collectClientDiagnostics();
        if (!isCurrent()) return;

        if (machineId == null) {
          const result = await submitWebBugReport({
            workspaceId,
            description: reportDescription,
            sessionToken: readStoredAuthToken() ?? '',
          });
          if (!isCurrent()) return;
          if (result.ok) {
            finish(result.bugReportId, false);
          } else {
            settle({ status: 'error', message: result.error });
          }
          return;
        }

        if (!runtime) {
          settle({
            status: 'error',
            message: t('bugReport.notReady', 'Workspace connection is not ready yet.'),
          });
          return;
        }
        const minted = await mintBugReportRequestToken({
          workspaceId,
          machineId,
          sessionToken: readStoredAuthToken() ?? '',
        });
        if (!isCurrent()) return;
        if (!minted.ok) {
          settle({ status: 'error', message: minted.error });
          return;
        }
        recordClientLog('info', 'bug_report.submitting', undefined, { machineId });
        const clientLog = await buildClientLogUploadWithin(CLIENT_LOG_UPLOAD_WAIT_MS);
        if (!isCurrent()) return;
        const response = await runtime.requestMachineBugReport(
          machineId,
          {
            description: reportDescription,
            reporterUserId,
            requestToken: minted.requestToken,
            ...(clientLog ? { clientLog } : {}),
          },
          { timeoutMs: 120_000 }
        );
        if (!isCurrent()) return;
        if (response?.success && response.bugReportId) {
          finish(response.bugReportId, true);
          return;
        }
        settle({
          status: 'error',
          message:
            response?.error ??
            t(
              'bugReport.timeoutError',
              'The machine did not respond. Make sure it is online and try again.'
            ),
        });
      } catch (error) {
        if (isCurrent())
          settle({
            status: 'error',
            message: error instanceof Error ? error.message : String(error),
          });
      } finally {
        if (isCurrent()) submitting.current = false;
      }
    },
    [
      descriptionOnly,
      runtime,
      t,
      user?.id,
      workspaceId,
      uploadDiagnostics,
      settle,
      setOpen,
      reportMode,
      nativeDiagnostics,
      nativeIncluded,
    ]
  );

  const handleClose = useCallback(() => {
    setOpen(false);
    // A report on its way keeps going; its toast still says how it ended.
    if (submitting.current) return;
    cancelSubmission();
    setState({ status: 'idle' });
  }, [setOpen, cancelSubmission]);

  return (
    <BugReportDialog
      open={open}
      machines={machines}
      initialMachineId={initialMachineId}
      descriptionOnly={
        descriptionOnly ? (reportMode === 'e2ee' ? 'encrypted' : 'pending') : undefined
      }
      state={state}
      {...(nativeDiagnostics
        ? {
            nativeDiagnostics: {
              preview: nativeDiagnostics,
              included: nativeIncluded,
              onIncludedChange: setNativeIncluded,
            },
          }
        : {})}
      onSubmit={(args) => {
        void handleSubmit(args);
      }}
      onClose={handleClose}
      onRetryClientDiagnostics={() => {
        const report = pendingReport.current;
        if (
          report &&
          !attachment.current &&
          report.workspaceId === workspaceId &&
          report.reporterUserId === user?.id
        )
          void uploadDiagnostics(report);
      }}
    />
  );
}
