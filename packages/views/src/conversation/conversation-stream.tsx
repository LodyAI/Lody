import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { CheckCircle2, ChevronRight, Copy, Info, Terminal, UserIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { cn } from '../lib/cn';
import { withClassName } from '../lib/stylex';
import { MarkdownView } from '../markdown/markdown-view';
import { themeColors } from '../tokens/theme-colors.stylex';
import { AssistantEditedFiles, type AssistantEditedFileEntry } from './assistant-edited-files';
import { ConversationColumnView } from './conversation-layout';
import { conversation } from './conversation.tokens.stylex';
import {
  CommentReferenceCard,
  VisualAnnotationReferenceCard,
  type CommentReferenceView,
  type VisualAnnotationReferenceView,
} from './reference-cards';
import { conversationSurface } from './surface';
import { prepareTerminalPreview } from './terminal-preview';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export type ConversationLayoutVariant = 'desktop' | 'mobile';
export type ConversationToolKind = 'read' | 'edit' | 'execute' | 'search' | 'other';
export type ConversationToolStatus = 'in_progress' | 'completed' | 'failed';

export type ConversationToolCallItem = {
  type: 'tool_call';
  id: string;
  kind: ConversationToolKind;
  title: string;
  status: ConversationToolStatus;
  command?: string;
  output?: string;
  exitCode?: number;
};

export type ConversationThinkingItem = {
  type: 'thinking';
  id?: string;
  text: string;
  streaming?: boolean;
};

export type ConversationImageItem = {
  src: string;
  width: number;
  height: number;
  fileName: string;
};

export type ConversationTerminalItem = {
  type: 'terminal';
  id?: string;
  command?: string;
  output: string;
  exitCode?: number;
  title?: string;
};

export type ConversationAssistantItem =
  | { type: 'text'; text: string }
  | ConversationToolCallItem
  | ConversationThinkingItem
  | ConversationTerminalItem
  | { type: 'image'; image: ConversationImageItem }
  | { type: 'edited_files'; files: readonly AssistantEditedFileEntry[] };

export type ConversationChatUser = {
  name: string;
  avatarUrl?: string;
};

export type ConversationUserMessage = {
  id: string;
  role: 'user';
  timestampLabel?: string;
  text?: string;
  annotation?: VisualAnnotationReferenceView;
  commentReference?: CommentReferenceView;
  images?: readonly ConversationImageItem[];
  delivered?: boolean;
};

export type ConversationAssistantMessage = {
  id: string;
  role: 'assistant';
  timestampLabel?: string;
  durationLabel?: string;
  items: readonly ConversationAssistantItem[];
  finished: boolean;
  modelLabel?: string;
  leadingBadge?: ReactNode;
};

export type ConversationMessage = ConversationUserMessage | ConversationAssistantMessage;

const MONO = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

const styles = stylex.create({
  streamShell: {
    position: 'relative',
    height: '100%',
    backgroundColor: themeColors.background,
    containerType: 'inline-size',
  },
  scroller: {
    position: 'relative',
    display: 'block',
    width: '100%',
    height: '100%',
    overflowX: 'hidden',
    overflowY: 'auto',
    paddingTop: 'calc(var(--conversation-top-inset, 0px) + 1.5rem)',
    paddingBottom: '1.5rem',
  },
  topFade: {
    pointerEvents: 'none',
    position: 'absolute',
    insetInline: 0,
    top: 0,
    height: '3rem',
    backgroundImage: 'linear-gradient(to bottom, hsl(var(--background)), transparent)',
  },
  rowRelative: { position: 'relative' },
  assistantInner: {
    width: '100%',
    maxWidth: '800px',
    overflowWrap: 'break-word',
    fontSize: '14px',
  },
  tonePrimary: { color: colors.label },
  toneMuted: { color: colors.secondaryLabel },
  disclosureBtn: {
    display: 'flex',
    width: '100%',
    alignItems: 'center',
    borderWidth: 0,
    backgroundColor: 'transparent',
    cursor: 'pointer',
    paddingBlock: '2px',
    textAlign: 'left',
    color: colors.secondaryLabel,
  },
  disclosureDesktop: {
    justifyContent: 'flex-start',
    gap: '4px',
    paddingInline: '4px',
  },
  disclosureMobile: {
    gap: space[1.5],
    borderRadius: radius.mini,
    paddingRight: space[1],
    fontSize: '12.5px',
    fontWeight: 500,
    lineHeight: 1.35,
    backgroundColor: { default: 'transparent', ':hover': conversation.activityHoverFill },
  },
  disclosureLabel: {
    minWidth: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontVariantNumeric: 'tabular-nums',
  },
  chevron: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
    color: colors.secondaryLabel,
    transitionProperty: 'transform',
    transitionDuration: '150ms',
  },
  chevronOpen: { transform: 'rotate(90deg)' },
  expandedGroup: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    paddingLeft: space[3],
    paddingBlock: space[1],
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: colors.separator,
    marginLeft: space[1.5],
    marginTop: space[1],
  },
  toolRow: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    minWidth: 0,
  },
  toolHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    borderWidth: 0,
    backgroundColor: 'transparent',
    paddingBlock: '2px',
    paddingInline: '4px',
    borderRadius: radius.mini,
    textAlign: 'left',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: { default: colors.secondaryLabel, ':hover': colors.label },
  },
  toolHeaderClickable: { cursor: 'pointer' },
  statusDot: {
    width: '6px',
    height: '6px',
    borderRadius: radius.full,
    flexShrink: 0,
  },
  dotRunning: { backgroundColor: themeColors.statusWarning },
  dotCompleted: { backgroundColor: themeColors.statusSuccess },
  dotFailed: { backgroundColor: colors.destructive },
  toolTitle: {
    minWidth: 0,
    flex: 1,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  sheet: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    overflow: 'hidden',
    backgroundColor: 'hsl(var(--composer, var(--muted)))',
    boxShadow: shadow.card,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    color: colors.label,
  },
  sheetHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    paddingInline: space[3],
    paddingBlock: space[1.5],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    fontSize: text.captionSize,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  sheetSection: {
    minWidth: 0,
    paddingInline: space[3],
    paddingBlock: space[2],
    boxShadow: { default: `inset 0 1px 0 ${colors.separator}`, ':first-child': 'none' },
  },
  commandLine: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[2],
  },
  prompt: {
    flexShrink: 0,
    color: colors.tertiaryLabel,
    fontFamily: MONO,
    fontSize: '12px',
    userSelect: 'none',
  },
  monoCode: {
    flex: 1,
    minWidth: 0,
    margin: 0,
    fontFamily: MONO,
    fontSize: '12px',
    lineHeight: 1.5,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    color: colors.label,
  },
  monoOutput: {
    margin: 0,
    fontFamily: MONO,
    fontSize: '12px',
    lineHeight: 1.5,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    color: colors.secondaryLabel,
  },
  exitError: {
    display: 'block',
    marginTop: space[1],
    fontFamily: MONO,
    fontSize: text.captionSize,
    color: colors.destructive,
  },
  thinkingBody: {
    paddingLeft: space[3],
    paddingBlock: space[1],
    borderLeftWidth: '2px',
    borderLeftStyle: 'solid',
    borderLeftColor: colors.separator,
    marginLeft: space[1.5],
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  imageRow: {
    display: 'flex',
    width: '100%',
    justifyContent: 'flex-start',
  },
  imageFrame: {
    display: 'inline-flex',
    maxWidth: '100%',
    flexDirection: 'column',
    overflow: 'hidden',
    borderRadius: radius.large,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.wellBackground,
  },
  imageEl: {
    display: 'block',
    maxHeight: '10.5rem',
    maxWidth: '100%',
    objectFit: 'contain',
  },
  footerRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-start',
    gap: space[2],
    minHeight: '28px',
    fontSize: '11px',
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  footerActions: {
    display: 'flex',
    alignItems: 'center',
    gap: '2px',
  },
  icon14: { width: '14px', height: '14px', flexShrink: 0 },
  avatar: {
    position: 'relative',
    display: 'flex',
    width: '32px',
    height: '32px',
    flexShrink: 0,
    overflow: 'hidden',
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.wellBackground,
    color: colors.secondaryLabel,
  },
  avatarMobile: {
    width: '28px',
    height: '28px',
  },
  avatarImg: {
    width: '100%',
    height: '100%',
    objectFit: 'cover',
  },
  checkIcon: {
    width: '14px',
    height: '14px',
    color: themeColors.primary,
  },
  userCopyRow: {
    display: 'flex',
    gap: '2px',
  },
  leadingHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    marginBottom: space[1.5],
    fontSize: '11px',
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
});

