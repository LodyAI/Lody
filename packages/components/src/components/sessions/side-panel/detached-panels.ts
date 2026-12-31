import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import type {
  CommentReferencePayload,
  SessionId,
  VisualAnnotationReferencePayload,
  WorkspaceId,
} from '@lody/shared';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import type { DocumentSelection } from '@/lib/document-selection';
import { getPublicBrowserBridge } from '@/lib/electron-ipc-client';
import type { PopupWindowTarget } from '@/lib/popup-window-context';
import {
  persistOffSessionDetachedClose,
  persistOffSessionDetachedRedock,
  persistOffSessionDetachedRename,
} from '@/lib/session-draft-tabs';
import {
  toPublicBrowserId,
  type SessionBrowserUrlNavigationRequest,
} from '../session-browser-panel';
import {
  clearDevicePreviewForScope,
  clearDevicePreviewOutsideWorkspace,
} from '../ios-simulator/device-preview-cache';
import type { SessionFileSaveViewState } from '../session-file-content-view';
import type { ActivePrTab, SelectedPrTab } from '../pr-tab-target';
import {
  closeDetachedPopupProgrammatically,
  focusDetachedPopup,
  markDetachedPopupProgrammaticClose,
  openDetachedPopup,
  wasDetachedPopupProgrammaticallyClosed,
  type DetachPanelWindowCoords,
} from './detached-popup-transport';
import {
  clearFileViewerScrollTop,
  clearFileViewerUnsavedDraft,
  clearFileViewerViewStateForSession,
  clearFileViewerViewStateOutsideWorkspace,
} from './file-viewer-view-state-cache';
import type { ViewerTab } from './model';
import {
  SIDE_PANEL_REGISTRY,
  type SessionScopedDetachedKind,
  type WorkspacePersistentDetachedKind,
} from './registry';

export type WorkspaceDetachedPanelPayload =
  | {
      readonly kind: 'file';
      readonly tab: Extract<ViewerTab, { type: 'file' }>;
    }
  | {
      readonly kind: 'diff';
      readonly tab: Extract<ViewerTab, { type: 'diff' }>;
    }
  | {
      readonly kind: 'attachment';
      readonly tab: Extract<ViewerTab, { type: 'attachment' }>;
    }
  | {
      readonly kind: 'pr';
      readonly prTab: ActivePrTab;
      readonly prSessionId?: SessionId;
      readonly actionSessionId: SessionId | null;
    }
  | { readonly kind: 'files' }
  | { readonly kind: 'changes' }
  | {
      readonly kind: 'browser';
      readonly urlNavigationRequest?: SessionBrowserUrlNavigationRequest | null;
    }
  | { readonly kind: 'ios-simulator'; readonly isPrimary: boolean }
  | { readonly kind: 'android-emulator'; readonly isPrimary: boolean };

type WorkspaceDetachedPanelRecordFor<P extends WorkspaceDetachedPanelPayload> =
  PopupWindowTarget & {
    readonly key: string;
    readonly workspaceId: WorkspaceId;
    readonly workspaceSlug: string;
    readonly runtime: WorkspaceRuntime;
    readonly rootSessionId: SessionId;
    readonly subjectSessionId: SessionId;
    readonly tabId: string;
    readonly kind: P['kind'];
    readonly payload: P;
    readonly rootLabel: string;
    readonly dynamicLabel: string | null;
    readonly sessionTitle: string;
    readonly repoName: string | null;
    readonly drillStack: readonly ViewerTab[];
    readonly saveStates: Readonly<Record<string, SessionFileSaveViewState>>;
  };

/**
 * Discriminated union tying `record.kind` strictly to `record.payload.kind` so
 * mismatched kind/payload pairs are unrepresentable at compile time.
 */
export type WorkspaceDetachedPanelRecord = WorkspaceDetachedPanelPayload extends infer P
  ? P extends WorkspaceDetachedPanelPayload
    ? WorkspaceDetachedPanelRecordFor<P>
    : never
  : never;

export type DetachedPanelScopeKey = {
  readonly workspaceId: WorkspaceId;
  readonly rootSessionId: SessionId;
  readonly tabId: string;
};

export type DetachedBrowserUrlNavigationParams = {
  readonly subjectSessionId: SessionId;
  readonly url: string;
  readonly fromPage?: boolean;
};

export type PendingSessionRedockRequest = {
  readonly workspaceId: WorkspaceId;
  readonly rootSessionId: SessionId;
  readonly selectTabId: string;
  readonly ensureTabId: string;
  readonly kind: WorkspacePersistentDetachedKind;
  readonly viewerTabsToUpsert: readonly ViewerTab[];
  readonly prTab?: SelectedPrTab;
};

export type ActiveSessionDetachedBridge = {
  readonly workspaceId: WorkspaceId;
  readonly rootSessionId: SessionId;
  readonly dockTab: (params: {
    readonly tabId: string;
    readonly kind: WorkspacePersistentDetachedKind;
    readonly selectTabId: string;
    readonly viewerTabsToUpsert: readonly ViewerTab[];
    readonly prTab?: SelectedPrTab;
  }) => void;
  /**
   * Called after an explicit OS close of a clean detached window while the
   * owning session is mounted. Native views and caches have ALREADY been
   * released by the store, so the bridge must only remove tab state without
   * prompting or destroying native views a second time.
   */
  readonly onUserClosedCleanTab: (tabId: string, kind: WorkspacePersistentDetachedKind) => void;
  readonly onUserClosedDirtyTab: (params: {
    readonly tabId: string;
    readonly kind: WorkspacePersistentDetachedKind;
    readonly selectTabId: string;
    readonly viewerTabsToUpsert: readonly ViewerTab[];
  }) => void;
  readonly addDocumentSelection?: (selection: DocumentSelection) => boolean;
  readonly addCommentReference?: (reference: CommentReferencePayload) => boolean;
  readonly addVisualAnnotationReference?: (reference: VisualAnnotationReferencePayload) => boolean;
  readonly toggleVisualAnnotationReference?: (
    reference: VisualAnnotationReferencePayload
  ) => boolean;
  readonly attachSimulatorScreenshot?: (targetSessionId: SessionId, file: File) => boolean;
  readonly openPrTab?: (target: SelectedPrTab) => void;
  readonly syncSaveState?: (tabId: string, state: SessionFileSaveViewState) => void;
  readonly setDynamicLabel?: (tabId: string, label: string | null) => void;
};

