import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { Dialog } from '@lody/ui/dialog';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  BOT_CHAT_TITLE_MAX_CHARS,
  canRenameBotChat,
  foldChannelThreads,
  formatBotChatDisplayTitle,
  type BotChatDoc,
  type BotChatLayout,
  type BotId,
  type WorkspaceBot,
} from '@lody/shared';
import {
  Check,
  CheckCheck,
  Copy,
  Hash,
  LogOut,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Settings2,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  aggregateBotChatDotState,
  BOT_CHAT_AVATAR_MASKS,
  buildBotChatAvatarMaskStyle,
  computeBotChatMenuItems,
  groupChannelViewChatsByBot,
  groupNormalViewBotChats,
  pickRepresentativeBotChat,
  resolveBotChatDotState,
  resolveBotChatLeaveCopy,
  type BotChatContextMenuActionId,
  type BotChatDotState,
} from './bot-chats-model';
import { BotSidebarAvatar } from './lody-bot-icon';

export interface BotChatMemberInfo {
  readonly userId: string;
  readonly name: string;
  readonly avatarUrl?: string | null;
}

export interface BotChatThreadSummary {
  readonly id: string;
  readonly label: string;
  readonly lastActivityTs?: number;
}

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    minWidth: 0,
  },
  headerRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[1],
    paddingInline: space[2],
    minHeight: 28,
  },
  headerTitle: {
    margin: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 600,
    color: colors.secondaryLabel,
    textTransform: 'uppercase',
    letterSpacing: '0.03em',
  },
  headerActions: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 2,
    position: 'relative',
  },
  iconBtn: {
    appearance: 'none',
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    cursor: 'pointer',
    width: 24,
    height: 24,
    borderRadius: radius.small,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    ':hover': {
      backgroundColor: colors.secondaryBackground,
      color: colors.label,
    },
  },
  group: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
  },
  groupHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingInline: space[2],
    paddingTop: space[1.5],
    paddingBottom: 2,
  },
  groupLabel: {
    margin: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 600,
    color: colors.tertiaryLabel,
  },
  list: {
    listStyle: 'none',
    margin: 0,
    padding: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
  },
  rowWrap: {
    position: 'relative',
  },
  row: {
    appearance: 'none',
    borderWidth: 0,
    backgroundColor: 'transparent',
    width: '100%',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: 6,
    paddingInline: space[2],
    paddingInlineEnd: 32,
    borderRadius: radius.medium,
    cursor: 'pointer',
    textAlign: 'start',
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    ':hover': {
      backgroundColor: colors.secondaryBackground,
      color: colors.label,
    },
  },
  rowSelected: {
    backgroundColor: colors.secondaryBackground,
    color: colors.label,
  },
  rowLabel: {
    flex: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  rowLabelUnread: {
    fontWeight: 600,
    color: colors.label,
  },
  rowLeadIcon: {
    width: 18,
    height: 18,
    flexShrink: 0,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: colors.tertiaryLabel,
  },
  dot: {
    position: 'absolute',
    right: 6,
    top: '50%',
    transform: 'translateY(-50%)',
    width: 8,
    height: 8,
    borderRadius: radius.full,
    pointerEvents: 'none',
  },
  dotUnread: {
    backgroundColor: colors.accent,
  },
  dotAttention: {
    backgroundColor: colors.warning,
  },
  rowMenuBtn: {
    position: 'absolute',
    right: 4,
    top: '50%',
    transform: 'translateY(-50%)',
    width: 24,
    height: 24,
    borderRadius: radius.small,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    opacity: 0,
    ':hover': {
      backgroundColor: colors.background,
      color: colors.label,
    },
  },
  rowMenuBtnVisible: {
    opacity: 1,
  },
  threadList: {
    listStyle: 'none',
    margin: 0,
    padding: 0,
    display: 'flex',
    flexDirection: 'column',
  },
  threadRowWrap: {
    position: 'relative',
    paddingInlineStart: 28,
  },
  threadLine: {
    position: 'absolute',
    left: 15.5,
    top: -2,
    bottom: 0,
    borderInlineStartWidth: 1,
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: colors.separator,
    pointerEvents: 'none',
  },
  threadLineLast: {
    bottom: '50%',
  },
  threadBranch: {
    position: 'absolute',
    left: 15.5,
    top: '50%',
    width: 10,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    pointerEvents: 'none',
  },
  threadBtn: {
    appearance: 'none',
    borderWidth: 0,
    backgroundColor: 'transparent',
    width: '100%',
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    paddingBlock: 4,
    paddingInline: space[2],
    borderRadius: radius.small,
    cursor: 'pointer',
    textAlign: 'start',
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    ':hover': {
      backgroundColor: colors.secondaryBackground,
      color: colors.label,
    },
  },
  threadBtnSelected: {
    backgroundColor: colors.secondaryBackground,
    color: colors.label,
    fontWeight: 500,
  },
  showMoreBtn: {
    appearance: 'none',
    borderWidth: 0,
    backgroundColor: 'transparent',
    paddingBlock: 4,
    paddingInline: space[2],
    marginInlineStart: 28,
    cursor: 'pointer',
    fontFamily: 'inherit',
    fontSize: text.captionSize,
    color: colors.tertiaryLabel,
    textAlign: 'start',
    ':hover': {
      color: colors.label,
    },
  },
  menuPopover: {
    position: 'absolute',
    top: '100%',
    right: 0,
    zIndex: 50,
    minWidth: 196,
    marginTop: 4,
    padding: 4,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.background,
    boxShadow: '0 8px 24px rgba(0,0,0,0.14)',
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
  },
  menuItem: {
    appearance: 'none',
    borderWidth: 0,
    backgroundColor: 'transparent',
    width: '100%',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: 6,
    paddingInline: space[2],
    borderRadius: radius.small,
    cursor: 'pointer',
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    color: colors.label,
    textAlign: 'start',
    ':hover': {
      backgroundColor: colors.secondaryBackground,
    },
  },
  menuItemDestructive: {
    color: colors.destructive,
  },
  menuSep: {
    height: 1,
    marginBlock: 3,
    backgroundColor: colors.separator,
  },
  avatarStack: {
    position: 'relative',
    display: 'block',
    flexShrink: 0,
    borderRadius: radius.full,
  },
  avatarStackMulti: {
    backgroundColor: colors.secondaryBackground,
  },
  avatarSlot: {
    position: 'absolute',
    display: 'flex',
    overflow: 'hidden',
    borderRadius: radius.full,
  },
  memberInitial: {
    width: '100%',
    height: '100%',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.secondaryBackground,
    color: colors.label,
    fontSize: 10,
    fontWeight: 600,
    userSelect: 'none',
  },
  divider: {
    height: 1,
    marginBlock: space[1.5],
    marginInline: space[2],
    backgroundColor: colors.separator,
  },
  emptySidebar: {
    paddingBlock: space[4],
    paddingInline: space[2],
    fontSize: text.footnoteSize,
    color: colors.tertiaryLabel,
    textAlign: 'center',
  },
  modalBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    padding: space[4],
  },
  field: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
  },
  fieldLabel: {
    fontSize: text.footnoteSize,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  input: {
    width: '100%',
    boxSizing: 'border-box',
    fontFamily: 'inherit',
    fontSize: text.subheadlineSize,
    color: colors.label,
    backgroundColor: colors.secondaryBackground,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    paddingBlock: 7,
    paddingInline: space[2],
  },
  peopleList: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    maxHeight: 220,
    overflowY: 'auto',
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    padding: space[1],
  },
  personOption: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: 5,
    paddingInline: space[2],
    borderRadius: radius.small,
    cursor: 'pointer',
    fontSize: text.subheadlineSize,
    color: colors.label,
    ':hover': {
      backgroundColor: colors.secondaryBackground,
    },
  },
  modalFooter: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[2],
    paddingBlock: space[3],
    paddingInline: space[4],
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    paddingBlock: 1,
    paddingInline: 6,
    borderRadius: radius.full,
    backgroundColor: colors.secondaryBackground,
    color: colors.secondaryLabel,
    fontSize: text.captionSize,
    fontWeight: 500,
  },
  introList: {
    listStyle: 'none',
    margin: 0,
    padding: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  introItemTitle: {
    margin: 0,
    fontSize: text.subheadlineSize,
    fontWeight: 600,
    color: colors.label,
  },
  introItemBody: {
    margin: '2px 0 0',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  addPopover: {
    position: 'absolute',
    right: 0,
    top: '100%',
    marginTop: 4,
    width: 256,
    maxHeight: 336,
    overflow: 'hidden',
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    padding: space[2],
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.background,
    boxShadow: '0 8px 24px rgba(0,0,0,0.16)',
    zIndex: 60,
  },
  addSearchRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    paddingBlock: 5,
    paddingInline: space[2],
    borderRadius: radius.small,
    backgroundColor: colors.secondaryBackground,
    color: colors.tertiaryLabel,
  },
  addSearchInput: {
    borderWidth: 0,
    backgroundColor: 'transparent',
    outline: 'none',
    flex: 1,
    minWidth: 0,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    color: colors.label,
  },
  emptyChannel: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[3],
    padding: space[8],
    textAlign: 'center',
  },
  emptyChannelTitle: {
    margin: 0,
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: text.headlineSize,
    fontWeight: 600,
    color: colors.label,
  },
  emptyChannelBody: {
    margin: 0,
    fontSize: text.subheadlineSize,
    color: colors.secondaryLabel,
    maxWidth: 360,
  },
  emptyChannelActions: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
  },
  renameRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
  },
  memberRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: 5,
    fontSize: text.subheadlineSize,
    color: colors.label,
  },
  settingsMemberHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    position: 'relative',
  },
});