export interface ProcessDisclosureRowProps {
  label: string;
  variant?: ConversationLayoutVariant;
  expanded?: boolean;
  defaultExpanded?: boolean;
  onToggle?: (next: boolean) => void;
  children?: ReactNode;
  className?: string;
}

export function ProcessDisclosureRow({
  label,
  variant = 'desktop',
  expanded: controlledExpanded,
  defaultExpanded = false,
  onToggle,
  children,
  className,
}: ProcessDisclosureRowProps) {
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(defaultExpanded);
  const isExpanded = controlledExpanded ?? uncontrolledExpanded;
  const hasChildren = Boolean(children);
  const isMobile = variant === 'mobile';

  const handleToggle = () => {
    if (!hasChildren) return;
    const next = !isExpanded;
    if (controlledExpanded === undefined) setUncontrolledExpanded(next);
    onToggle?.(next);
  };

  const chevron = (
    <ChevronRight
      aria-hidden="true"
      {...stylex.props(styles.chevron, isExpanded && styles.chevronOpen)}
    />
  );
  const title = <span {...stylex.props(styles.disclosureLabel)}>{label}</span>;

  return (
    <div className={className}>
      <button
        type="button"
        aria-expanded={isExpanded}
        onClick={handleToggle}
        {...stylex.props(
          styles.disclosureBtn,
          isMobile ? styles.disclosureMobile : styles.disclosureDesktop
        )}
      >
        {isMobile ? chevron : title}
        {isMobile ? title : chevron}
      </button>
      {hasChildren && isExpanded ? (
        <div {...stylex.props(styles.expandedGroup)}>{children}</div>
      ) : null}
    </div>
  );
}

