import * as stylex from '@stylexjs/stylex';
import {
  isAssistantAuthoredCollabReply,
  resolveBotCollabRequestKind,
  selectBotCollabConversation,
  SESSION_FILE_MAX_COUNT,
  SESSION_IMAGE_MAX_COUNT,
  toRequesterVisibleCollabStatus,
  type BotCollabRequestDoc,
  type BotCollabRequestKind,
  type WorkspaceBot,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import { atom, useAtomValue, useSetAtom, useStore } from 'jotai';
import { ArrowUp } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { activeWorkspaceRuntimeAtom, authTokenAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { MarkdownRenderer } from '@/components/ai-gui/markdown-renderer';
import { composerActionButtonTheme } from '@/components/chat/composer-action-button.stylex';
import { ChatComposer } from '@/components/chat/chat-composer';
import { ConversationColumn } from '@/components/shared/conversation-column';
import { useBotCollabRequestsWithHistory } from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { getDroppedFileLocalPath } from '@/lib/dropped-local-path';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { splitImageAndFileAttachments } from '@/lib/file-drop';
import { isImeComposingKeyboardEvent } from '@/lib/ime';
import type { SessionAttachmentDraft } from '@/lib/session-attachment-draft';
import { formatFileSize } from '@/lib/session-file-presentation';
import { validateSessionFile } from '@/lib/session-file-upload';
import { validateSessionImageFile } from '@/lib/session-image-upload';
import { toast } from '@/lib/toast';
import type { ComposerInputElement } from '@/ui/mention/composer-input';
import { BotCollabIncomingRequestCard } from './bot-collab-approval-banner';
import { BotCollabAttachments } from './bot-collab-attachments';
import {
  BotCollabSendError,
  formatBotCollabSendError,
  isLongColleagueMessage,
  resendColleagueRequest,
  resolveColleagueSendBlock,
  resolveWorkspaceMemberDisplayName,
  sendColleagueRequest,
} from './bot-collab-request-send';
import {
  BotCollabSendModeBanner,
  formatCollabOutcomeCopy,
  useCancelBotCollabRequest,
} from './bot-collab-shared';
import { readBotThreadDraft, writeBotThreadDraft } from './bot-composer-draft';
import {
  buildColleagueTimeline,
  isAssistantAuthoredRequest,
  type ColleagueTimelineEntry,
} from './colleague-chat-model';

/** Entries mounted at first and added by each "show earlier". */
const TIMELINE_PAGE = 60;

export type ColleagueOutboxItem = {
  readonly id: string;
  readonly kind: BotCollabRequestKind;
  readonly text: string;
  readonly attachments: readonly SessionAttachmentDraft[];
  readonly state: 'sending' | 'failed';
  readonly error?: string;
};

/** Messages still uploading or failed, by conversation; kept while the page is closed. */
const colleagueOutboxAtom = atom<Readonly<Record<string, readonly ColleagueOutboxItem[]>>>({});

type ConversationActions = {
  readonly cancellingId: string | null;
  readonly onCancel: (request: BotCollabRequestDoc) => void;
  readonly onResend: (request: BotCollabRequestDoc) => void;
  readonly onRetryOutbox: (item: ColleagueOutboxItem) => void;
  readonly onRemoveOutbox: (item: ColleagueOutboxItem) => void;
};

function Bubble({
  own,
  author,
  note,
  answers,
  children,
  footer,
}: {
  own: boolean;
  author?: string;
  note?: string;
  answers?: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div {...stylex.props(styles.row, own ? styles.rowOwn : styles.rowOther)}>
      {author ? <span {...stylex.props(styles.author)}>{author}</span> : null}
      {answers ? <span {...stylex.props(styles.answers)}>{answers}</span> : null}
      {children}
      {note ? <span {...stylex.props(styles.meta)}>{note}</span> : null}
      {footer}
    </div>
  );
}

function BubbleText({ own, text, markdown }: { own: boolean; text: string; markdown?: boolean }) {
  if (!text) return null;
  return (
    <div
      data-text-selectable=""
      {...stylex.props(styles.bubble, own && styles.bubbleOwn, !markdown && styles.plain)}
    >
      {markdown ? <MarkdownRenderer text={text} /> : text}
    </div>
  );
}

/** The conversation itself: no data access, so every state can be rendered on its own. */
export function ColleagueConversationView({
  entries,
  outbox,
  colleagueName,
  renderIncoming,
  actions,
}: {
  entries: readonly ColleagueTimelineEntry[];
  outbox: readonly ColleagueOutboxItem[];
  colleagueName: string;
  /** Decision controls under a message the reader still has to handle. */
  renderIncoming: (request: BotCollabRequestDoc) => ReactNode;
  actions: ConversationActions;
}) {
  const { t } = useTranslation();
  const [limit, setLimit] = useState(TIMELINE_PAGE);
  const visible = entries.slice(-limit);
  const assistantName = t('bot.collab.chat.assistantOf', "{{name}}'s assistant", {
    name: colleagueName,
  });
  const authorOf = (own: boolean, byAssistant: boolean): string | undefined =>
    own
      ? byAssistant
        ? t('bot.collab.chat.yourAssistant', 'Your assistant')
        : undefined
      : byAssistant
        ? assistantName
        : colleagueName;

  const renderMessageState = (request: BotCollabRequestDoc, own: boolean): ReactNode => {
    const notify = resolveBotCollabRequestKind(request) === 'notify';
    if (request.status === 'cancelled') {
      return (
        <span {...stylex.props(styles.meta)}>
          {own
            ? t('bot.collab.cancelledDefault', 'You cancelled this.')
            : t('bot.collab.chat.withdrawn', '{{name}} withdrew this', { name: colleagueName })}
        </span>
      );
    }
    if (request.status === 'completed' && !request.replyText) {
      return (
        <span {...stylex.props(styles.meta)}>
          {own
            ? t('bot.collab.chat.seen', '{{name}} has seen this', { name: colleagueName })
            : t('bot.collab.incomingAcknowledgedDefault', 'Marked as seen.')}
        </span>
      );
    }
    if (!own) {
      return request.status === 'pending' ||
        request.status === 'running' ||
        request.status === 'draft_ready'
        ? renderIncoming(request)
        : null;
    }
    if (request.status !== 'pending') return null;
    return (
      <span {...stylex.props(styles.meta, styles.metaRow)}>
        {notify
          ? t('bot.collab.notifyPendingHint', 'Sent to {{name}}', { name: colleagueName })
          : t('bot.collab.pendingHint', 'Waiting for {{name}} to respond', {
              name: colleagueName,
            })}
        <Button
          size="small"
          variant="ghost"
          disabled={actions.cancellingId === request.id}
          onClick={() => actions.onCancel(request)}
        >
          {t('bot.collab.chat.withdraw', 'Withdraw')}
        </Button>
      </span>
    );
  };

  const renderEntry = (entry: ColleagueTimelineEntry): ReactNode => {
    const { request, own, answers } = entry;
    switch (entry.kind) {
      case 'message':
        return (
          <Bubble
            own={own}
            author={authorOf(own, isAssistantAuthoredRequest(request))}
            footer={renderMessageState(request, own)}
          >
            <BubbleText own={own} text={request.prompt} />
            <BotCollabAttachments
              requestId={request.id}
              attachments={request.attachments}
              fullTextFileId={request.promptFileId}
              align={own ? 'end' : 'start'}
            />
          </Bubble>
        );
      case 'working':
        return (
          <Bubble own={false} author={assistantName} answers={answers}>
            <div {...stylex.props(styles.meta, styles.metaRow)} role="status">
              <Spinner size="small" />
              {t('bot.collab.chat.working', 'Working on it…')}
            </div>
          </Bubble>
        );
      case 'reply':
        return (
          <Bubble
            own={own}
            answers={answers}
            author={authorOf(own, isAssistantAuthoredCollabReply(request))}
            note={
              request.reviewBeforeSend && isAssistantAuthoredCollabReply(request)
                ? own
                  ? t('bot.collab.chat.reviewedByYou', 'Drafted by your assistant, sent by you')
                  : t(
                      'bot.collab.chat.reviewed',
                      'Drafted by the assistant, confirmed by {{name}}',
                      { name: colleagueName }
                    )
                : undefined
            }
          >
            <BubbleText own={own} text={entry.text} markdown />
            {request.status === 'completed' && request.replyFile ? (
              <BotCollabAttachments
                requestId={request.id}
                attachments={[request.replyFile]}
                fullTextFileId={request.replyFile.fileId}
                align={own ? 'end' : 'start'}
              />
            ) : null}
          </Bubble>
        );
      case 'outcome': {
        const failed = request.status === 'failed';
        const copy = formatCollabOutcomeCopy({
          status: failed ? 'failed' : 'rejected',
          isIncoming: own,
          targetName: colleagueName,
          rejectionReason: request.status === 'rejected' ? request.rejectionReason : undefined,
          errorText: request.status === 'failed' ? request.error : undefined,
          errorCode: request.status === 'failed' ? request.errorCode : undefined,
          t,
        });
        return (
          <div {...stylex.props(styles.row, styles.rowOutcome)}>
            {answers ? <span {...stylex.props(styles.answers)}>{answers}</span> : null}
            <span {...stylex.props(styles.meta, styles.metaRow)}>
              {copy}
              {failed && !own ? (
                <Button size="small" variant="ghost" onClick={() => actions.onResend(request)}>
                  {t('bot.collab.chat.resend', 'Send again')}
                </Button>
              ) : null}
            </span>
          </div>
        );
      }
    }
  };

  return (
    // One reversed child keeps the newest message in view without scroll bookkeeping.
    <div {...stylex.props(styles.scroller)} data-testid="colleague-conversation">
      <ConversationColumn xstyle={styles.column}>
        {entries.length > visible.length ? (
          <Button
            size="small"
            variant="ghost"
            onClick={() => setLimit((value) => value + TIMELINE_PAGE)}
          >
            {t('bot.collab.chat.showEarlier', 'Show earlier messages')}
          </Button>
        ) : null}
        {visible.map((entry) => (
          <div
            key={entry.key}
            data-colleague-entry={entry.kind}
            data-request-id={entry.request.id}
            data-request-status={toRequesterVisibleCollabStatus(entry.request.status)}
          >
            {renderEntry(entry)}
          </div>
        ))}
        {outbox.map((item) => (
          <div key={item.id} data-colleague-entry="outbox" data-outbox-state={item.state}>
            <Bubble
              own
              footer={
                item.state === 'sending' ? (
                  <span {...stylex.props(styles.meta, styles.metaRow)} role="status">
                    <Spinner size="small" />
                    {t('bot.collab.chat.sending', 'Sending…')}
                  </span>
                ) : (
                  <span {...stylex.props(styles.meta, styles.metaRow)} role="alert">
                    {item.error
                      ? t('bot.collab.chat.notSentReason', 'Not sent: {{reason}}', {
                          reason: item.error,
                        })
                      : t('bot.collab.chat.notSent', 'Not sent')}
                    <Button
                      size="small"
                      variant="ghost"
                      onClick={() => actions.onRetryOutbox(item)}
                    >
                      {t('common.retry', 'Retry')}
                    </Button>
                    <Button
                      size="small"
                      variant="ghost"
                      onClick={() => actions.onRemoveOutbox(item)}
                    >
                      {t('bot.collab.chat.editAgain', 'Edit')}
                    </Button>
                  </span>
                )
              }
            >
              <BubbleText own text={item.text} />
              {item.attachments.map((file) => (
                <span key={file.id} {...stylex.props(styles.meta)}>
                  {file.name}
                </span>
              ))}
            </Bubble>
          </div>
        ))}
        {entries.length === 0 && outbox.length === 0 ? (
          <div {...stylex.props(styles.empty)}>
            {t('bot.collab.chat.empty', '{{name}} confirms each message before it is handled', {
              name: colleagueName,
            })}
          </div>
        ) : null}
      </ConversationColumn>
    </div>
  );
}

/** Conversation with a colleague's assistant: each message is a request they decide on. */
export function ColleagueBotChat({
  bot,
  ownBot,
  colleagueName,
  header,
}: {
  bot: WorkspaceBot;
  ownBot: WorkspaceBot;
  colleagueName: string;
  header: ReactNode;
}) {
  const { t } = useTranslation();
  const store = useStore();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const token = useAtomValue(authTokenAtom);
  const currentUserId = useWorkspaceLocalAccountId();
  const { members } = useWorkspaceMembers();
  const requests = useBotCollabRequestsWithHistory();
  const { cancelRequest, cancellingId } = useCancelBotCollabRequest();

  const conversationKey = `${workspaceId ?? ''}:${bot.id}`;
  const outbox = useAtomValue(colleagueOutboxAtom)[conversationKey] ?? NO_OUTBOX;
  const setOutboxes = useSetAtom(colleagueOutboxAtom);
  const draftRoot = `colleague:${bot.id}`;
  const readDraft = () => readBotThreadDraft(workspaceId, ownBot.activeSessionId, draftRoot).prompt;
  const [text, setText] = useState(readDraft);
  const [attachments, setAttachments] = useState<readonly SessionAttachmentDraft[]>([]);
  const [kind, setKind] = useState<BotCollabRequestKind>('request');
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    writeBotThreadDraft(workspaceId, ownBot.activeSessionId, draftRoot, {
      prompt: text,
      subReplyTarget: null,
    });
  }, [draftRoot, ownBot.activeSessionId, text, workspaceId]);

  const entries = useMemo(
    () =>
      currentUserId
        ? buildColleagueTimeline(
            selectBotCollabConversation(
              requests,
              { userId: currentUserId, botId: ownBot.id },
              { userId: bot.ownerUserId, botId: bot.id }
            ),
            currentUserId
          )
        : [],
    [bot.id, bot.ownerUserId, currentUserId, ownBot.id, requests]
  );

  const encrypted = runtime?.contentMode === 'e2ee';
  const blocked = resolveColleagueSendBlock({
    encrypted,
    text,
    hasAttachments: attachments.length > 0,
  });
  const canSend = Boolean(
    runtime && currentUserId && !blocked && (text.trim() || attachments.length > 0)
  );

  const addFiles = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      if (encrypted) {
        toast.error(formatBotCollabSendError('encrypted_attachments', t));
        return;
      }
      const { images, attachments: others } = splitImageAndFileAttachments(files);
      const next = [...attachments];
      for (const file of [...images, ...others]) {
        const type = images.includes(file) ? 'image' : 'file';
        if (type === 'image' ? validateSessionImageFile(file) : validateSessionFile(file)) {
          toast.error(t('scheduledMessage.invalidAttachment'), { description: file.name });
          continue;
        }
        const max = type === 'image' ? SESSION_IMAGE_MAX_COUNT : SESSION_FILE_MAX_COUNT;
        if (next.filter((item) => item.kind === type).length >= max) {
          toast.error(t('scheduledMessage.attachmentLimit'));
          break;
        }
        next.push({
          id: crypto.randomUUID(),
          kind: type,
          source: file,
          localSourcePath: getDroppedFileLocalPath(file) ?? undefined,
          name: file.name,
          mimeType: file.type,
          lastModified: file.lastModified,
        });
      }
      setAttachments(next);
    },
    [attachments, encrypted, t]
  );

  const deliver = useCallback(
    async (item: ColleagueOutboxItem) => {
      if (!runtime || !currentUserId) return;
      const update = (change: (rows: readonly ColleagueOutboxItem[]) => ColleagueOutboxItem[]) =>
        setOutboxes((all) => {
          const { [conversationKey]: current = NO_OUTBOX, ...rest } = all;
          const rows = change(current);
          return rows.length > 0 ? { ...rest, [conversationKey]: rows } : rest;
        });
      const patch = (change: Partial<ColleagueOutboxItem>) =>
        update((rows) => rows.map((row) => (row.id === item.id ? { ...row, ...change } : row)));
      update((rows) => [
        ...rows.filter((row) => row.id !== item.id),
        { ...item, state: 'sending', error: undefined },
      ]);
      try {
        await sendColleagueRequest({
          runtime,
          targetBot: bot,
          toOwnerName: colleagueName,
          kind: item.kind,
          text: item.text,
          attachments: item.attachments,
          token,
          fromUserId: currentUserId,
          fromUserName: resolveWorkspaceMemberDisplayName(members, currentUserId),
          fromSessionId: ownBot.activeSessionId,
          fromBotId: ownBot.id,
          // Uploads that finished are kept, so a retry continues from them.
          onAttachments: (next) => patch({ attachments: next }),
        });
        update((rows) => rows.filter((row) => row.id !== item.id));
      } catch (error) {
        patch({
          state: 'failed',
          error:
            error instanceof BotCollabSendError
              ? formatBotCollabSendError(error.code, t)
              : error instanceof Error
                ? error.message
                : String(error),
        });
      }
    },
    [
      bot,
      colleagueName,
      conversationKey,
      currentUserId,
      members,
      ownBot,
      runtime,
      setOutboxes,
      t,
      token,
    ]
  );

  const handleSend = () => {
    if (!canSend) return;
    void deliver({
      id: crypto.randomUUID(),
      kind,
      text: text.trim(),
      attachments,
      state: 'sending',
    });
    setText('');
    setAttachments([]);
  };

  const actions: ConversationActions = {
    cancellingId,
    onCancel: (request) => void cancelRequest(request),
    onResend: (request) => {
      const current: WorkspaceRuntime | null = store.get(activeWorkspaceRuntimeAtom);
      if (!current) return;
      void resendColleagueRequest(current, request).catch((error: unknown) =>
        toast.error(t('bot.collab.sendFailed', 'Failed to send request'), {
          description: error instanceof Error ? error.message : undefined,
        })
      );
    },
    onRetryOutbox: (item) => void deliver(item),
    onRemoveOutbox: (item) => {
      setOutboxes((all) => ({
        ...all,
        [conversationKey]: (all[conversationKey] ?? []).filter((row) => row.id !== item.id),
      }));
      // Back into the composer beside anything typed since, never discarded.
      setText((current) => [item.text, current].filter((part) => part.trim()).join('\n\n'));
      setAttachments((current) => [...item.attachments, ...current]);
      setKind(item.kind);
    },
  };

  return (
    <div {...stylex.props(styles.root)} data-testid="colleague-bot-chat">
      {header}
      <ColleagueConversationView
        entries={entries}
        outbox={outbox}
        colleagueName={colleagueName}
        actions={actions}
        renderIncoming={(request) => (
          <BotCollabIncomingRequestCard
            bot={ownBot}
            request={request}
            requesterName={colleagueName}
            embedded
          />
        )}
      />
      <div {...stylex.props(styles.footer)}>
        <ConversationColumn>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              addFiles(Array.from(event.target.files ?? []));
              event.target.value = '';
            }}
          />
          <ChatComposer
            variant="session"
            promptValue={text}
            onPromptChange={setText}
            onPromptKeyDown={(event: KeyboardEvent<ComposerInputElement>) => {
              if (
                event.key === 'Enter' &&
                !event.shiftKey &&
                !event.altKey &&
                !event.ctrlKey &&
                !event.metaKey &&
                !isImeComposingKeyboardEvent(event)
              ) {
                event.preventDefault();
                handleSend();
              }
            }}
            onPromptPaste={(event: ClipboardEvent<ComposerInputElement>) => {
              const files = Array.from(event.clipboardData.files);
              if (files.length === 0) return;
              event.preventDefault();
              addFiles(files);
            }}
            promptPlaceholder={t('bot.collab.chat.placeholder', "Message {{name}}'s assistant…", {
              name: colleagueName,
            })}
            promptRows={1}
            autoResize
            maxRows={8}
            fileItems={attachments.map((item) => ({
              id: item.id,
              name: item.name,
              sizeLabel: item.source ? formatFileSize(item.source.size) : '',
              status: item.ready ? ('uploaded' as const) : ('draft' as const),
              progress: item.progress ?? 0,
            }))}
            onFileRemove={(id) =>
              setAttachments((current) => current.filter((item) => item.id !== id))
            }
            onAttachmentAddClick={encrypted ? undefined : () => fileInputRef.current?.click()}
            onImageDrop={addFiles}
            replyBanner={
              <BotCollabSendModeBanner
                targetName={colleagueName}
                mode={kind}
                modes={['request', 'notify']}
                willAttachText={!blocked && isLongColleagueMessage(text)}
                onChange={(mode) => {
                  if (mode !== 'assistant') setKind(mode);
                }}
              />
            }
            statusMessage={blocked ? formatBotCollabSendError(blocked, t) : undefined}
            primaryAction={
              <Button
                type="button"
                icon
                variant="solid"
                size="small"
                shape="pill"
                disabled={!canSend}
                onMouseDown={(event) => event.preventDefault()}
                onClick={handleSend}
                aria-label={t('sessions.send', 'Send')}
                className={stylex.props(composerActionButtonTheme).className}
              >
                <ArrowUp size={16} aria-hidden="true" />
              </Button>
            }
          />
        </ConversationColumn>
      </div>
    </div>
  );
}