export type OffSessionDirtyCloseNotice = {
  readonly workspaceSlug: string;
  readonly rootSessionId: SessionId;
  readonly fileLabels: readonly string[];
};

export type DockNavigateRequest = {
  readonly workspaceSlug: string;
  readonly rootSessionId: SessionId;
  readonly prTab?: SelectedPrTab;
};

export type DetachedCloseReason =
  | 'dock-back'
  | 'user-close-dirty'
  | 'user-close-clean'
  | 'session-tab-close'
  | 'session-revoked'
  | 'permission-revoked'
  | 'workspace-switch'
  | 'host-unmount'
  | 'opener-pagehide';

type WorkspaceScopeState =
  | { readonly kind: 'none'; readonly epoch: number }
  | {
      readonly kind: 'active';
      readonly workspaceId: WorkspaceId;
      readonly runtime: WorkspaceRuntime;
      readonly epoch: number;
    };

type Listener = () => void;

const recordKeyOf = (scope: DetachedPanelScopeKey): string =>
  `${scope.workspaceId}::${scope.rootSessionId}::${scope.tabId}`;

const sessionScopeKeyOf = (workspaceId: WorkspaceId, rootSessionId: SessionId): string =>
  `${workspaceId}::${rootSessionId}`;

function collectDirtyTabs(record: WorkspaceDetachedPanelRecord): {
  readonly rootDirty: boolean;
  readonly dirtyDrilledFiles: Extract<ViewerTab, { type: 'file' }>[];
} {
  const rootDirty = record.kind === 'file' && record.saveStates[record.tabId]?.dirty === true;
  const dirtyDrilledFiles = record.drillStack.filter(
    (tab): tab is Extract<ViewerTab, { type: 'file' }> =>
      tab.type === 'file' && record.saveStates[tab.id]?.dirty === true
  );
  return { rootDirty, dirtyDrilledFiles };
}

function buildRedockBundle(record: WorkspaceDetachedPanelRecord): {
  readonly selectTabId: string;
  readonly viewerTabsToUpsert: readonly ViewerTab[];
  readonly prTab?: SelectedPrTab;
} {
  const { dirtyDrilledFiles } = collectDirtyTabs(record);
  const activeDrilled =
    record.drillStack.length > 0 ? record.drillStack[record.drillStack.length - 1]! : null;
  const viewerTabsToUpsert: ViewerTab[] = [];
  const upsert = (tab: ViewerTab) => {
    if (!viewerTabsToUpsert.some((existing) => existing.id === tab.id)) {
      viewerTabsToUpsert.push(tab);
    }
  };
  if (
    record.payload.kind === 'file' ||
    record.payload.kind === 'diff' ||
    record.payload.kind === 'attachment'
  ) {
    upsert(record.payload.tab);
  }
  for (const dirtyFile of dirtyDrilledFiles) {
    upsert(dirtyFile);
  }
  if (activeDrilled) {
    upsert(activeDrilled);
  }
  return {
    selectTabId: activeDrilled ? activeDrilled.id : record.tabId,
    viewerTabsToUpsert,
    ...(record.payload.kind === 'pr' ? { prTab: record.payload.prTab } : {}),
  };
}

/**
 * Single authoritative lifecycle controller for workspace-persistent detached
 * side-panel windows.
 *
 * Key runtime invariants:
 * - Every open fences against `(workspaceScope.epoch, sessionRevocationEpoch)`
 *   after async Electron IPC so leaving a workspace or revoking a session can
 *   never leave a zombie popup.
 * - Every close flows through `closeRecord` / `closeMany` with an explicit
 *   `DetachedCloseReason`, ensuring native `PublicBrowser` views, device-preview
 *   caches, and view-state caches are preserved on Dock Back and released on
 *   clean close, revocation, workspace switch, or host unmount.
 * - Programmatic closes allocate a fresh snapshot and `flushSync`-emit BEFORE
 *   `popup.close()`, so even the last window unmounts cleanly inside its own
 *   popup document before teardown.
 */