export interface ToolCallCardProps {
  tool: ConversationToolCallItem;
  defaultExpanded?: boolean;
  className?: string;
}

export function ToolCallCard({ tool, defaultExpanded = false, className }: ToolCallCardProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const hasDetails = Boolean(tool.command || tool.output);
  const preview = tool.output ? prepareTerminalPreview(tool.output) : null;

  return (
    <div {...withClassName(stylex.props(styles.toolRow), className)} data-tool-id={tool.id}>
      <button
        type="button"
        aria-expanded={hasDetails ? expanded : undefined}
        onClick={hasDetails ? () => setExpanded((prev) => !prev) : undefined}
        {...stylex.props(styles.toolHeader, hasDetails && styles.toolHeaderClickable)}
      >
        <span
          aria-hidden="true"
          {...stylex.props(
            styles.statusDot,
            tool.status === 'failed'
              ? styles.dotFailed
              : tool.status === 'in_progress'
                ? styles.dotRunning
                : styles.dotCompleted
          )}
        />
        <span {...stylex.props(styles.toolTitle)}>{tool.title}</span>
        {hasDetails ? (
          <ChevronRight
            aria-hidden="true"
            {...stylex.props(styles.chevron, expanded && styles.chevronOpen)}
          />
        ) : null}
      </button>

      {hasDetails && expanded ? (
        <div data-tool-detail-sheet="" {...stylex.props(styles.sheet)}>
          {tool.command ? (
            <div {...stylex.props(styles.sheetSection)}>
              <div {...stylex.props(styles.commandLine)}>
                <span aria-hidden="true" {...stylex.props(styles.prompt)}>
                  $
                </span>
                <pre {...stylex.props(styles.monoCode)}>{tool.command}</pre>
              </div>
            </div>
          ) : null}
          {preview?.text ? (
            <div {...stylex.props(styles.sheetSection)}>
              <pre {...stylex.props(styles.monoOutput)}>{preview.text}</pre>
              {tool.exitCode !== undefined && tool.exitCode !== 0 ? (
                <span {...stylex.props(styles.exitError)}>
                  {t('sessions.toolCall.exitCode', 'Exit {{code}}', { code: tool.exitCode })}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export interface ThinkingBlockViewProps {
  text: string;
  streaming?: boolean;
  defaultExpanded?: boolean;
  variant?: ConversationLayoutVariant;
  className?: string;
}

export function ThinkingBlockView({
  text: thoughtText,
  streaming = false,
  defaultExpanded = false,
  variant = 'desktop',
  className,
}: ThinkingBlockViewProps) {
  const { t } = useTranslation();
  const label = streaming
    ? t('sessions.toolActivity.thinking', 'Thinking…')
    : t('sessions.toolActivity.thought', 'Thought');

  return (
    <ProcessDisclosureRow
      label={label}
      variant={variant}
      defaultExpanded={defaultExpanded || streaming}
      className={className}
    >
      <div {...stylex.props(styles.thinkingBody)}>
        <MarkdownView text={thoughtText} size="sm" />
      </div>
    </ProcessDisclosureRow>
  );
}

export interface TerminalOutputCardProps {
  command?: string;
  output: string;
  exitCode?: number;
  title?: string;
  className?: string;
}

export function TerminalOutputCard({
  command,
  output,
  exitCode,
  title,
  className,
}: TerminalOutputCardProps) {
  const { t } = useTranslation();
  const preview = prepareTerminalPreview(output);
  return (
    <div {...withClassName(stylex.props(styles.sheet), className)}>
      {title ? (
        <div {...stylex.props(styles.sheetHeader)}>
          <Terminal aria-hidden="true" {...stylex.props(styles.icon14)} />
          <span>{title}</span>
        </div>
      ) : null}
      {command ? (
        <div {...stylex.props(styles.sheetSection)}>
          <div {...stylex.props(styles.commandLine)}>
            <span aria-hidden="true" {...stylex.props(styles.prompt)}>
              $
            </span>
            <pre {...stylex.props(styles.monoCode)}>{command}</pre>
          </div>
        </div>
      ) : null}
      <div {...stylex.props(styles.sheetSection)}>
        <pre {...stylex.props(styles.monoOutput)}>{preview.text}</pre>
        {exitCode !== undefined && exitCode !== 0 ? (
          <span {...stylex.props(styles.exitError)}>
            {t('sessions.toolCall.exitCode', 'Exit {{code}}', { code: exitCode })}
          </span>
        ) : null}
      </div>
    </div>
  );
}

export interface UserMessageBubbleProps {
  message: ConversationUserMessage;
  user?: ConversationChatUser;
  variant?: ConversationLayoutVariant;
  onCopy?: (text: string) => void;
  onAnnotationClick?: () => void;
  onCommentReferenceClick?: () => void;
  className?: string;
}

export function UserMessageBubble({
  message,
  user,
  variant = 'desktop',
  onCopy,
  onAnnotationClick,
  onCommentReferenceClick,
  className,
}: UserMessageBubbleProps) {
  const { t } = useTranslation();
  const isMobile = variant === 'mobile';
  const hasText = Boolean(message.text?.trim());

  return (
    <div
      {...withClassName(stylex.props(styles.rowRelative), className)}
      data-message-role="user"
      data-message-id={message.id}
    >
      <ConversationColumnView xstyle={conversationSurface.message}>
        <div
          {...stylex.props(
            conversationSurface.userRow,
            isMobile && conversationSurface.mobileUserRow
          )}
        >
          {user ? (
            <div {...stylex.props(conversationSurface.author)}>
              <span
                data-slot="avatar"
                {...stylex.props(styles.avatar, isMobile && styles.avatarMobile)}
              >
                {user.avatarUrl ? (
                  <img
                    data-slot="avatar-image"
                    src={user.avatarUrl}
                    alt={user.name || t('sessions.userFallbackName', 'User')}
                    {...stylex.props(styles.avatarImg)}
                  />
                ) : (
                  <UserIcon aria-hidden="true" {...stylex.props(styles.icon14)} />
                )}
              </span>
            </div>
          ) : null}

          <div
            {...stylex.props(
              conversationSurface.userStack,
              isMobile && conversationSurface.mobileUserStack
            )}
          >
            {message.timestampLabel || message.delivered !== false ? (
              <div
                {...stylex.props(conversationSurface.metadata)}
                data-testid="user-message-metadata"
              >
                {message.timestampLabel ? (
                  <span {...stylex.props(conversationSurface.metadataTimestamp)}>
                    {message.timestampLabel}
                  </span>
                ) : null}
                {message.delivered !== false ? (
                  <CheckCircle2
                    aria-hidden="true"
                    {...stylex.props(styles.checkIcon)}
                    strokeWidth={2}
                  />
                ) : null}
              </div>
            ) : null}

            <div {...stylex.props(conversationSurface.userBubbleSlot)}>
              <div {...stylex.props(conversationSurface.userBubbleFrame)}>
                <div {...stylex.props(conversationSurface.attachments)}>
                  {message.annotation ? (
                    <VisualAnnotationReferenceCard
                      reference={message.annotation}
                      onClick={onAnnotationClick}
                    />
                  ) : null}
                  {message.commentReference ? (
                    <CommentReferenceCard
                      reference={message.commentReference}
                      onClick={onCommentReferenceClick}
                    />
                  ) : null}
                  {message.images?.map((img) => (
                    <div key={img.src} {...stylex.props(styles.imageFrame)}>
                      <img
                        src={img.src}
                        alt={img.fileName}
                        width={Math.round(
                          (Math.min(168, img.height) * img.width) / Math.max(1, img.height)
                        )}
                        height={Math.min(168, img.height)}
                        {...stylex.props(styles.imageEl)}
                      />
                    </div>
                  ))}
                  {hasText ? (
                    <div {...stylex.props(conversationSurface.bubbleRow)}>
                      <div {...stylex.props(conversationSurface.bubble)}>
                        <div {...stylex.props(conversationSurface.userText)}>{message.text}</div>
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>
            </div>

            {hasText && onCopy ? (
              <div {...stylex.props(styles.userCopyRow)}>
                <Button
                  variant="ghost"
                  size="mini"
                  icon
                  aria-label={t('common.copy', 'Copy')}
                  onClick={() => onCopy(message.text ?? '')}
                >
                  <Copy {...stylex.props(styles.icon14)} />
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      </ConversationColumnView>
    </div>
  );
}

type TurnBlock =
  | {
      kind: 'content';
      key: string;
      itemIndex: number;
      item: Exclude<ConversationAssistantItem, ConversationToolCallItem>;
    }
  | { kind: 'activity'; key: string; tools: ConversationToolCallItem[] };

function buildBlocks(items: readonly ConversationAssistantItem[]): TurnBlock[] {
  const blocks: TurnBlock[] = [];
  let activity: Extract<TurnBlock, { kind: 'activity' }> | null = null;
  items.forEach((item, itemIndex) => {
    if (item.type === 'tool_call') {
      if (!activity) {
        activity = { kind: 'activity', key: `activity:${itemIndex}`, tools: [] };
        blocks.push(activity);
      }
      activity.tools.push(item);
      return;
    }
    activity = null;
    blocks.push({ kind: 'content', key: `content:${itemIndex}:${item.type}`, itemIndex, item });
  });
  return blocks;
}

function collapsibleItemIndexes(
  items: readonly ConversationAssistantItem[],
  finished: boolean
): Set<number> {
  const collapsible = new Set<number>();
  if (!finished || items.length < 2) return collapsible;
  let runStart = items.length - 1;
  while (
    runStart >= 0 &&
    (items[runStart]?.type === 'image' || items[runStart]?.type === 'edited_files')
  ) {
    runStart -= 1;
  }
  if (items[runStart]?.type !== 'text') {
    runStart = items.length;
  } else {
    while (runStart > 0 && items[runStart - 1]?.type === 'text') runStart -= 1;
  }
  items.forEach((item, index) => {
    if (index === items.length - 1 || item.type === 'image' || item.type === 'edited_files') {
      return;
    }
    if (item.type === 'text' && index >= runStart) return;
    collapsible.add(index);
  });
  return collapsible;
}

export interface AssistantTurnViewProps {
  message: ConversationAssistantMessage;
  variant?: ConversationLayoutVariant;
  onCopyResponse?: (text: string) => void;
  onFileClick?: (filePath: string) => void;
  onTurnConfigClick?: () => void;
  className?: string;
}

export function AssistantTurnView({
  message,
  variant = 'desktop',
  onCopyResponse,
  onFileClick,
  onTurnConfigClick,
  className,
}: AssistantTurnViewProps) {
  const { t } = useTranslation();
  if (message.items.length === 0) return null;

  const formatActivityLabel = (tools: readonly ConversationToolCallItem[]) => {
    const count = (kind: ConversationToolKind) => tools.filter((tool) => tool.kind === kind).length;
    const parts: string[] = [];
    const commands = count('execute');
    const reads = count('read');
    const edits = count('edit');
    const searches = count('search');
    const other = count('other');
    if (commands > 0) {
      parts.push(
        t('sessions.toolActivity.commands', {
          count: commands,
          defaultValue: commands === 1 ? 'Ran 1 command' : 'Ran {{count}} commands',
        })
      );
    }
    if (reads > 0) {
      parts.push(
        t('sessions.toolActivity.readFiles', {
          count: reads,
          defaultValue: reads === 1 ? 'Read 1 file' : 'Read {{count}} files',
        })
      );
    }
    if (edits > 0) {
      parts.push(
        t('sessions.toolActivity.editedFiles', {
          count: edits,
          defaultValue: edits === 1 ? 'Edited 1 file' : 'Edited {{count}} files',
        })
      );
    }
    if (searches > 0) {
      parts.push(
        t('sessions.toolActivity.searches', {
          count: searches,
          defaultValue: searches === 1 ? 'Ran 1 search' : 'Ran {{count}} searches',
        })
      );
    }
    if (other > 0) {
      parts.push(
        t('sessions.toolActivity.tools', {
          count: other,
          defaultValue: other === 1 ? 'Called 1 tool' : 'Called {{count}} tools',
        })
      );
    }
    return parts.join(' · ');
  };

  const blocks = buildBlocks(message.items);
  const collapsible = collapsibleItemIndexes(message.items, message.finished);
  const isWork = (block: TurnBlock) =>
    block.kind === 'activity' || collapsible.has(block.itemIndex);
  const workBlocks = blocks.filter(isWork);
  const useWorkedGroup =
    message.finished && workBlocks.length > 0 && workBlocks.length < blocks.length;

  const renderContentItem = (
    item: Exclude<ConversationAssistantItem, ConversationToolCallItem>
  ): ReactNode => {
    switch (item.type) {
      case 'text':
        return <MarkdownView text={item.text} />;
      case 'thinking':
        return <ThinkingBlockView text={item.text} streaming={item.streaming} variant={variant} />;
      case 'terminal':
        return (
          <TerminalOutputCard
            command={item.command}
            output={item.output}
            exitCode={item.exitCode}
            title={item.title}
          />
        );
      case 'edited_files':
        return <AssistantEditedFiles files={item.files} onFileClick={onFileClick} />;
      case 'image': {
        const height = Math.min(168, item.image.height);
        const width = Math.round((height * item.image.width) / Math.max(1, item.image.height));
        return (
          <div {...stylex.props(styles.imageRow)}>
            <div {...stylex.props(styles.imageFrame)}>
              <img
                src={item.image.src}
                alt={item.image.fileName}
                width={width}
                height={height}
                {...stylex.props(styles.imageEl)}
              />
            </div>
          </div>
        );
      }
    }
  };

  const rows: Array<{
    key: string;
    rowStyle: stylex.StyleXStyles;
    muted?: boolean;
    body: ReactNode;
  }> = [];

  let insertedWorked = false;
  for (const block of blocks) {
    if (useWorkedGroup && isWork(block)) {
      if (!insertedWorked) {
        insertedWorked = true;
        rows.push({
          key: 'worked',
          rowStyle: conversationSurface.processRow,
          muted: true,
          body: (
            <ProcessDisclosureRow
              label={t('sessions.finishedWorking', 'Finished working')}
              variant={variant}
            >
              {workBlocks.map((workBlock) =>
                workBlock.kind === 'activity' ? (
                  <div key={workBlock.key}>
                    {workBlock.tools.map((tool) => (
                      <ToolCallCard key={tool.id} tool={tool} />
                    ))}
                  </div>
                ) : (
                  <div key={workBlock.key}>{renderContentItem(workBlock.item)}</div>
                )
              )}
            </ProcessDisclosureRow>
          ),
        });
      }
      continue;
    }

    if (block.kind === 'activity') {
      const label = formatActivityLabel(block.tools);
      if (label) {
        rows.push({
          key: block.key,
          rowStyle: conversationSurface.processRow,
          muted: true,
          body: (
            <ProcessDisclosureRow label={label} variant={variant}>
              {block.tools.map((tool) => (
                <ToolCallCard key={tool.id} tool={tool} />
              ))}
            </ProcessDisclosureRow>
          ),
        });
      }
    } else {
      const isCard =
        block.item.type === 'image' ||
        block.item.type === 'edited_files' ||
        block.item.type === 'terminal';
      rows.push({
        key: block.key,
        rowStyle: isCard ? conversationSurface.surfaceRow : conversationSurface.proseRow,
        body: renderContentItem(block.item),
      });
    }
  }

  const copyableText = message.items
    .filter((item, index): item is { type: 'text'; text: string } => {
      return item.type === 'text' && !collapsible.has(index) && Boolean(item.text.trim());
    })
    .map((item) => item.text.trim())
    .join('\n\n');

  if (message.modelLabel || copyableText || message.durationLabel) {
    rows.push({
      key: 'footer',
      rowStyle: conversationSurface.footerRow,
      muted: true,
      body: (
        <div {...stylex.props(styles.footerRow)} data-assistant-turn-actions="">
          {message.durationLabel ? <span>{message.durationLabel}</span> : null}
          {message.modelLabel ? <span>{message.modelLabel}</span> : null}
          <div {...stylex.props(styles.footerActions)}>
            {copyableText ? (
              <Button
                variant="ghost"
                size="mini"
                icon
                aria-label={t('sessions.copyResponse', 'Copy response')}
                onClick={onCopyResponse ? () => onCopyResponse(copyableText) : undefined}
              >
                <Copy {...stylex.props(styles.icon14)} />
              </Button>
            ) : null}
            {message.modelLabel ? (
              <Button
                variant="ghost"
                size="mini"
                icon
                aria-label={t('sessions.turnConfig.title', 'Turn configuration')}
                onClick={onTurnConfigClick}
              >
                <Info {...stylex.props(styles.icon14)} />
              </Button>
            ) : null}
          </div>
        </div>
      ),
    });
  }

  return (
    <div className={className} data-message-role="assistant" data-message-id={message.id}>
      {message.leadingBadge || message.timestampLabel ? (
        <ConversationColumnView xstyle={conversationSurface.proseRow}>
          <div {...stylex.props(styles.leadingHeader)}>
            {message.leadingBadge}
            {message.timestampLabel ? <span>{message.timestampLabel}</span> : null}
          </div>
        </ConversationColumnView>
      ) : null}
      {rows.map((row, index) => {
        const isLast = index === rows.length - 1;
        return (
          <div key={row.key} {...stylex.props(styles.rowRelative)}>
            <ConversationColumnView
              xstyle={[row.rowStyle, isLast && conversationSurface.lastRow]}
              data-assistant-turn-id={message.id}
            >
              <div
                {...stylex.props(
                  styles.assistantInner,
                  row.muted ? styles.toneMuted : styles.tonePrimary
                )}
              >
                {row.body}
              </div>
            </ConversationColumnView>
          </div>
        );
      })}
    </div>
  );
}

export interface ConversationStreamViewProps {
  messages: readonly ConversationMessage[];
  user?: ConversationChatUser;
  variant?: ConversationLayoutVariant;
  pinToBottom?: boolean;
  onCopyText?: (text: string) => void;
  onFileClick?: (filePath: string) => void;
  className?: string;
}

export function ConversationStreamView({
  messages,
  user,
  variant = 'desktop',
  pinToBottom = false,
  onCopyText,
  onFileClick,
  className,
}: ConversationStreamViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [scrolledFromTop, setScrolledFromTop] = useState(false);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    setScrolledFromTop(el.scrollTop > 0);
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (!pinToBottom) return;
    scrollToBottom();
  }, [messages, variant, pinToBottom, scrollToBottom]);

  useEffect(() => {
    if (!pinToBottom) return undefined;
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!scroller || !content || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(scrollToBottom);
    observer.observe(scroller);
    observer.observe(content);
    return () => observer.disconnect();
  }, [pinToBottom, scrollToBottom]);

  return (
    <div {...withClassName(stylex.props(styles.streamShell), className)}>
      <div
        ref={scrollRef}
        data-slot="scroll-area"
        className={cn('chat-scrollbar', stylex.props(styles.scroller).className)}
        onScroll={(e) => setScrolledFromTop(e.currentTarget.scrollTop > 0)}
      >
        <div ref={contentRef}>
          {messages.map((message) =>
            message.role === 'user' ? (
              <UserMessageBubble
                key={message.id}
                message={message}
                user={user}
                variant={variant}
                onCopy={onCopyText}
              />
            ) : (
              <AssistantTurnView
                key={message.id}
                message={message}
                variant={variant}
                onCopyResponse={onCopyText}
                onFileClick={onFileClick}
              />
            )
          )}
        </div>
      </div>
      {variant === 'desktop' && scrolledFromTop ? <div {...stylex.props(styles.topFade)} /> : null}
    </div>
  );
}