const NO_OUTBOX: readonly ColleagueOutboxItem[] = [];

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    width: '100%',
    minHeight: 0,
    minWidth: 0,
    backgroundColor: colors.background,
  },
  scroller: {
    display: 'flex',
    flexDirection: 'column-reverse',
    flex: '1 1 0%',
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
  },
  column: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    paddingBlock: space[4],
    marginBottom: 'auto',
  },
  footer: { flexShrink: 0 },
  row: { display: 'flex', flexDirection: 'column', gap: space[1], minWidth: 0 },
  rowOwn: { alignItems: 'flex-end', paddingInlineStart: '12%' },
  rowOther: { alignItems: 'flex-start', paddingInlineEnd: '12%' },
  rowOutcome: { alignItems: 'center' },
  bubble: {
    maxWidth: '100%',
    minWidth: 0,
    paddingBlock: space[2],
    paddingInline: space[3],
    borderRadius: radius.small,
    backgroundColor: colors.trayBackground,
    color: colors.label,
    fontSize: textScale.bodySize,
    lineHeight: textScale.bodyLeading,
    overflowWrap: 'anywhere',
  },
  bubbleOwn: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.accent} 14%)`,
  },
  plain: { whiteSpace: 'pre-wrap' },
  author: {
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    fontWeight: 600,
    color: colors.secondaryLabel,
  },
  answers: {
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    paddingInlineStart: space[2],
    borderInlineStartWidth: 2,
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: colors.separator,
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    color: colors.tertiaryLabel,
  },
  meta: {
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
  metaRow: { display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: space[1] },
  empty: {
    paddingBlock: space[4],
    textAlign: 'center',
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    color: colors.secondaryLabel,
  },
});