/**
 * Exact Devin `ChatsPage` overlapping masked circular avatar stack (`Wo`/`Uo`/`Bo`).
 */
export function BotChatAvatarStack({
  botAvatarUrl,
  otherMembers,
  size = 36,
  active = false,
  botOnly = false,
}: {
  botAvatarUrl?: string | null;
  otherMembers: readonly BotChatMemberInfo[];
  size?: number;
  active?: boolean;
  botOnly?: boolean;
}) {
  const participants = botOnly ? [] : otherMembers.slice(0, 2);
  const totalSlots = 1 + participants.length;
  const scale = size / 36;
  const avatarSize = size <= 18 ? 16 : 28;

  if (totalSlots < 2) {
    return <BotSidebarAvatar avatarUrl={botAvatarUrl} active={active} size={avatarSize} />;
  }

  const layout = (BOT_CHAT_AVATAR_MASKS[totalSlots - 2] ?? BOT_CHAT_AVATAR_MASKS[0]!).map(
    ([x, y, d]) => [x * scale, y * scale, d * scale] as const
  );

  return (
    <span
      aria-hidden="true"
      {...stylex.props(styles.avatarStack, styles.avatarStackMulti)}
      style={{ width: size, height: size }}
    >
      {layout.map((slot, index) => {
        const [left, top, diameter] = slot;
        const mask = buildBotChatAvatarMaskStyle(slot, layout.slice(index + 1), scale);
        const member = index === 0 ? null : participants[index - 1];
        return (
          <span
            key={member ? member.userId : 'bot'}
            {...stylex.props(styles.avatarSlot)}
            style={{ left, top, width: diameter, height: diameter, ...mask }}
          >
            {member ? (
              member.avatarUrl ? (
                <img
                  src={member.avatarUrl}
                  alt=""
                  width={diameter}
                  height={diameter}
                  style={{ objectFit: 'cover' }}
                />
              ) : (
                <span {...stylex.props(styles.memberInitial)}>
                  {member.name.slice(0, 1).toUpperCase()}
                </span>
              )
            ) : (
              <BotSidebarAvatar avatarUrl={botAvatarUrl} active={active} size={16} />
            )}
          </span>
        );
      })}
    </span>
  );
}

