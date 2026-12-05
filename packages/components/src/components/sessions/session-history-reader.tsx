import { useSessionSharing } from '@/hooks/use-session-sharing';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { useCallback, useEffect, useMemo, type ComponentProps } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { userAtom } from '@/atoms';
import { useSessionAccess } from '@/hooks/use-session-access';
import { chatLandingSessionStateAtomFamily } from '@/atoms/local-storage-cache';
import { buildChatLandingDraftKey } from '@/atoms/chat-landing-draft';
import { buildSessionMentionSlug } from '../mentions/mention-session-source';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { useMachineOnlineStatus } from '@/hooks/use-machine-online-status';
import { isSessionReadShared } from '@/lib/session-visibility';
import { SessionAccessControl } from '../session-sharing';
import type { SessionSharingState } from '@/lib/session-sharing';
import { useRouter } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { ArrowLeft, AtSign, Copy, Ellipsis, Eye } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { Menu } from '@lody/ui/menu';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import {
  buildConversationMarkdown,
  getSessionRoomId,
  resolveProjectGitHubRepo,
  resolveSessionHistoryBackendKind,
  type RoostHistorySyncState,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { childSessionsAtomFamily, sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { useSessionDoc } from '@/hooks/use-session-doc';
import { useConversationVersion } from '@/hooks/use-conversation-view';
import { usePlaintextCopy } from '@/hooks/use-plaintext-copy';
import { useWorkspaceFeature } from '@/hooks/use-workspace-feature';
import { readConversationCopySource } from '@/lib/conversation-copy-source';
import { describeCopiedConversation } from '@/lib/describe-copied-conversation';
import { toast } from '@/lib/toast';
import SessionChatStream from '../ai-gui';
import { WorkspaceUserImageBlock, WorkspaceSessionFileGroup } from '../ai-gui/view';
import { SessionReadonlyContext } from '../ai-gui/session-readonly-context';
import { isMacOSElectronRenderer, useElectronFullscreen } from '@/lib/electron';
import {
  WINDOW_DRAG_EXEMPT_CLASS,
  useWindowDragRegionStyle,
  useWindowsCaptionPadStyle,
} from '@/ui/window-drag-region';
import { isNativeAppShell } from '@/lib/native-platform';
import { copyTextToClipboard } from '@/lib/clipboard';
import { RoostHistorySyncIndicator } from './session-syncing-indicator';

const styles = stylex.create({
  page: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
    height: '100%',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexShrink: 0,
    minHeight: `calc(${space[6]} * 2)`,
    boxSizing: 'border-box',
    paddingBlock: space[2],
    paddingInline: space[3],
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
  },
  nativeHeader: {
    paddingTop: `calc(${space[2]} + var(--safe-area-top, 0px))`,
    paddingLeft: `calc(${space[3]} + var(--safe-area-left, 0px))`,
    paddingRight: `calc(${space[3]} + var(--safe-area-right, 0px))`,
  },
  trafficLightInset: { paddingLeft: `calc(${space[8]} * 2 + ${space[4]})` },
  title: {
    margin: 0,
    minWidth: 0,
    flexGrow: 1,
    fontSize: text.bodySize,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  notice: {
    margin: 0,
    paddingInline: space[3],
    paddingBlock: space[2],
    color: colors.secondaryLabel,
    fontSize: text.captionSize,
  },
  footer: {
    marginTop: 'auto',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexWrap: 'wrap',
    flexShrink: 0,
    paddingInline: space[3],
    paddingBlock: space[2],
    paddingBottom: `calc(${space[2]} + env(safe-area-inset-bottom, 0px))`,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  footerText: {
    margin: 0,
    flexGrow: 1,
    minWidth: 0,
    fontSize: text.captionSize,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  footerIcon: { width: 14, height: 14, flexShrink: 0, color: colors.secondaryLabel },
  buttonGlyph: { width: 14, height: 14, flexShrink: 0 },
  stream: { flexGrow: 1, minHeight: 0 },
});
const attachments = {
  renderImage: (entry: ComponentProps<typeof WorkspaceUserImageBlock>['entry']) => (
    <WorkspaceUserImageBlock entry={entry} />
  ),
  renderFiles: (
    files: ComponentProps<typeof WorkspaceSessionFileGroup>['files'],
    sessionId: SessionId
  ) => <WorkspaceSessionFileGroup files={files} sessionId={sessionId} />,
};

/** Existing document/attachment readers only; no composer, machine catalogs or RPC hooks. */
export function SessionHistoryView({
  sessionId,
  workspaceId,
  showSenderIdentity = false,
  title,
  history,
  ready,
  onCopy,
  onBack,
  conversations,
  onSelect,
  nativeApp = false,
  reserveMacTrafficLightInset = false,
  requiresMachine = false,
  historyOpenFailed = false,
  historySync,
  machineName,
  onReference,
  onTogglePin,
  pinned = false,
  onMarkUnread,
  sharing,
}: {
  sessionId: SessionId;
  workspaceId?: WorkspaceId | null;
  showSenderIdentity?: boolean;
  title: string;
  history: ComponentProps<typeof SessionChatStream>['view'];
  ready: boolean;
  onCopy?: () => void;
  onBack?: () => void;
  conversations?: readonly SessionMeta[];
  onSelect?: (id: SessionId) => void;
  nativeApp?: boolean;
  reserveMacTrafficLightInset?: boolean;
  requiresMachine?: boolean;
  historyOpenFailed?: boolean;
  historySync?: RoostHistorySyncState;
  machineName?: string;
  onReference?: () => void;
  onTogglePin?: () => void;
  pinned?: boolean;
  onMarkUnread?: () => void;
  sharing?: SessionSharingState;
}) {
  const { t } = useTranslation();
  const windowDragStyle = useWindowDragRegionStyle();
  const windowsCaptionPadStyle = useWindowsCaptionPadStyle();
  return (
    <section {...stylex.props(styles.page)}>
      <header
        {...stylex.props(
          styles.header,
          nativeApp && styles.nativeHeader,
          reserveMacTrafficLightInset && styles.trafficLightInset,
          windowDragStyle,
          !nativeApp && windowsCaptionPadStyle
        )}
      >
        {onBack && (
          <Button
            variant="ghost"
            icon
            className={WINDOW_DRAG_EXEMPT_CLASS}
            aria-label={t('common.back')}
            onClick={onBack}
          >
            <ArrowLeft />
          </Button>
        )}
        <h1 {...stylex.props(styles.title)}>{title}</h1>
        {sharing && <SessionAccessControl state={sharing} />}
        <Menu.Root>
          <Menu.Trigger
            render={
              <Button
                variant="ghost"
                icon
                className={WINDOW_DRAG_EXEMPT_CLASS}
                aria-label={t('sessions.moreActions')}
              >
                <Ellipsis />
              </Button>
            }
          />
          <Menu.Content align="end">
            {onTogglePin && (
              <Menu.Item onClick={onTogglePin}>
                {t(pinned ? 'sessions.contextMenu.unpin' : 'sessions.contextMenu.pin')}
              </Menu.Item>
            )}
            {onMarkUnread && (
              <Menu.Item onClick={onMarkUnread}>{t('sessions.contextMenu.markUnread')}</Menu.Item>
            )}
            {conversations && conversations.length > 1 && onSelect && (
              <Menu.Submenu>
                <Menu.SubmenuTrigger>{t('sessions.historyConversations')}</Menu.SubmenuTrigger>
                <Menu.Content>
                  {conversations.map((item) => (
                    <Menu.Item key={item.id} onClick={() => onSelect(item.id)}>
                      {item.title || t('sessions.untitled')}
                    </Menu.Item>
                  ))}
                </Menu.Content>
              </Menu.Submenu>
            )}
            <Menu.Submenu>
              <Menu.SubmenuTrigger icon={Copy}>{t('sessions.copy')}</Menu.SubmenuTrigger>
              <Menu.Content>
                <Menu.Item icon={Copy} disabled={!onCopy || !ready} onClick={onCopy}>
                  {t('sessions.copyAsMarkdown')}
                </Menu.Item>
              </Menu.Content>
            </Menu.Submenu>
          </Menu.Content>
        </Menu.Root>
      </header>
      {historySync && <RoostHistorySyncIndicator state={historySync} />}
      {ready && (
        <span
          hidden
          data-window-session-ready={sessionId}
          data-window-requires-stream={history?.turnCount ? 'true' : undefined}
        />
      )}
      {requiresMachine || historyOpenFailed ? (
        <p role="status" {...stylex.props(styles.notice)}>
          {historyOpenFailed
            ? t('sessions.historySync.openFailed')
            : t('sessions.historyRequiresMachine')}
        </p>
      ) : (
        <SessionReadonlyContext.Provider value={attachments}>
          <SessionChatStream
            key={sessionId}
            sessionId={sessionId}
            workspaceId={workspaceId}
            showSenderIdentity={showSenderIdentity}
            view={history}
            className={stylex.props(styles.stream).className}
            emptyState={
              <p {...stylex.props(styles.notice)}>
                {ready ? t('sharing.empty') : t('common.loading')}
              </p>
            }
          />
        </SessionReadonlyContext.Provider>
      )}
      <footer {...stylex.props(styles.footer)}>
        <Eye {...stylex.props(styles.footerIcon)} aria-hidden="true" />
        <p role="status" {...stylex.props(styles.footerText)}>
          {machineName
            ? t('sessions.access.readonlyMachine', { machine: machineName })
            : t('sessions.access.readonly')}
        </p>
        {onReference && (
          <Button variant="secondary" size="small" onClick={onReference}>
            <AtSign {...stylex.props(styles.buttonGlyph)} aria-hidden="true" />
            {t('sessions.access.reference')}
          </Button>
        )}
      </footer>
    </section>
  );
}

export function SessionHistoryReader({
  rootSessionId,
  sessionId,
  onMobileBack,
  onMobilePresented,
}: {
  rootSessionId: SessionId;
  sessionId: SessionId;
  onMobileBack?: () => void;
  onMobilePresented?: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const store = useStore();
  const sessionAccess = useSessionAccess();
  const {
    members,
    isMultiMember,
    isLoading: membersLoading,
    error: membersError,
    retry: retryMembers,
  } = useWorkspaceMembers();
  const sharingResolver = useSessionSharing({
    members,
    membersLoading,
    membersError,
    retryMembers,
  });
  const accountId = useWorkspaceLocalAccountId();
  const router = useRouter();
  const fullscreen = useElectronFullscreen();
  const nativeApp = isNativeAppShell();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const rootMeta = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(rootSessionId)));
  const meta = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(sessionId)));
  const children = useAtomValue(childSessionsAtomFamily(rootSessionId));
  const backend = meta ? resolveSessionHistoryBackendKind(meta) : null;
  const onlineStatus = useMachineOnlineStatus(meta?.machineId);
  const canReadThroughStreams =
    backend === 'roost' &&
    runtime?.cloudStreamsEnabled &&
    (runtime.contentMode === 'plaintext' || runtime.contentMode === 'e2ee');
  const machineUnavailable =
    backend === 'roost' && onlineStatus === 'offline' && !canReadThroughStreams;
  const { history, historySync, ready, synced, loadError } = useSessionDoc(sessionId, {
    enabled: !!backend && !machineUnavailable,
  });
  const ownedHistory = runtime?.peekSessionStore?.(sessionId)?.history === history ? history : null;
  const historyReady =
    ready && ownedHistory !== null && (backend === 'roost' || ownedHistory.turnCount > 0 || synced);
  useConversationVersion(ownedHistory);
  const exportAllowed = useWorkspaceFeature('export');
  const { run, confirmation } = usePlaintextCopy(runtime, sessionId, exportAllowed);
  useEffect(() => {
    if (historyReady) onMobilePresented?.(rootSessionId);
  }, [onMobilePresented, historyReady, rootSessionId]);
  const conversations = useMemo(
    () => (rootMeta ? [rootMeta, ...children] : children),
    [rootMeta, children]
  );
  const copy = useCallback(() => {
    if (!runtime || !ownedHistory?.turnCount || !historyReady || !exportAllowed) return;
    void run(async (assertCurrent, admitOutput) => {
      const messages = await readConversationCopySource(runtime, sessionId, ownedHistory);
      assertCurrent();
      const source =
        [resolveProjectGitHubRepo(meta?.project) ?? meta?.repoFullName, meta?.branchName]
          .filter(Boolean)
          .join(' · ') || undefined;
      const last = messages.at(-1);
      const { markdown, stats } = buildConversationMarkdown({
        workspaceId: runtime.workspaceId,
        history: messages,
        title: meta?.title,
        source,
        incompleteFinalResponse:
          last?.role === 'assistant' && !last.finished
            ? t('sessions.copyContextIncomplete')
            : undefined,
      });
      await admitOutput();
      assertCurrent();
      await copyTextToClipboard(markdown);
      assertCurrent();
      toast.success(describeCopiedConversation(stats, t));
    }).catch(() => toast.error(t('sessions.copyConversationHistoryFailed')));
  }, [runtime, ownedHistory, historyReady, exportAllowed, run, sessionId, meta, t]);
  const preference = async (kind: 'pin' | 'unread') => {
    if (!runtime) return;
    try {
      const entry = await runtime.repo.getDocMeta(getSessionRoomId(rootSessionId));
      if (!entry || store.get(activeWorkspaceRuntimeAtom) !== runtime) return;
      const source = { ...(entry.meta as SessionMeta), id: rootSessionId };
      const assigned = !!accountId && source.userId === accountId;
      const view = !assigned
        ? await sessionAccess.port?.read(runtime.workspaceId, source.machineId)
        : undefined;
      const current = await runtime.repo.getDocMeta(getSessionRoomId(rootSessionId));
      if (
        !current ||
        current.meta.machineId !== source.machineId ||
        current.meta.parentSessionId !== source.parentSessionId
      )
        return;
      if (
        store.get(activeWorkspaceRuntimeAtom) !== runtime ||
        (!(!!accountId && current.meta.userId === accountId) &&
          !(
            view &&
            isSessionReadShared(source, new Map([[view.machineId, view]]), undefined, accountId)
          ))
      )
        return;
      const patch =
        kind === 'pin'
          ? { isPinned: !source.isPinned }
          : { lastReadAt: (source.lastMessageAt ?? 1) - 1 };
      await runtime.writer.upsertDocMeta(getSessionRoomId(rootSessionId), patch);
    } catch {
      toast.error(t('sessions.access.failed'));
    }
  };
  const reference = async () => {
    if (!runtime || !rootMeta) return;
    try {
      const view =
        rootMeta.userId === accountId
          ? undefined
          : await sessionAccess.store?.read(rootMeta.machineId);
      const current = await runtime.repo.getDocMeta(getSessionRoomId(rootSessionId));
      if (
        !current ||
        current.meta.machineId !== rootMeta.machineId ||
        current.meta.parentSessionId !== rootMeta.parentSessionId
      )
        return;
      if (
        store.get(activeWorkspaceRuntimeAtom) !== runtime ||
        (!(!!accountId && current.meta.userId === accountId) &&
          !(
            view &&
            isSessionReadShared(
              { ...rootMeta, id: rootSessionId },
              new Map([[view.machineId, view]]),
              undefined,
              accountId
            )
          ))
      )
        return;
      const draftAccountId = store.get(userAtom)?.id ?? runtime.accountId ?? null;
      const draftAtom = chatLandingSessionStateAtomFamily(
        buildChatLandingDraftKey(draftAccountId, runtime.workspaceSlug)
      );
      const draft = store.get(draftAtom);
      const prefix = draft.prompt && !/\s$/.test(draft.prompt) ? ' ' : '';
      const mention = `@${buildSessionMentionSlug(rootMeta.title, rootSessionId)}`;
      const start = draft.prompt.length + prefix.length;
      store.set(draftAtom, {
        ...draft,
        prompt: draft.prompt + prefix + mention + ' ',
        mentionRanges: [
          ...(draft.mentionRanges ?? []),
          { start, end: start + mention.length, value: rootSessionId, kind: 'session' },
        ],
      });
      await router.navigate({
        to: '/$workspaceName/chat',
        params: { workspaceName: runtime.workspaceSlug },
      });
    } catch {
      toast.error(t('sessions.access.failed'));
    }
  };
  const sharing: SessionSharingState = rootMeta
    ? sharingResolver.resolve(rootMeta)
    : {
        visibility: 'unknown',
        access: 'read',
        canManage: false,
        machineId: null,
        localProjectId: null,
        machineName: null,
        projectName: null,
      };

  return (
    <>
      <SessionHistoryView
        sessionId={sessionId}
        workspaceId={runtime?.workspaceId}
        showSenderIdentity={isMultiMember}
        sharing={sharing}
        pinned={rootMeta?.isPinned ?? false}
        machineName={sharing.machineName ?? undefined}
        onReference={() => {
          void reference();
        }}
        onTogglePin={
          sessionAccess.port || (!!accountId && rootMeta?.userId === accountId)
            ? () => {
                void preference('pin');
              }
            : undefined
        }
        onMarkUnread={
          sessionAccess.port || (!!accountId && rootMeta?.userId === accountId)
            ? () => {
                void preference('unread');
              }
            : undefined
        }
        title={meta?.title || t('sessions.untitled')}
        history={ownedHistory}
        historySync={ownedHistory ? historySync : undefined}
        ready={historyReady}
        onCopy={exportAllowed && historyReady && ownedHistory?.turnCount ? copy : undefined}
        requiresMachine={machineUnavailable || (!!loadError && !canReadThroughStreams)}
        historyOpenFailed={!!loadError && !!canReadThroughStreams}
        onBack={onMobileBack}
        nativeApp={nativeApp}
        reserveMacTrafficLightInset={!nativeApp && isMacOSElectronRenderer() && !fullscreen}
        conversations={conversations}
        onSelect={(id) => {
          if (runtime)
            void router.navigate({
              to: '/$workspaceName/sessions/$sessionId',
              params: { workspaceName: runtime.workspaceSlug, sessionId: rootSessionId },
              search: id === rootSessionId ? {} : { tab: id },
            });
        }}
      />
      {confirmation}
    </>
  );
}