class WorkspaceDetachedPanelsStore {
  private records: WorkspaceDetachedPanelRecord[] = [];
  private snapshot: readonly WorkspaceDetachedPanelRecord[] = [];
  private readonly listeners = new Set<Listener>();
  private readonly dockNavigateListeners = new Set<(req: DockNavigateRequest) => void>();
  private readonly dirtyCloseListeners = new Set<(notice: OffSessionDirtyCloseNotice) => void>();
  private readonly activeBridges = new Map<string, ActiveSessionDetachedBridge>();
  private readonly pendingRedocks = new Map<string, PendingSessionRedockRequest[]>();
  private readonly openingKeys = new Set<string>();
  private readonly closingKeys = new Set<string>();
  private readonly sessionEpochs = new Map<string, number>();
  private browserUrlNavigationSeq = 0;
  private workspaceScope: WorkspaceScopeState = { kind: 'none', epoch: 0 };

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): readonly WorkspaceDetachedPanelRecord[] => this.snapshot;

  subscribeDockNavigate = (listener: (req: DockNavigateRequest) => void): (() => void) => {
    this.dockNavigateListeners.add(listener);
    return () => this.dockNavigateListeners.delete(listener);
  };

  subscribeDirtyCloseNotice = (
    listener: (notice: OffSessionDirtyCloseNotice) => void
  ): (() => void) => {
    this.dirtyCloseListeners.add(listener);
    return () => this.dirtyCloseListeners.delete(listener);
  };

  private emit(): void {
    // Always allocate a new array reference so `useSyncExternalStore` observes
    // transitions synchronously (including emptying the final record).
    this.snapshot = [...this.records];
    for (const listener of this.listeners) {
      listener();
    }
  }

  private emitFlushSync(): void {
    flushSync(() => {
      this.emit();
    });
  }

  private getSessionEpoch(workspaceId: WorkspaceId, rootSessionId: SessionId): number {
    return this.sessionEpochs.get(sessionScopeKeyOf(workspaceId, rootSessionId)) ?? 0;
  }

  private bumpSessionEpoch(workspaceId: WorkspaceId, rootSessionId: SessionId): void {
    const key = sessionScopeKeyOf(workspaceId, rootSessionId);
    this.sessionEpochs.set(key, (this.sessionEpochs.get(key) ?? 0) + 1);
  }

  private releaseRecordResources(
    record: WorkspaceDetachedPanelRecord,
    options: { readonly clearViewState: boolean }
  ): void {
    if (record.kind === 'browser') {
      void getPublicBrowserBridge()
        ?.destroy(toPublicBrowserId(record.subjectSessionId, record.tabId))
        .catch(() => undefined);
    } else if (record.kind === 'ios-simulator' || record.kind === 'android-emulator') {
      clearDevicePreviewForScope({
        platform: record.kind === 'ios-simulator' ? 'ios' : 'android',
        workspaceId: record.workspaceId,
        sessionId: record.subjectSessionId,
        instanceId: record.tabId,
      });
    } else if (options.clearViewState && record.payload.kind === 'file') {
      clearFileViewerScrollTop(record.subjectSessionId, record.payload.tab.filePath);
      clearFileViewerUnsavedDraft(record.subjectSessionId, record.payload.tab.filePath);
    }
  }

  private enqueuePendingRedock(request: PendingSessionRedockRequest): void {
    const scopeKey = sessionScopeKeyOf(request.workspaceId, request.rootSessionId);
    const existing = this.pendingRedocks.get(scopeKey) ?? [];
    const filtered = existing.filter((item) => item.ensureTabId !== request.ensureTabId);
    filtered.push(request);
    this.pendingRedocks.set(scopeKey, filtered);
  }

  setWorkspaceScope(
    scope: { readonly workspaceId: WorkspaceId; readonly runtime: WorkspaceRuntime } | null
  ): void {
    if (scope === null) {
      if (this.workspaceScope.kind === 'none') return;
      this.workspaceScope = { kind: 'none', epoch: this.workspaceScope.epoch + 1 };
      this.closeMany(() => true, 'workspace-switch');
      this.pendingRedocks.clear();
      clearFileViewerViewStateOutsideWorkspace(null);
      clearDevicePreviewOutsideWorkspace(null);
      return;
    }

    if (
      this.workspaceScope.kind === 'active' &&
      this.workspaceScope.workspaceId === scope.workspaceId &&
      this.workspaceScope.runtime === scope.runtime
    ) {
      return;
    }

    this.workspaceScope = {
      kind: 'active',
      workspaceId: scope.workspaceId,
      runtime: scope.runtime,
      epoch: this.workspaceScope.epoch + 1,
    };
    this.closeMany(
      (record) => record.workspaceId !== scope.workspaceId || record.runtime !== scope.runtime,
      'workspace-switch'
    );
    for (const [scopeKey, queue] of this.pendingRedocks) {
      if (queue.some((item) => item.workspaceId !== scope.workspaceId)) {
        this.pendingRedocks.delete(scopeKey);
      }
    }
    clearFileViewerViewStateOutsideWorkspace(scope.workspaceId);
    clearDevicePreviewOutsideWorkspace(scope.workspaceId);
  }

  registerActiveBridge(bridge: ActiveSessionDetachedBridge): () => void {
    const scopeKey = sessionScopeKeyOf(bridge.workspaceId, bridge.rootSessionId);
    this.activeBridges.set(scopeKey, bridge);
    return () => {
      if (this.activeBridges.get(scopeKey) === bridge) {
        this.activeBridges.delete(scopeKey);
      }
    };
  }

  getActiveBridge(
    workspaceId: WorkspaceId,
    rootSessionId: SessionId
  ): ActiveSessionDetachedBridge | null {
    return this.activeBridges.get(sessionScopeKeyOf(workspaceId, rootSessionId)) ?? null;
  }

  consumePendingRedocks(
    workspaceId: WorkspaceId,
    rootSessionId: SessionId
  ): readonly PendingSessionRedockRequest[] {
    const scopeKey = sessionScopeKeyOf(workspaceId, rootSessionId);
    const queued = this.pendingRedocks.get(scopeKey);
    if (!queued || queued.length === 0) return [];
    this.pendingRedocks.delete(scopeKey);
    return queued;
  }

  getRecord(scope: DetachedPanelScopeKey): WorkspaceDetachedPanelRecord | null {
    const key = recordKeyOf(scope);
    return this.records.find((record) => record.key === key) ?? null;
  }

  focusTab(scope: DetachedPanelScopeKey): boolean {
    const existing = this.getRecord(scope);
    if (!existing) return false;
    return focusDetachedPopup(existing);
  }

  async openPanel(params: {
    readonly workspaceId: WorkspaceId;
    readonly workspaceSlug: string;
    readonly runtime: WorkspaceRuntime;
    readonly rootSessionId: SessionId;
    readonly subjectSessionId: SessionId;
    readonly tabId: string;
    readonly title: string;
    readonly rootLabel: string;
    readonly dynamicLabel?: string | null;
    readonly sessionTitle: string;
    readonly repoName: string | null;
    readonly payload: WorkspaceDetachedPanelPayload;
    readonly coords?: DetachPanelWindowCoords;
  }): Promise<boolean> {
    const scope: DetachedPanelScopeKey = {
      workspaceId: params.workspaceId,
      rootSessionId: params.rootSessionId,
      tabId: params.tabId,
    };
    if (this.focusTab(scope)) return true;

    if (
      this.workspaceScope.kind !== 'active' ||
      this.workspaceScope.workspaceId !== params.workspaceId ||
      this.workspaceScope.runtime !== params.runtime
    ) {
      return false;
    }

    const key = recordKeyOf(scope);
    if (this.openingKeys.has(key)) return false;
    this.openingKeys.add(key);

    const openWorkspaceEpoch = this.workspaceScope.epoch;
    const openSessionEpoch = this.getSessionEpoch(params.workspaceId, params.rootSessionId);
    const isStillValid = () =>
      this.workspaceScope.kind === 'active' &&
      this.workspaceScope.epoch === openWorkspaceEpoch &&
      this.workspaceScope.workspaceId === params.workspaceId &&
      this.workspaceScope.runtime === params.runtime &&
      this.getSessionEpoch(params.workspaceId, params.rootSessionId) === openSessionEpoch;

    try {
      const target = await openDetachedPopup({
        kind: params.payload.kind,
        title: params.title,
        browserWindowName: `lody-panel-${params.workspaceId}-${params.rootSessionId}-${params.tabId}`,
        coords: params.coords,
        isStillValid,
      });
      if (!target) return false;

      const record = {
        ...target,
        key,
        workspaceId: params.workspaceId,
        workspaceSlug: params.workspaceSlug,
        runtime: params.runtime,
        rootSessionId: params.rootSessionId,
        subjectSessionId: params.subjectSessionId,
        tabId: params.tabId,
        kind: params.payload.kind,
        payload: params.payload,
        rootLabel: params.rootLabel,
        dynamicLabel: params.dynamicLabel ?? null,
        sessionTitle: params.sessionTitle,
        repoName: params.repoName,
        drillStack: [],
        saveStates: {},
      } as WorkspaceDetachedPanelRecord;

      target.popup.addEventListener(
        'pagehide',
        () => {
          const wasProgrammatic = wasDetachedPopupProgrammaticallyClosed(target.popup);
          const current = this.records.find((item) => item.popup === target.popup);
          if (!current || this.closingKeys.has(current.key)) return;
          if (wasProgrammatic || !isStillValid()) {
            this.closeRecordInternal(current, 'opener-pagehide', { alreadyClosingPopup: true });
            return;
          }
          const { rootDirty, dirtyDrilledFiles } = collectDirtyTabs(current);
          const shouldRedock =
            rootDirty ||
            dirtyDrilledFiles.length > 0 ||
            SIDE_PANEL_REGISTRY[current.kind].redockOnDetachedClose;
          this.closeRecordInternal(
            current,
            shouldRedock ? 'user-close-dirty' : 'user-close-clean',
            { alreadyClosingPopup: true }
          );
        },
        { once: true }
      );

      this.records = [...this.records.filter((item) => item.key !== key), record];
      this.emit();
      return true;
    } catch (error) {
      console.error('Failed to detach workspace-persistent side panel', {
        tabId: params.tabId,
        kind: params.payload.kind,
        error,
      });
      return false;
    } finally {
      this.openingKeys.delete(key);
    }
  }

  /**
   * Single authoritative close transition for a detached panel record.
   */
  closeRecord(
    scope: DetachedPanelScopeKey,
    reason: Extract<DetachedCloseReason, 'dock-back' | 'session-tab-close' | 'permission-revoked'>
  ): void {
    const existing = this.getRecord(scope);
    if (!existing) return;
    this.closeRecordInternal(existing, reason, { alreadyClosingPopup: false });
  }

  dockBack(scope: DetachedPanelScopeKey): void {
    this.closeRecord(scope, 'dock-back');
  }

  closeForSession(workspaceId: WorkspaceId, rootSessionId: SessionId): void {
    this.bumpSessionEpoch(workspaceId, rootSessionId);
    const affectedSubjectSessionIds = new Set<SessionId>([rootSessionId]);
    for (const record of this.records) {
      if (record.workspaceId === workspaceId && record.rootSessionId === rootSessionId) {
        affectedSubjectSessionIds.add(record.subjectSessionId);
      }
    }
    this.closeMany(
      (record) => record.workspaceId === workspaceId && record.rootSessionId === rootSessionId,
      'session-revoked'
    );
    this.pendingRedocks.delete(sessionScopeKeyOf(workspaceId, rootSessionId));
    for (const sessionId of affectedSubjectSessionIds) {
      clearFileViewerViewStateForSession(sessionId);
      clearDevicePreviewForScope({ workspaceId, sessionId });
    }
  }

  closeAllForHostTeardown(reason: 'opener-pagehide' | 'host-unmount'): void {
    if (reason === 'host-unmount') {
      this.workspaceScope = { kind: 'none', epoch: this.workspaceScope.epoch + 1 };
    }
    this.closeMany(() => true, reason);
    if (reason === 'host-unmount') {
      this.pendingRedocks.clear();
      clearFileViewerViewStateOutsideWorkspace(null);
      clearDevicePreviewOutsideWorkspace(null);
    }
  }

  private closeMany(
    predicate: (record: WorkspaceDetachedPanelRecord) => boolean,
    reason: Exclude<DetachedCloseReason, 'dock-back' | 'user-close-dirty' | 'user-close-clean'>
  ): void {
    const toClose = this.records.filter(predicate);
    if (toClose.length === 0) return;

    for (const record of toClose) {
      this.closingKeys.add(record.key);
      markDetachedPopupProgrammaticClose(record.popup);
    }
    this.records = this.records.filter((record) => !predicate(record));
    this.emitFlushSync();

    const releaseResources = reason !== 'opener-pagehide';
    for (const record of toClose) {
      try {
        closeDetachedPopupProgrammatically(record.popup);
        if (releaseResources) {
          this.releaseRecordResources(record, { clearViewState: true });
        }
      } finally {
        this.closingKeys.delete(record.key);
      }
    }
  }

  private closeRecordInternal(
    record: WorkspaceDetachedPanelRecord,
    reason: DetachedCloseReason,
    options: { readonly alreadyClosingPopup: boolean }
  ): void {
    if (this.closingKeys.has(record.key)) return;
    this.closingKeys.add(record.key);

    try {
      if (!options.alreadyClosingPopup) {
        markDetachedPopupProgrammaticClose(record.popup);
      }
      this.records = this.records.filter((item) => item.key !== record.key);
      this.emitFlushSync();
      if (!options.alreadyClosingPopup) {
        closeDetachedPopupProgrammatically(record.popup);
      }

      if (reason === 'dock-back') {
        const bundle = buildRedockBundle(record);
        const bridge = this.getActiveBridge(record.workspaceId, record.rootSessionId);
        if (bridge) {
          bridge.dockTab({
            tabId: record.tabId,
            kind: record.kind,
            selectTabId: bundle.selectTabId,
            viewerTabsToUpsert: bundle.viewerTabsToUpsert,
            ...(bundle.prTab ? { prTab: bundle.prTab } : {}),
          });
        } else {
          persistOffSessionDetachedRedock(record.rootSessionId, {
            tabId: record.tabId,
            kind: record.kind,
            selectTabId: bundle.selectTabId,
            viewerTabsToUpsert: bundle.viewerTabsToUpsert,
            openSidebar: true,
          });
          this.enqueuePendingRedock({
            workspaceId: record.workspaceId,
            rootSessionId: record.rootSessionId,
            selectTabId: bundle.selectTabId,
            ensureTabId: record.tabId,
            kind: record.kind,
            viewerTabsToUpsert: bundle.viewerTabsToUpsert,
            ...(bundle.prTab ? { prTab: bundle.prTab } : {}),
          });
          for (const listener of this.dockNavigateListeners) {
            listener({
              workspaceSlug: record.workspaceSlug,
              rootSessionId: record.rootSessionId,
              ...(bundle.prTab ? { prTab: bundle.prTab } : {}),
            });
          }
        }
        return;
      }

      if (reason === 'user-close-dirty') {
        const { rootDirty, dirtyDrilledFiles } = collectDirtyTabs(record);
        const viewerTabsToUpsert: ViewerTab[] = [];
        if (rootDirty && record.payload.kind === 'file') {
          viewerTabsToUpsert.push(record.payload.tab);
        }
        for (const dirtyFile of dirtyDrilledFiles) {
          if (!viewerTabsToUpsert.some((existing) => existing.id === dirtyFile.id)) {
            viewerTabsToUpsert.push(dirtyFile);
          }
        }
        const selectTabId = dirtyDrilledFiles[dirtyDrilledFiles.length - 1]?.id ?? record.tabId;
        const bridge = this.getActiveBridge(record.workspaceId, record.rootSessionId);
        if (bridge) {
          bridge.onUserClosedDirtyTab({
            tabId: record.tabId,
            kind: record.kind,
            selectTabId,
            viewerTabsToUpsert,
          });
        } else {
          persistOffSessionDetachedRedock(record.rootSessionId, {
            tabId: record.tabId,
            kind: record.kind,
            selectTabId,
            viewerTabsToUpsert,
            openSidebar: false,
          });
          this.enqueuePendingRedock({
            workspaceId: record.workspaceId,
            rootSessionId: record.rootSessionId,
            selectTabId,
            ensureTabId: record.tabId,
            kind: record.kind,
            viewerTabsToUpsert,
          });
          const fileLabels = viewerTabsToUpsert.map((tab) => tab.label);
          for (const listener of this.dirtyCloseListeners) {
            listener({
              workspaceSlug: record.workspaceSlug,
              rootSessionId: record.rootSessionId,
              fileLabels,
            });
          }
        }
        return;
      }

      if (reason === 'user-close-clean') {
        this.releaseRecordResources(record, { clearViewState: true });
        const bridge = this.getActiveBridge(record.workspaceId, record.rootSessionId);
        if (bridge) {
          bridge.onUserClosedCleanTab(record.tabId, record.kind);
        } else {
          persistOffSessionDetachedClose(record.rootSessionId, record.tabId, record.kind);
        }
        return;
      }

      if (reason !== 'opener-pagehide') {
        this.releaseRecordResources(record, { clearViewState: true });
      }
    } finally {
      this.closingKeys.delete(record.key);
    }
  }

  pushDrillTab(scope: DetachedPanelScopeKey, tab: ViewerTab): void {
    const key = recordKeyOf(scope);
    let changed = false;
    this.records = this.records.map((record) => {
      if (record.key !== key) return record;
      changed = true;
      return {
        ...record,
        drillStack: [...record.drillStack.filter((item) => item.id !== tab.id), tab],
      };
    });
    if (changed) this.emit();
  }

  popDrillTab(scope: DetachedPanelScopeKey): void {
    const key = recordKeyOf(scope);
    let changed = false;
    this.records = this.records.map((record) => {
      if (record.key !== key || record.drillStack.length === 0) return record;
      changed = true;
      return { ...record, drillStack: record.drillStack.slice(0, -1) };
    });
    if (changed) this.emit();
  }

  setSaveState(
    scope: DetachedPanelScopeKey,
    targetTabId: string,
    state: SessionFileSaveViewState
  ): void {
    const key = recordKeyOf(scope);
    let changed = false;
    this.records = this.records.map((record) => {
      if (record.key !== key) return record;
      const prev = record.saveStates[targetTabId];
      if (
        prev &&
        prev.dirty === state.dirty &&
        prev.saving === state.saving &&
        prev.error === state.error &&
        prev.conflict === state.conflict
      ) {
        return record;
      }
      changed = true;
      return {
        ...record,
        saveStates: { ...record.saveStates, [targetTabId]: state },
      };
    });
    if (changed) this.emit();
  }

  setDynamicLabel(scope: DetachedPanelScopeKey, label: string | null): void {
    const key = recordKeyOf(scope);
    let changed = false;
    this.records = this.records.map((record) => {
      if (record.key !== key || record.dynamicLabel === label) return record;
      changed = true;
      return { ...record, dynamicLabel: label };
    });
    if (changed) this.emit();
  }

  focusAndRequestBrowserUrlNavigation(
    workspaceId: WorkspaceId,
    rootSessionId: SessionId,
    params: DetachedBrowserUrlNavigationParams
  ): string | null {
    const match = this.records.find(
      (record) =>
        record.workspaceId === workspaceId &&
        record.rootSessionId === rootSessionId &&
        record.kind === 'browser' &&
        record.subjectSessionId === params.subjectSessionId &&
        !record.popup.closed &&
        !this.closingKeys.has(record.key)
    );
    if (!match) return null;
    focusDetachedPopup(match);
    const nextRequest: SessionBrowserUrlNavigationRequest = {
      id: ++this.browserUrlNavigationSeq,
      url: params.url,
      fromPage: params.fromPage ?? true,
    };
    this.records = this.records.map((record): WorkspaceDetachedPanelRecord => {
      if (record.key !== match.key || record.kind !== 'browser') return record;
      return {
        ...record,
        payload: {
          ...record.payload,
          urlNavigationRequest: nextRequest,
        },
      };
    });
    this.emit();
    return match.tabId;
  }

  clearBrowserUrlNavigationRequest(scope: DetachedPanelScopeKey, requestId: number): void {
    const key = recordKeyOf(scope);
    let changed = false;
    this.records = this.records.map((record): WorkspaceDetachedPanelRecord => {
      if (
        record.key !== key ||
        record.kind !== 'browser' ||
        record.payload.urlNavigationRequest?.id !== requestId
      ) {
        return record;
      }
      changed = true;
      return {
        ...record,
        payload: {
          ...record.payload,
          urlNavigationRequest: null,
        },
      };
    });
    if (changed) this.emit();
  }

  renameTabId(
    workspaceId: WorkspaceId,
    rootSessionId: SessionId,
    fromTabId: string,
    toTabId: string,
    updatedFileTab?: Extract<ViewerTab, { type: 'file' }>
  ): void {
    if (fromTabId === toTabId) return;
    const fromKey = recordKeyOf({ workspaceId, rootSessionId, tabId: fromTabId });
    const toKey = recordKeyOf({ workspaceId, rootSessionId, tabId: toTabId });
    let changed = false;
    this.records = this.records.map((record) => {
      if (record.key !== fromKey) return record;
      changed = true;
      const nextPayload =
        record.payload.kind === 'file'
          ? {
              ...record.payload,
              tab: updatedFileTab ?? { ...record.payload.tab, id: toTabId },
            }
          : record.payload;
      const nextSaveStates = { ...record.saveStates };
      if (nextSaveStates[fromTabId]) {
        nextSaveStates[toTabId] = nextSaveStates[fromTabId]!;
        delete nextSaveStates[fromTabId];
      }
      return {
        ...record,
        key: toKey,
        tabId: toTabId,
        rootLabel: updatedFileTab ? updatedFileTab.label : record.rootLabel,
        payload: nextPayload,
        saveStates: nextSaveStates,
      } as WorkspaceDetachedPanelRecord;
    });
    if (changed) {
      this.emit();
      if (!this.getActiveBridge(workspaceId, rootSessionId)) {
        persistOffSessionDetachedRename(rootSessionId, fromTabId, toTabId);
      }
    }
  }

  __resetForTests(): void {
    for (const record of this.records) {
      closeDetachedPopupProgrammatically(record.popup);
    }
    this.records = [];
    this.snapshot = [];
    this.activeBridges.clear();
    this.pendingRedocks.clear();
    this.openingKeys.clear();
    this.closingKeys.clear();
    this.sessionEpochs.clear();
    this.browserUrlNavigationSeq = 0;
    this.workspaceScope = { kind: 'none', epoch: 0 };
    this.emit();
  }
}