/** First-time opt-in modal copied verbatim in structure from Devin `Eo`. */
export function BotChatChannelIntroDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog.Root open={open} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <Dialog.Content padding="none" gap="none" style={{ width: 'min(92vw, 480px)' }}>
        <Dialog.Header>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Dialog.Title>{t('chats.channelIntro.title', 'Welcome to Channel view')}</Dialog.Title>
            <span {...stylex.props(styles.badge)}>
              {t('chats.channelIntro.internalOnly', 'Internal only')}
            </span>
          </div>
          <Dialog.Description>
            {t(
              'chats.channelIntro.description',
              'Your chats with Bots, working the way Slack or Discord does.'
            )}
          </Dialog.Description>
        </Dialog.Header>
        <div {...stylex.props(styles.modalBody)}>
          <ul {...stylex.props(styles.introList)}>
            <li>
              <p {...stylex.props(styles.introItemTitle)}>
                {t('chats.channelIntro.familiarTitle', 'It works like Slack or Discord')}
              </p>
              <p {...stylex.props(styles.introItemBody)}>
                {t(
                  'chats.channelIntro.familiarBody',
                  'Each Bot has channels on the left, and you can switch back anytime.'
                )}
              </p>
            </li>
            <li>
              <p {...stylex.props(styles.introItemTitle)}>
                {t('chats.channelIntro.channelsTitle', 'Channels organize your work')}
              </p>
              <p {...stylex.props(styles.introItemBody)}>
                {t(
                  'chats.channelIntro.channelsBody',
                  'Create a channel for a topic or release and bring teammates in.'
                )}
              </p>
            </li>
            <li>
              <p {...stylex.props(styles.introItemTitle)}>
                {t('chats.channelIntro.threadsTitle', 'Threads keep sessions apart')}
              </p>
              <p {...stylex.props(styles.introItemBody)}>
                {t(
                  'chats.channelIntro.threadsBody',
                  'Reply in a thread, and many sessions can run at once without mixing in the channel.'
                )}
              </p>
            </li>
          </ul>
        </div>
        <div {...stylex.props(styles.modalFooter)}>
          <Button variant="primary" size="small" onClick={onClose}>
            {t('chats.channelIntro.done', 'Got it')}
          </Button>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}