export const workspaceDetachedPanelsStore = new WorkspaceDetachedPanelsStore();

export type SessionDetachedPanelWindowEntry = PopupWindowTarget & {
  readonly tabId: string;
  readonly kind: SessionScopedDetachedKind;
};

/**
 * Unified session-facing detached panel hook used by `SessionDetail`.
 *
 * Manages session-scoped detached windows (Side Chat `'session'`) locally on
 * top of `detached-popup-transport.ts`, and bridges workspace-persistent
 * detached windows through `workspaceDetachedPanelsStore` so `SessionDetail`
 * only deals with one coherent detached-panel surface.
 */
export function useSessionDetachedPanels(options: {
  readonly workspaceId: WorkspaceId | null;
  readonly rootSessionId: SessionId;
  readonly bridgeRef: React.RefObject<ActiveSessionDetachedBridge | null>;
  readonly onConsumePendingRedock: (request: PendingSessionRedockRequest) => void;
  readonly onUserClosedSessionScopedWindow: (
    tabId: string,
    kind: SessionScopedDetachedKind
  ) => void;
}) {
  const {
    workspaceId,
    rootSessionId,
    bridgeRef,
    onConsumePendingRedock,
    onUserClosedSessionScopedWindow,
  } = options;

  const [sessionEntries, setSessionEntries] = useState<SessionDetachedPanelWindowEntry[]>([]);
  const sessionEntriesRef = useRef(sessionEntries);
  sessionEntriesRef.current = sessionEntries;
  const sessionCallbackRef = useRef(onUserClosedSessionScopedWindow);
  sessionCallbackRef.current = onUserClosedSessionScopedWindow;
  const consumeRedockRef = useRef(onConsumePendingRedock);
  consumeRedockRef.current = onConsumePendingRedock;
  const openingSessionTabIdsRef = useRef(new Set<string>());
  const activeRootSessionIdRef = useRef(rootSessionId);

  const closeAllSessionScopedWindows = useCallback(() => {
    const current = sessionEntriesRef.current;
    if (current.length === 0) return;
    for (const entry of current) closeDetachedPopupProgrammatically(entry.popup);
    setSessionEntries([]);
  }, []);

  useEffect(() => {
    if (activeRootSessionIdRef.current !== rootSessionId) {
      activeRootSessionIdRef.current = rootSessionId;
      closeAllSessionScopedWindows();
    }
  }, [closeAllSessionScopedWindows, rootSessionId]);

  useEffect(() => {
    const handleOpenerUnload = () => {
      const current = sessionEntriesRef.current;
      if (current.length === 0) return;
      for (const entry of current) markDetachedPopupProgrammaticClose(entry.popup);
      flushSync(() => setSessionEntries([]));
      for (const entry of current) {
        closeDetachedPopupProgrammatically(entry.popup);
      }
    };
    window.addEventListener('pagehide', handleOpenerUnload);
    return () => {
      window.removeEventListener('pagehide', handleOpenerUnload);
      for (const entry of sessionEntriesRef.current) {
        closeDetachedPopupProgrammatically(entry.popup);
      }
    };
  }, []);

  // Register active session bridge and drain any off-session redock queue.
  useEffect(() => {
    if (!workspaceId) return undefined;
    const proxyBridge: ActiveSessionDetachedBridge = {
      workspaceId,
      rootSessionId,
      dockTab: (params) => bridgeRef.current?.dockTab(params),
      onUserClosedCleanTab: (tabId, kind) => bridgeRef.current?.onUserClosedCleanTab(tabId, kind),
      onUserClosedDirtyTab: (params) => bridgeRef.current?.onUserClosedDirtyTab(params),
      addDocumentSelection: (selection) =>
        bridgeRef.current?.addDocumentSelection?.(selection) ?? false,
      addCommentReference: (reference) =>
        bridgeRef.current?.addCommentReference?.(reference) ?? false,
      addVisualAnnotationReference: (reference) =>
        bridgeRef.current?.addVisualAnnotationReference?.(reference) ?? false,
      toggleVisualAnnotationReference: (reference) =>
        bridgeRef.current?.toggleVisualAnnotationReference?.(reference) ?? false,
      attachSimulatorScreenshot: (targetSessionId, file) =>
        bridgeRef.current?.attachSimulatorScreenshot?.(targetSessionId, file) ?? false,
      openPrTab: (target) => bridgeRef.current?.openPrTab?.(target),
      syncSaveState: (tabId, state) => bridgeRef.current?.syncSaveState?.(tabId, state),
      setDynamicLabel: (tabId, label) => bridgeRef.current?.setDynamicLabel?.(tabId, label),
    };
    const unregister = workspaceDetachedPanelsStore.registerActiveBridge(proxyBridge);
    const queuedRedocks = workspaceDetachedPanelsStore.consumePendingRedocks(
      workspaceId,
      rootSessionId
    );
    for (const redock of queuedRedocks) {
      consumeRedockRef.current(redock);
    }
    return unregister;
  }, [bridgeRef, rootSessionId, workspaceId]);

  const workspaceRecords = useSyncExternalStore(
    workspaceDetachedPanelsStore.subscribe,
    workspaceDetachedPanelsStore.getSnapshot,
    workspaceDetachedPanelsStore.getSnapshot
  );

  const workspaceDetachedTabIds = useMemo(() => {
    const next = new Set<string>();
    if (workspaceId) {
      for (const record of workspaceRecords) {
        if (record.workspaceId === workspaceId && record.rootSessionId === rootSessionId) {
          next.add(record.tabId);
        }
      }
    }
    return next;
  }, [rootSessionId, workspaceId, workspaceRecords]);

  const detachedTabIds = useMemo(() => {
    const next = new Set<string>(workspaceDetachedTabIds);
    for (const entry of sessionEntries) next.add(entry.tabId);
    return next;
  }, [sessionEntries, workspaceDetachedTabIds]);

  const detachedBrowserIds = useMemo(() => {
    const next = new Set<string>();
    for (const record of workspaceRecords) {
      if (record.kind === 'browser') {
        next.add(toPublicBrowserId(record.subjectSessionId, record.tabId));
      }
    }
    return next;
  }, [workspaceRecords]);

  const focusDetachedTab = useCallback(
    (tabId: string): boolean => {
      const sessionEntry = sessionEntriesRef.current.find((entry) => entry.tabId === tabId);
      if (sessionEntry && focusDetachedPopup(sessionEntry)) return true;
      if (
        workspaceId &&
        workspaceDetachedPanelsStore.focusTab({ workspaceId, rootSessionId, tabId })
      ) {
        return true;
      }
      return false;
    },
    [rootSessionId, workspaceId]
  );

  const detachSessionScopedTab = useCallback(
    async (
      tabId: string,
      kind: SessionScopedDetachedKind,
      title: string,
      coords?: DetachPanelWindowCoords
    ): Promise<boolean> => {
      if (focusDetachedTab(tabId)) return true;
      if (openingSessionTabIdsRef.current.has(tabId)) return false;
      openingSessionTabIdsRef.current.add(tabId);
      const openingRootSessionId = activeRootSessionIdRef.current;
      try {
        const target = await openDetachedPopup({
          kind,
          title,
          browserWindowName: `lody-panel-${openingRootSessionId}-${tabId}`,
          coords,
          isStillValid: () => activeRootSessionIdRef.current === openingRootSessionId,
        });
        if (!target) return false;
        const entry: SessionDetachedPanelWindowEntry = { ...target, tabId, kind };
        target.popup.addEventListener(
          'pagehide',
          () => {
            const wasProgrammatic = wasDetachedPopupProgrammaticallyClosed(target.popup);
            const latestTabId =
              sessionEntriesRef.current.find((item) => item.popup === target.popup)?.tabId ?? tabId;
            flushSync(() => {
              setSessionEntries((current) => current.filter((item) => item.popup !== target.popup));
            });
            if (!wasProgrammatic && activeRootSessionIdRef.current === openingRootSessionId) {
              sessionCallbackRef.current(latestTabId, kind);
            }
          },
          { once: true }
        );
        setSessionEntries((current) => [...current.filter((item) => item.tabId !== tabId), entry]);
        return true;
      } catch (error) {
        console.error('Failed to detach session-scoped side panel', { tabId, kind, error });
        return false;
      } finally {
        openingSessionTabIdsRef.current.delete(tabId);
      }
    },
    [focusDetachedTab]
  );

  const dockOrCloseTab = useCallback(
    (tabId: string, reason: 'dock-back' | 'session-tab-close') => {
      const sessionEntry = sessionEntriesRef.current.find((entry) => entry.tabId === tabId);
      if (sessionEntry) {
        closeDetachedPopupProgrammatically(sessionEntry.popup);
        setSessionEntries((current) => current.filter((item) => item.tabId !== tabId));
      }
      if (workspaceId) {
        workspaceDetachedPanelsStore.closeRecord({ workspaceId, rootSessionId, tabId }, reason);
      }
    },
    [rootSessionId, workspaceId]
  );

  const renameDetachedTabId = useCallback(
    (fromTabId: string, toTabId: string, updatedFileTab?: Extract<ViewerTab, { type: 'file' }>) => {
      if (fromTabId === toTabId) return;
      setSessionEntries((current) =>
        current.map((entry) => (entry.tabId === fromTabId ? { ...entry, tabId: toTabId } : entry))
      );
      if (workspaceId) {
        workspaceDetachedPanelsStore.renameTabId(
          workspaceId,
          rootSessionId,
          fromTabId,
          toTabId,
          updatedFileTab
        );
      }
    },
    [rootSessionId, workspaceId]
  );

  const focusAndRequestBrowserUrlNavigation = useCallback(
    (params: DetachedBrowserUrlNavigationParams): string | null => {
      if (!workspaceId) return null;
      return workspaceDetachedPanelsStore.focusAndRequestBrowserUrlNavigation(
        workspaceId,
        rootSessionId,
        params
      );
    },
    [rootSessionId, workspaceId]
  );

  return useMemo(
    () => ({
      sessionDetachedWindows: sessionEntries,
      workspaceDetachedTabIds,
      detachedTabIds,
      detachedBrowserIds,
      detachSessionScopedTab,
      focusDetachedTab,
      focusAndRequestBrowserUrlNavigation,
      dockTab: (tabId: string) => dockOrCloseTab(tabId, 'dock-back'),
      closeDetachedTab: (tabId: string) => dockOrCloseTab(tabId, 'session-tab-close'),
      renameDetachedTabId,
      closeAllSessionScopedWindows,
    }),
    [
      closeAllSessionScopedWindows,
      detachSessionScopedTab,
      detachedBrowserIds,
      detachedTabIds,
      dockOrCloseTab,
      focusAndRequestBrowserUrlNavigation,
      focusDetachedTab,
      renameDetachedTabId,
      sessionEntries,
      workspaceDetachedTabIds,
    ]
  );
}