/** Modal for creating a `1 Bot + N members` chat/channel (Devin `cs` / `ls`). */
export function BotChatCreateDialog({
  open,
  onOpenChange,
  ownedBots,
  eligibleMembers,
  defaultBotId,
  botFixed = false,
  isChannelView,
  onCreate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  ownedBots: readonly WorkspaceBot[];
  eligibleMembers: readonly BotChatMemberInfo[];
  defaultBotId?: BotId;
  botFixed?: boolean;
  isChannelView: boolean;
  onCreate: (input: {
    readonly botId: BotId;
    readonly title: string;
    readonly memberUserIds: readonly string[];
  }) => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const [selectedBotId, setSelectedBotId] = useState<BotId | undefined>(defaultBotId);
  const [title, setTitle] = useState('');
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSelectedBotId(defaultBotId ?? (ownedBots.length === 1 ? ownedBots[0]?.id : undefined));
    setTitle('');
    setMemberIds([]);
  }, [defaultBotId, open, ownedBots]);

  const effectiveBotId = botFixed ? defaultBotId : selectedBotId;
  const toggleMember = (userId: string) =>
    setMemberIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId]
    );

  const handleSubmit = async () => {
    if (!effectiveBotId || submitting) return;
    setSubmitting(true);
    try {
      await onCreate({ botId: effectiveBotId, title: title.trim(), memberUserIds: memberIds });
      onOpenChange(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content padding="none" gap="none" style={{ width: 'min(92vw, 420px)' }}>
        <Dialog.Header>
          <Dialog.Title>
            {isChannelView ? t('chats.newChannel', 'New channel') : t('chats.newChat', 'New chat')}
          </Dialog.Title>
          <Dialog.Description>
            {t('chats.newDescription', 'A chat is with one Bot and teammates you add.')}
          </Dialog.Description>
        </Dialog.Header>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmit();
          }}
        >
          <div {...stylex.props(styles.modalBody)}>
            {!botFixed ? (
              <label {...stylex.props(styles.field)}>
                <span {...stylex.props(styles.fieldLabel)}>{t('chats.botLabel', 'Bot')}</span>
                <select
                  value={effectiveBotId ?? ''}
                  onChange={(e) =>
                    setSelectedBotId((e.target.value || undefined) as BotId | undefined)
                  }
                  {...stylex.props(styles.input)}
                >
                  <option value="">{t('chats.botPlaceholder', 'Select a Bot…')}</option>
                  {ownedBots.map((bot) => (
                    <option key={bot.id} value={bot.id}>
                      {bot.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}

            <label {...stylex.props(styles.field)}>
              <span {...stylex.props(styles.fieldLabel)}>{t('chats.nameLabel', 'Name')}</span>
              <input
                type="text"
                maxLength={BOT_CHAT_TITLE_MAX_CHARS}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    void handleSubmit();
                  }
                }}
                placeholder={
                  isChannelView
                    ? t('chats.channelNamePlaceholder', 'e.g. release-v2')
                    : t('chats.namePlaceholder', 'Optional chat name')
                }
                {...stylex.props(styles.input)}
              />
            </label>

            <div {...stylex.props(styles.field)}>
              <span {...stylex.props(styles.fieldLabel)}>{t('chats.peopleLabel', 'People')}</span>
              <div {...stylex.props(styles.peopleList)}>
                {eligibleMembers.length === 0 ? (
                  <div {...stylex.props(styles.emptySidebar)}>
                    {t('chats.noPeopleToAdd', 'No teammates available to add')}
                  </div>
                ) : (
                  eligibleMembers.map((person) => (
                    <label key={person.userId} {...stylex.props(styles.personOption)}>
                      <input
                        type="checkbox"
                        checked={memberIds.includes(person.userId)}
                        onChange={() => toggleMember(person.userId)}
                      />
                      <span>{person.name}</span>
                    </label>
                  ))
                )}
              </div>
            </div>
          </div>
          <div {...stylex.props(styles.modalFooter)}>
            <Button variant="ghost" size="small" type="button" onClick={() => onOpenChange(false)}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button
              variant="primary"
              size="small"
              type="submit"
              disabled={!effectiveBotId || submitting}
            >
              {submitting ? t('chats.creating', 'Creating…') : t('common.create', 'Create')}
            </Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

/** Chat / Channel settings modal with inline rename, 256px Add person dropdown, and leave/delete confirm. */
export function BotChatSettingsDialog({
  open,
  onOpenChange,
  chat,
  bot,
  currentUserId,
  members,
  addableMembers,
  displayName,
  isChannelView,
  initiallyEditingName = false,
  onRename,
  onAddPerson,
  onLeaveOrDelete,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  chat: BotChatDoc;
  bot: WorkspaceBot | null | undefined;
  currentUserId: string;
  members: readonly BotChatMemberInfo[];
  addableMembers: readonly BotChatMemberInfo[];
  displayName: string;
  isChannelView: boolean;
  initiallyEditingName?: boolean;
  onRename: (nextTitle: string | undefined) => Promise<void> | void;
  onAddPerson: (userId: string) => Promise<void> | void;
  onLeaveOrDelete: (deleteChat: boolean) => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const editable = canRenameBotChat(chat, bot, currentUserId);
  const [editing, setEditing] = useState(initiallyEditingName && editable);
  const [draftName, setDraftName] = useState(chat.title ?? '');
  const [addOpen, setAddOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [confirmLeaveOpen, setConfirmLeaveOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setEditing(initiallyEditingName && editable);
    setDraftName(chat.title ?? '');
    setAddOpen(false);
    setQuery('');
    setConfirmLeaveOpen(false);
  }, [chat.title, editable, initiallyEditingName, open]);

  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  const filteredAddable = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? addableMembers.filter((m) => m.name.toLowerCase().includes(q)) : addableMembers;
  }, [addableMembers, query]);

  const leaveCopy = resolveBotChatLeaveCopy(chat, currentUserId, displayName, isChannelView);

  const commitRename = async () => {
    const trimmed = draftName.trim();
    if (trimmed !== (chat.title ?? '')) {
      await onRename(trimmed || undefined);
    }
    setEditing(false);
  };

  return (
    <>
      <Dialog.Root open={open} onOpenChange={onOpenChange}>
        <Dialog.Content padding="none" gap="none" style={{ width: 'min(92vw, 440px)' }}>
          <Dialog.Header>
            <Dialog.Title>
              {isChannelView
                ? t('chats.settings_channels', 'Channel settings')
                : t('chats.settings', 'Chat settings')}
            </Dialog.Title>
          </Dialog.Header>
          <div {...stylex.props(styles.modalBody)}>
            <div {...stylex.props(styles.field)}>
              <span {...stylex.props(styles.fieldLabel)}>
                {isChannelView
                  ? t('chats.name_channels', 'Channel name')
                  : t('chats.name', 'Chat name')}
              </span>
              {editing && editable ? (
                <div {...stylex.props(styles.renameRow)}>
                  <input
                    ref={inputRef}
                    type="text"
                    maxLength={BOT_CHAT_TITLE_MAX_CHARS}
                    value={draftName}
                    placeholder={displayName}
                    onChange={(e) => setDraftName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void commitRename();
                      } else if (e.key === 'Escape') {
                        setDraftName(chat.title ?? '');
                        setEditing(false);
                      }
                    }}
                    {...stylex.props(styles.input)}
                  />
                  <Button size="small" variant="primary" onClick={() => void commitRename()}>
                    <Check size={14} aria-hidden="true" />
                  </Button>
                </div>
              ) : (
                <div {...stylex.props(styles.renameRow)}>
                  <span style={{ flex: 1, fontWeight: 600 }}>{displayName}</span>
                  {editable ? (
                    <Button size="small" variant="ghost" onClick={() => setEditing(true)}>
                      <Pencil size={13} aria-hidden="true" />
                    </Button>
                  ) : null}
                </div>
              )}
            </div>

            <div {...stylex.props(styles.field)}>
              <div {...stylex.props(styles.settingsMemberHeader)}>
                <span {...stylex.props(styles.fieldLabel)}>
                  {t('chats.members', 'Members')} ({members.length})
                </span>
                <Button size="small" variant="secondary" onClick={() => setAddOpen((v) => !v)}>
                  <UserPlus size={13} aria-hidden="true" />
                  {t('chats.addPerson', 'Add person')}
                </Button>
                {addOpen ? (
                  <div {...stylex.props(styles.addPopover)}>
                    <div {...stylex.props(styles.addSearchRow)}>
                      <Search size={13} aria-hidden="true" />
                      <input
                        autoFocus
                        type="text"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder={t('chats.searchPeople', 'Search people')}
                        aria-label={t('chats.searchPeople', 'Search people')}
                        {...stylex.props(styles.addSearchInput)}
                      />
                      <button
                        type="button"
                        onClick={() => setAddOpen(false)}
                        {...stylex.props(styles.iconBtn)}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    </div>
                    <div style={{ overflowY: 'auto', flex: 1 }}>
                      {filteredAddable.length === 0 ? (
                        <div {...stylex.props(styles.emptySidebar)}>
                          {t('chats.noPeopleToAdd', 'No people to add')}
                        </div>
                      ) : (
                        filteredAddable.map((person) => (
                          <button
                            key={person.userId}
                            type="button"
                            onClick={() => {
                              void onAddPerson(person.userId);
                              setAddOpen(false);
                              setQuery('');
                            }}
                            {...stylex.props(styles.menuItem)}
                          >
                            <span>{person.name}</span>
                          </button>
                        ))
                      )}
                    </div>
                  </div>
                ) : null}
              </div>
              <div>
                {members.map((m) => (
                  <div key={m.userId} {...stylex.props(styles.memberRow)}>
                    <span>
                      {m.name}
                      {m.userId === currentUserId ? ` ${t('chats.you', '(you)')}` : ''}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
          <div {...stylex.props(styles.modalFooter)} style={{ justifyContent: 'space-between' }}>
            {!chat.mainChatOf || (bot && bot.ownerUserId !== currentUserId) ? (
              <Button
                variant="ghost"
                size="small"
                onClick={() => setConfirmLeaveOpen(true)}
                style={{ color: colors.destructive }}
              >
                {leaveCopy.confirmLabel}
              </Button>
            ) : (
              <span />
            )}
            <Button variant="primary" size="small" onClick={() => onOpenChange(false)}>
              {t('chats.done', 'Done')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>

      <Dialog.Root open={confirmLeaveOpen} onOpenChange={setConfirmLeaveOpen}>
        <Dialog.Content padding="none" gap="none" style={{ width: 'min(92vw, 380px)' }}>
          <Dialog.Header>
            <Dialog.Title>{leaveCopy.title}</Dialog.Title>
            <Dialog.Description>{leaveCopy.description}</Dialog.Description>
          </Dialog.Header>
          <div {...stylex.props(styles.modalFooter)}>
            <Button variant="ghost" size="small" onClick={() => setConfirmLeaveOpen(false)}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button
              variant="primary"
              size="small"
              onClick={() => {
                setConfirmLeaveOpen(false);
                onOpenChange(false);
                void onLeaveOrDelete(leaveCopy.deleteChat);
              }}
            >
              {leaveCopy.confirmLabel}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </>
  );
}

/** Exact Devin `XT` empty channel state. */
export function BotChatEmptyChannelView({
  botName,
  botAvatarUrl,
  otherMembers,
  channelName,
  canRename,
  onRename,
  onOpenSettings,
}: {
  botName: string;
  botAvatarUrl?: string | null;
  otherMembers: readonly BotChatMemberInfo[];
  channelName: string;
  canRename: boolean;
  onRename: () => void;
  onOpenSettings: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div {...stylex.props(styles.emptyChannel)} data-bot-empty-channel="">
      <BotChatAvatarStack
        botAvatarUrl={botAvatarUrl}
        otherMembers={otherMembers.slice(0, 4)}
        size={48}
      />
      <h2 {...stylex.props(styles.emptyChannelTitle)}>
        <Hash size={18} aria-hidden="true" />
        <span>{channelName}</span>
      </h2>
      <p {...stylex.props(styles.emptyChannelBody)}>
        {t(
          'chats.channelEmpty.description',
          'Message {{botName}} here, or add teammates to this channel',
          { botName }
        )}
      </p>
      <div {...stylex.props(styles.emptyChannelActions)}>
        {canRename ? (
          <Button variant="secondary" size="small" onClick={onRename}>
            {t('chats.rename', 'Rename')}
          </Button>
        ) : null}
        <Button variant="secondary" size="small" onClick={onOpenSettings}>
          {t('chats.settings_channels', 'Channel settings')}
        </Button>
      </div>
    </div>
  );
}

function ChatDot({ state }: { state: BotChatDotState }) {
  if (!state) return null;
  return (
    <span
      role="status"
      aria-label={state === 'attention' ? 'Needs you' : 'Unread'}
      {...stylex.props(styles.dot, state === 'attention' ? styles.dotAttention : styles.dotUnread)}
    />
  );
}

/**
 * Dual-view Bot Chats sidebar copying Devin `ChatsPage-e1UYR6wb.js`:
 * - `bubbles` (Normal view): `Pinned` -> `Your Bots` -> `Team's Bots`
 * - `rows` (Channel view): per-Bot list + `Main chat` + `Channels` + folded thread tree
 */
export function BotChatsSidebar({
  layout,
  chats,
  botsById,
  botAvatarsById,
  currentUserId,
  selectedChatId,
  openThreadId,
  pinnedChatIds,
  unreadChatIds,
  attentionChatIds,
  threadsByChatId,
  resolveMember,
  onToggleLayout,
  onSelectChat,
  onSelectThread,
  onTogglePin,
  onMarkRead,
  onCopyLink,
  onOpenCreate,
  onOpenSettings,
  onOpenBotSettings,
  onRequestLeaveOrDelete,
}: {
  layout: BotChatLayout;
  chats: readonly BotChatDoc[];
  botsById: ReadonlyMap<BotId, WorkspaceBot>;
  botAvatarsById: ReadonlyMap<string, string>;
  currentUserId: string;
  selectedChatId: string | null;
  openThreadId?: string | null;
  pinnedChatIds: ReadonlySet<string>;
  unreadChatIds: ReadonlySet<string>;
  attentionChatIds: ReadonlySet<string>;
  threadsByChatId?: ReadonlyMap<string, readonly BotChatThreadSummary[]>;
  resolveMember: (userId: string) => BotChatMemberInfo;
  onToggleLayout: (next: BotChatLayout) => void;
  onSelectChat: (chatId: string) => void;
  onSelectThread?: (chatId: string, threadId: string) => void;
  onTogglePin: (chatId: string, pinned: boolean) => void;
  onMarkRead: (chatId: string) => void;
  onCopyLink: (chatId: string) => void;
  onOpenCreate: (botId?: BotId, botFixed?: boolean) => void;
  onOpenSettings: (chatId: string, rename?: boolean) => void;
  onOpenBotSettings: (botId: BotId) => void;
  onRequestLeaveOrDelete: (chatId: string, deleteChat: boolean) => void;
}) {
  const { t } = useTranslation();
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const [openRowMenuId, setOpenRowMenuId] = useState<string | null>(null);
  const [hoveredRowId, setHoveredRowId] = useState<string | null>(null);
  const [expandedThreads, setExpandedThreads] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (!headerMenuOpen && !openRowMenuId) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      const element = target instanceof Element ? target : null;
      if (headerMenuOpen && !element?.closest('[data-bot-chats-header-menu]')) {
        setHeaderMenuOpen(false);
      }
      if (openRowMenuId && !element?.closest('[data-bot-chats-row-menu]')) {
        setOpenRowMenuId(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (headerMenuOpen) setHeaderMenuOpen(false);
      if (openRowMenuId) setOpenRowMenuId(null);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [headerMenuOpen, openRowMenuId]);

  const isChannelView = layout === 'rows';
  const normalGroups = useMemo(
    () => groupNormalViewBotChats(chats, botsById, pinnedChatIds, currentUserId),
    [botsById, chats, currentUserId, pinnedChatIds]
  );
  const channelByBot = useMemo(() => groupChannelViewChatsByBot(chats), [chats]);

  const activeChat = chats.find((c) => c.chatId === selectedChatId) ?? null;
  const activeBotId = activeChat?.botId ?? channelByBot.keys().next().value ?? null;
  const activeBotChats = activeBotId ? (channelByBot.get(activeBotId) ?? []) : [];
  const mainChat = activeBotChats.find((c) => c.mainChatOf === activeBotId) ?? null;
  const customChannels = activeBotChats.filter((c) => !c.mainChatOf);

  const renderMenu = (
    chat: BotChatDoc,
    canPin: boolean,
    allowLeave: boolean,
    displayName: string
  ) => {
    const bot = botsById.get(chat.botId);
    const pinned = pinnedChatIds.has(chat.chatId);
    const isUnread = unreadChatIds.has(chat.chatId);
    const items = computeBotChatMenuItems({
      chat,
      bot,
      currentUserId,
      pinned,
      isUnread,
      canPin,
      allowLeave,
      isChannelView,
    });
    const leaveCopy = resolveBotChatLeaveCopy(chat, currentUserId, displayName, isChannelView);
    const handle = (id: BotChatContextMenuActionId) => {
      setOpenRowMenuId(null);
      switch (id) {
        case 'pin':
          onTogglePin(chat.chatId, !pinned);
          return;
        case 'rename':
          onOpenSettings(chat.chatId, true);
          return;
        case 'mark_read':
          onMarkRead(chat.chatId);
          return;
        case 'copy_link':
          onCopyLink(chat.chatId);
          return;
        case 'chat_settings':
          onOpenSettings(chat.chatId, false);
          return;
        case 'bot_settings':
          onOpenBotSettings(chat.botId);
          return;
        case 'leave_or_delete':
          onRequestLeaveOrDelete(chat.chatId, leaveCopy.deleteChat);
          return;
      }
    };
    return (
      <div {...stylex.props(styles.menuPopover)} role="menu" data-bot-chats-row-menu="">
        {items.map((id) => {
          const destructive = id === 'leave_or_delete';
          return (
            <div key={id}>
              {id === 'bot_settings' || destructive ? (
                <div {...stylex.props(styles.menuSep)} />
              ) : null}
              <button
                type="button"
                role="menuitem"
                onClick={() => handle(id)}
                {...stylex.props(styles.menuItem, destructive && styles.menuItemDestructive)}
              >
                {id === 'pin' ? pinned ? <PinOff size={13} /> : <Pin size={13} /> : null}
                {id === 'rename' ? <Pencil size={13} /> : null}
                {id === 'mark_read' ? <CheckCheck size={13} /> : null}
                {id === 'copy_link' ? <Copy size={13} /> : null}
                {id === 'chat_settings' ? <Settings size={13} /> : null}
                {id === 'bot_settings' ? <Settings2 size={13} /> : null}
                {destructive ? (
                  leaveCopy.deleteChat ? (
                    <Trash2 size={13} />
                  ) : (
                    <LogOut size={13} />
                  )
                ) : null}
                <span>
                  {id === 'pin'
                    ? pinned
                      ? t('chats.unpinFromTop', 'Unpin from top')
                      : t('chats.pinToTop', 'Pin to top')
                    : id === 'rename'
                      ? t('chats.rename', 'Rename')
                      : id === 'mark_read'
                        ? t('chats.markRead', 'Mark as read')
                        : id === 'copy_link'
                          ? t('common.copyLink', 'Copy link')
                          : id === 'chat_settings'
                            ? isChannelView
                              ? t('chats.settings_channels', 'Channel settings')
                              : t('chats.settings', 'Chat settings')
                            : id === 'bot_settings'
                              ? t('chats.botSettings', '{{botName}} settings', {
                                  botName: bot?.name ?? 'Bot',
                                })
                              : leaveCopy.confirmLabel}
                </span>
              </button>
            </div>
          );
        })}
      </div>
    );
  };

  const renderChatRow = (
    chat: BotChatDoc,
    opts: {
      canPin: boolean;
      allowLeave: boolean;
      hash?: boolean;
      botOnly?: boolean;
      labelOverride?: string;
      dotOverride?: BotChatDotState;
    }
  ) => {
    const bot = botsById.get(chat.botId);
    const botName = bot?.name ?? 'Bot';
    const others = chat.memberUserIds.filter((id) => id !== currentUserId).map(resolveMember);
    const label =
      opts.labelOverride ??
      formatBotChatDisplayTitle({
        chat,
        botName,
        currentUserId,
        resolveMemberName: (id) => resolveMember(id).name,
        mode: layout,
      });
    const selected = chat.chatId === selectedChatId;
    const dot =
      opts.dotOverride ??
      resolveBotChatDotState(
        attentionChatIds.has(chat.chatId),
        unreadChatIds.has(chat.chatId) && !selected
      );
    const menuOpen = openRowMenuId === chat.chatId;
    const hovered = hoveredRowId === chat.chatId;

    return (
      <li
        key={chat.chatId}
        {...stylex.props(styles.rowWrap)}
        onMouseEnter={() => setHoveredRowId(chat.chatId)}
        onMouseLeave={() => setHoveredRowId((cur) => (cur === chat.chatId ? null : cur))}
        onContextMenu={(e) => {
          e.preventDefault();
          setOpenRowMenuId(chat.chatId);
        }}
      >
        <button
          type="button"
          onClick={() => onSelectChat(chat.chatId)}
          aria-current={selected ? 'page' : undefined}
          {...stylex.props(styles.row, selected && styles.rowSelected)}
        >
          {opts.hash ? (
            <span {...stylex.props(styles.rowLeadIcon)}>
              <Hash size={15} aria-hidden="true" />
            </span>
          ) : (
            <BotChatAvatarStack
              botAvatarUrl={botAvatarsById.get(chat.botId)}
              otherMembers={others}
              size={22}
              active={selected}
              botOnly={opts.botOnly}
            />
          )}
          <span {...stylex.props(styles.rowLabel, dot && styles.rowLabelUnread)}>{label}</span>
        </button>
        {dot && !hovered && !menuOpen ? <ChatDot state={dot} /> : null}
        <button
          type="button"
          aria-label={t('chats.rowMenu', 'Chat options')}
          data-bot-chats-row-menu=""
          onClick={() => setOpenRowMenuId((cur) => (cur === chat.chatId ? null : chat.chatId))}
          {...stylex.props(styles.rowMenuBtn, (hovered || menuOpen) && styles.rowMenuBtnVisible)}
        >
          <MoreHorizontal size={14} aria-hidden="true" />
        </button>
        {menuOpen ? renderMenu(chat, opts.canPin, opts.allowLeave, label) : null}
      </li>
    );
  };

  const renderChannelWithThreads = (chat: BotChatDoc) => {
    const rawThreads = threadsByChatId?.get(chat.chatId) ?? [];
    const { visible, hiddenCount } = foldChannelThreads(
      rawThreads,
      openThreadId,
      expandedThreads.has(chat.chatId)
    );
    return (
      <div key={chat.chatId}>
        {renderChatRow(chat, { canPin: false, allowLeave: true, hash: true })}
        {visible.length > 0 ? (
          <ul {...stylex.props(styles.threadList)}>
            {visible.map((thread, index) => {
              const last = index === visible.length - 1 && hiddenCount === 0;
              return (
                <li key={thread.id} {...stylex.props(styles.threadRowWrap)}>
                  <span {...stylex.props(styles.threadLine, last && styles.threadLineLast)} />
                  <span {...stylex.props(styles.threadBranch)} />
                  <button
                    type="button"
                    onClick={() => onSelectThread?.(chat.chatId, thread.id)}
                    {...stylex.props(
                      styles.threadBtn,
                      openThreadId === thread.id && styles.threadBtnSelected
                    )}
                  >
                    <MessageSquare size={12} aria-hidden="true" />
                    <span {...stylex.props(styles.rowLabel)}>{thread.label}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}
        {hiddenCount > 0 ? (
          <button
            type="button"
            onClick={() =>
              setExpandedThreads((prev) => {
                const next = new Set(prev);
                next.add(chat.chatId);
                return next;
              })
            }
            {...stylex.props(styles.showMoreBtn)}
          >
            {t('chats.showMoreThreads', 'Show {{count}} more', { count: hiddenCount })}
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <div {...stylex.props(styles.root)} data-bot-chats-sidebar={layout}>
      <div {...stylex.props(styles.headerRow)}>
        <h3 {...stylex.props(styles.headerTitle)}>{t('chats.title', 'Chats')}</h3>
        <div {...stylex.props(styles.headerActions)}>
          {!isChannelView || chats.length === 0 ? (
            <button
              type="button"
              title={
                isChannelView
                  ? t('chats.newChannel', 'New channel')
                  : t('chats.newChat', 'New chat')
              }
              onClick={() => onOpenCreate(undefined, false)}
              {...stylex.props(styles.iconBtn)}
            >
              <Plus size={14} aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            aria-label={t('chats.more', 'More options')}
            data-bot-chats-header-menu=""
            onClick={() => setHeaderMenuOpen((v) => !v)}
            {...stylex.props(styles.iconBtn)}
          >
            <MoreHorizontal size={14} aria-hidden="true" />
          </button>
          {headerMenuOpen ? (
            <div {...stylex.props(styles.menuPopover)} role="menu" data-bot-chats-header-menu="">
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={isChannelView}
                onClick={() => {
                  setHeaderMenuOpen(false);
                  onToggleLayout(isChannelView ? 'bubbles' : 'rows');
                }}
                {...stylex.props(styles.menuItem)}
              >
                <Hash size={13} aria-hidden="true" />
                <span style={{ flex: 1 }}>{t('sidebar.channelView', 'Channel view')}</span>
                {isChannelView ? <Check size={13} aria-hidden="true" /> : null}
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {chats.length === 0 ? (
        <div {...stylex.props(styles.emptySidebar)}>
          {isChannelView
            ? t('chats.empty_channels', 'No channels yet')
            : t('chats.empty', 'No chats yet')}
        </div>
      ) : !isChannelView ? (
        <>
          {normalGroups.pinned.length > 0 ? (
            <section {...stylex.props(styles.group)}>
              <div {...stylex.props(styles.groupHeader)}>
                <h4 {...stylex.props(styles.groupLabel)}>{t('chats.pinned', 'Pinned')}</h4>
              </div>
              <ul {...stylex.props(styles.list)}>
                {normalGroups.pinned.map((chat) =>
                  renderChatRow(chat, { canPin: true, allowLeave: true })
                )}
              </ul>
            </section>
          ) : null}
          {normalGroups.personal.length > 0 ? (
            <section {...stylex.props(styles.group)}>
              <div {...stylex.props(styles.groupHeader)}>
                <h4 {...stylex.props(styles.groupLabel)}>
                  {t('chats.personalSection', 'Your Bots')}
                </h4>
              </div>
              <ul {...stylex.props(styles.list)}>
                {normalGroups.personal.map((chat) =>
                  renderChatRow(chat, { canPin: true, allowLeave: true })
                )}
              </ul>
            </section>
          ) : null}
          {normalGroups.team.length > 0 ? (
            <section {...stylex.props(styles.group)}>
              <div {...stylex.props(styles.groupHeader)}>
                <h4 {...stylex.props(styles.groupLabel)}>
                  {t('chats.teamSection', "Team's Bots")}
                </h4>
              </div>
              <ul {...stylex.props(styles.list)}>
                {normalGroups.team.map((chat) =>
                  renderChatRow(chat, { canPin: true, allowLeave: true })
                )}
              </ul>
            </section>
          ) : null}
        </>
      ) : (
        <>
          <ul {...stylex.props(styles.list)}>
            {Array.from(channelByBot.entries()).map(([botId, botChats]) => {
              const rep = pickRepresentativeBotChat(botChats, pinnedChatIds);
              if (!rep) return null;
              const bot = botsById.get(botId);
              const aggDot =
                botId === activeBotId
                  ? undefined
                  : aggregateBotChatDotState(botChats, unreadChatIds, attentionChatIds);
              return renderChatRow(rep, {
                canPin: true,
                allowLeave: Boolean(rep.mainChatOf),
                botOnly: true,
                labelOverride: bot?.name ?? 'Bot',
                dotOverride: aggDot,
              });
            })}
          </ul>
          {activeBotId ? (
            <>
              <div {...stylex.props(styles.divider)} />
              {mainChat ? (
                <ul {...stylex.props(styles.list)}>{renderChannelWithThreads(mainChat)}</ul>
              ) : null}
              <section {...stylex.props(styles.group)}>
                <div {...stylex.props(styles.groupHeader)}>
                  <h4 {...stylex.props(styles.groupLabel)}>
                    {t('chats.sectionChannels', 'Channels')}
                  </h4>
                  <button
                    type="button"
                    aria-label={t('chats.newChannel', 'New channel')}
                    onClick={() => onOpenCreate(activeBotId, true)}
                    {...stylex.props(styles.iconBtn)}
                  >
                    <Plus size={13} aria-hidden="true" />
                  </button>
                </div>
                <ul {...stylex.props(styles.list)}>
                  {customChannels.map((ch) => renderChannelWithThreads(ch))}
                </ul>
              </section>
            </>
          ) : null}
        </>
      )}
    </div>
  );
}
