import { AnimatePresence, motion } from 'framer-motion';
import { useWorkspaceFeature } from '@/hooks/use-workspace-feature';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useCallback,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
import {
  ClipboardPaste,
  Image as ImageIcon,
  Quote,
  RefreshCw,
  X,
  Pencil,
  TriangleAlert,
  CircleAlert,
  Info,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai';
import { currentWorkspaceIdAtom } from '@/atoms';
import { conversationFontSizeAtom } from '@/atoms/settings';
import { useComposerInlineAttachmentsPolicy } from '../../plugins/composer-contributions';
import {
  buildAttachmentMentionChip,
  buildComposerAttachmentMentionItems,
  hasComposerAttachmentDragData,
  readComposerAttachmentDragData,
  writeComposerAttachmentDragData,
  type ComposerAttachmentAddSource,
  type ComposerAttachmentMentionItem,
} from '@/components/mentions/mention-attachment-source';

import type { AcpCommandSummary } from '@lody/shared';
import { AttachmentAddMenu, type AttachmentAddMenuMcp } from './attachment-add-menu';
import { ComposerImagePeek } from './composer-image-peek';
import { measureComposerContentHeight } from './textarea-measurement';
import { CommentReferenceChip, type CommentReferenceChipItem } from './comment-reference-chip';
import {
  VisualAnnotationReferenceChip,
  type VisualAnnotationReferenceChipItem,
} from './visual-annotation-reference-chip';
import { composerSurfaceStyles } from './composer-surface';
import {
  CombinedMentionTextarea,
  type CombinedMentionTextareaHandle,
} from '@/components/mentions/combined-mention-textarea';
import type { SlashHubController } from '@/components/mentions/slash-hub-types';
import {
  getComposerMentionChip,
  wrapPastedTextChipLabel,
} from '@/components/mentions/mention-chips';
import type { MentionProjectSource } from '@/components/mentions/mention-project-file-source';
import type { SkillMentionAgent } from '@/components/mentions/mention-skill-source';
import {
  arePastedTextDraftsEqual,
  getPastedTextCharacterCount,
  getPastedTextLineCount,
  normalizePastedTextDraft,
  readPastedTextMentionMeta,
  toPastedTextMentionMeta,
  updatePastedTextDraftContent,
  removePastedTextDraft,
  type PastedTextDraft,
} from '@/lib/pasted-text-draft';
import { getExpandedClipboardTextForSelection } from '@/lib/composer-clipboard';
import { useMentionPromptExpansion } from '@/components/mentions/mention-expansion';
import type { Mention as MentionRange } from '@/ui/mention/index';
import type { PersistedMentionRange } from '@/components/mentions/mention-persistence';
import { toIntlLocale } from '@/lib/intl-locale';
import { useIsMobile } from '@/hooks/use-mobile';
import { Button, type ButtonProps } from '@lody/ui/button';
import { Dialog } from '@/ui/dialog';
import { dialog as dialogTokens } from '@lody/ui/dialog/dialog.tokens.stylex';
import { Drawer } from '@lody/ui/drawer';
import { Textarea, type TextareaProps } from '@lody/ui/textarea';
import { hasFileTransfer, readDroppedTransfer } from '@/lib/file-drop';
import {
  COMPOSER_COMPACT_PLACEHOLDER_MAX_PX,
  getChatComposerCompactPlaceholder,
  getChatComposerPromptPlaceholderKey,
  getChatComposerMobilePromptPlaceholderKey,
} from '@/lib/chat-composer-placeholder';
import { Kbd } from '@/components/commands/kbd';
import { Kbd as KbdPrimitive } from '@lody/ui/kbd';
import { commands, formatKeyBinding } from '@/lib/commands';
import {
  clearImeCompositionEnd,
  isImeComposingKeyboardEvent,
  recordImeCompositionEnd,
} from '@/lib/ime';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import * as stylex from '@stylexjs/stylex';
import {
  text as textScale,
  space,
  control,
  corner,
  duration,
  ease,
  radius,
} from '@lody/ui/tokens/scales.stylex';
import { colors, shadow, media } from '@lody/ui/tokens/colors.stylex';
import { card } from '@lody/ui/card/card.tokens.stylex';
import { field } from '@lody/ui/field/field.tokens.stylex';
import {
  useQuoteNavigation,
  type QuoteSourceNavigator,
} from '@/components/ai-gui/quote-source-context';
import { FileSheet } from '@/components/ai-gui/session-file-sheet';
import type { ChatLandingFileDraftItem } from '@/hooks/use-chat-landing-file-draft';
import { ForkedConversationCard } from './forked-conversation-card';
import { getSessionFileKind } from '@/lib/session-file-presentation';
import { themeFontWeight, themeRadius, themeSpace } from '../../style/theme-scale.stylex';
import {
  type ComposerInputElement,
  getComposerCaretRect,
  getComposerOffsetFromPoint,
  getComposerSelection,
  getComposerText,
  setComposerSelection,
} from '@/ui/mention/composer-input';

const typography = stylex.create({
  imageMarkup: { position: 'absolute', insetInlineStart: space[1], top: space[1] },
  prompt: { fontSize: textScale.bodySize, lineHeight: textScale.bodyLeading },
  sheetPrompt: { fontSize: textScale.headlineSize },
  helper: { fontSize: textScale.footnoteSize, lineHeight: textScale.footnoteLeading },
  code: { fontSize: textScale.subheadlineSize, lineHeight: textScale.subheadlineLeading },
  caption: { fontSize: textScale.captionSize, lineHeight: textScale.captionLeading },
});

const styles = stylex.create({
  attachmentPreviewBody: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[3],
    padding: space[4],
  },
  attachmentPreviewImage: {
    display: 'block',
    maxWidth: '100%',
    maxHeight: '60vh',
    borderRadius: radius.medium,
    objectFit: 'contain',
  },
  attachmentPreviewFileRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    width: '100%',
  },
  draggableAttachment: {
    cursor: 'grab',
  },
  rootSheet: { minHeight: 0, flex: '1 1 0%', gap: 0 },
  columnSheet: { height: '100%', minHeight: 0, gap: 0 },
  boxSheet: { display: 'flex', height: '100%', minHeight: 0, flexDirection: 'column', padding: 0 },
  textareaSheet: {
    minHeight: 0,
    flex: '1 1 0%',
    paddingInline: themeSpace[5],
    paddingBlock: space[4],
    lineHeight: '1.75rem',
  },
  preservedDisabled: { opacity: control.disabledOpacity },
  sheetMentionSurface: {
    '--mention-chip-surface': colors.background,
    '--mention-chip-overlay': 'none',
  },
  sheetStripInset: { paddingInline: themeSpace[5], paddingTop: space[3] },
  footerSheet: {
    flexShrink: 0,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    paddingInline: space[3],
    paddingTop: space[2],
    paddingBottom:
      'calc(8px + max(0px, var(--safe-area-bottom, 0px) - var(--native-keyboard-height, 0px)))',
  },
  statusSheet: { paddingInline: themeSpace[5] },
  textarea: {
    color: { default: colors.label, '::placeholder': field.placeholder },
    fontWeight: 400,
    letterSpacing: 'normal',
  },
  textareaLanding: {
    minHeight: { default: '120px', '@media (min-width: 640px)': '140px' },
    paddingInline: 'calc(var(--spacing) * 0)',
    paddingBlock: 'calc(var(--spacing) * 0)',
  },
  textareaSession: {
    paddingInline: 'calc(var(--spacing) * 1)',
    paddingBlock: 'calc(var(--spacing) * 0)',
  },
  textareaMobile: { minHeight: '24px' },
  textareaDesktop: { minHeight: '48px' },
  textareaDialog: {
    width: '100%',
    minHeight: '120px',
    borderRadius: 'var(--radius-2xl)',
    paddingInline: 'calc(var(--spacing) * 4)',
    paddingBlock: 'calc(var(--spacing) * 3)',
  },
  textareaModal: {
    minHeight: '132px',
    borderWidth: 0,
    paddingInline: 0,
    paddingBlock: 0,
    resize: 'none',
  },
  textareaHint: { paddingRight: 'calc(var(--spacing) * 16)' },
  secondaryAction: { width: 'auto', userSelect: 'none', flexShrink: 0 },
  /* The composer's own frame. */
  root: { display: 'flex', width: '100%', flexDirection: 'column' },
  rootDialog: { gap: themeSpace[3] },
  rootLanding: { gap: themeSpace[12] },
  rootSession: { gap: themeSpace[2] },
  title: { textAlign: 'center' },
  titleText: {
    userSelect: 'none',
    fontSize: textScale.titleSize,
    lineHeight: textScale.titleLeading,
    fontWeight: 600,
    textWrap: 'balance',
  },
  column: { display: 'flex', flexDirection: 'column' },
  columnLanding: { gap: themeSpace[2] },
  columnSession: { gap: themeSpace[1] },
  topSelector: {
    display: 'flex',
    width: '100%',
    minWidth: 0,
    userSelect: 'none',
    alignItems: 'center',
    gap: themeSpace[1],
  },

  /* The landing composer box. */
  landingBox: {
    containerType: 'inline-size',
    containerName: 'composer-box',
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[4],
    paddingInline: themeSpace[4],
    paddingTop: themeSpace[4],
    paddingBottom: themeSpace[3],
    position: 'relative',
  },
  /* The dialog composer box, which has no container of its own. */
  dialogBox: { display: 'flex', width: '100%', flexDirection: 'column' },
  mentionSurface: { '--mention-chip-surface': card.background, '--mention-chip-overlay': 'none' },
  /* DevinBot `Rv` top-only eyebrow band: tucks behind the composer's rounded top corners (no outer wrap around left/right/bottom). */
  eyebrowStack: {
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    position: 'relative',
  },
  eyebrowBand: {
    position: 'relative',
    overflow: 'hidden',
    marginBottom: -20,
    paddingTop: 8,
    paddingInline: 12,
    paddingBottom: 26,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: 1,
    borderBottomWidth: 0,
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.separator} 60%, transparent)`,
    backgroundColor: colors.wellBackground,
  },
  eyebrowComposerLayer: {
    position: 'relative',
    zIndex: 1,
  },
  boxDropping: { boxShadow: `0 0 0 2px ${colors.accent}, ${card.shadow}` },
  /* The attachment strips. */
  referenceStrip: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: themeSpace[2],
    paddingBottom: themeSpace[1],
  },
  attachmentStrip: {
    display: 'flex',
    alignItems: 'flex-end',
    gap: themeSpace[2],
    overflowX: 'auto',
    paddingBottom: themeSpace[1],
  },
  imageCard: {
    position: 'relative',
    flexShrink: 0,
    overflow: 'hidden',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: colors.wellBackground,
    boxShadow: shadow.inset,
  },
  imageCardMobile: { width: '104px', height: '104px' },
  imageCardDesktop: { width: themeSpace[20], height: themeSpace[20] },
  imageCardFailed: { boxShadow: `inset 0 0 0 1.5px ${colors.destructive}, ${shadow.inset}` },
  imageButton: { width: '100%', height: '100%' },
  imagePreview: { width: '100%', height: '100%', objectFit: 'cover' },
  imageProgress: {
    position: 'absolute',
    inset: 0,
    backgroundColor: media.scrim,
    transitionProperty: 'clip-path',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  imageScrim: { position: 'absolute', inset: 0, backgroundColor: media.scrim },
  imageCorner: { position: 'absolute', top: themeSpace[1], right: themeSpace[1] },
  imageProgressBar: {
    position: 'absolute',
    insetInline: 0,
    bottom: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    pointerEvents: 'none',
    backgroundColor: media.scrim,
    paddingInline: themeSpace[1],
    paddingBlock: themeSpace[0.5],
    textAlign: 'center',
    fontVariantNumeric: 'tabular-nums',
    color: media.label,
  },
  imageFailure: {
    position: 'absolute',
    insetInline: 0,
    bottom: 0,
    width: '100%',
    borderRadius: 0,
  },
  fileCard: {
    position: 'relative',
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    columnGap: '10px',
    overflow: 'hidden',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: colors.wellBackground,
    boxShadow: shadow.inset,
    paddingBlock: space[2],
    paddingInlineStart: space[2],
    paddingInlineEnd: space[1.5],
  },
  fileCardMobile: { minWidth: '184px', maxWidth: '248px' },
  fileCardDesktop: { minWidth: '176px', maxWidth: '240px' },
  fileCardFailed: {
    backgroundColor: `color-mix(in srgb, ${colors.wellBackground}, ${colors.destructive} 8%)`,
    boxShadow: `inset 0 0 0 1.5px ${colors.destructive}, ${shadow.inset}`,
  },
  fileBody: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minWidth: 0,
    gap: '2px',
  },
  fileName: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    textAlign: 'start',
    fontWeight: themeFontWeight.medium,
    color: colors.label,
  },
  fileRetry: { width: 'fit-content', maxWidth: '100%' },
  fileStatus: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  fileRemove: {
    flexShrink: 0,
    alignSelf: 'center',
  },
  fileProgressTrack: {
    position: 'absolute',
    insetInline: 0,
    bottom: 0,
    height: themeSpace[1],
    backgroundColor: colors.gray4,
  },
  fileProgressFill: {
    height: '100%',
    backgroundColor: colors.accent,
    transitionProperty: 'width',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },

  /* The footers. */
  footer: {
    display: 'flex',
    userSelect: 'none',
    alignItems: 'center',
    columnGap: themeSpace[1.5],
  },
  footerLanding: { paddingTop: themeSpace[2] },
  footerSession: { paddingTop: themeSpace[0.5] },
  footerFace: {
    containerType: 'inline-size',
    containerName: 'composer-face',
    display: 'flex',
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    flexWrap: 'nowrap',
    alignItems: 'center',
    columnGap: themeSpace[1.5],
    overflow: 'hidden',
  },
  footerActions: {
    marginLeft: 'auto',
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: themeSpace[2],
  },
  bottomBar: { userSelect: 'none', paddingInline: themeSpace[4], paddingTop: themeSpace[1] },

  /* Anchor the shortcut to the prompt so it never covers a header action. */
  focusHint: {
    pointerEvents: 'none',
    position: 'absolute',
    top: themeSpace[1],
    insetInlineEnd: themeSpace[0.5],
    zIndex: 10,
    display: 'flex',
    alignItems: 'center',
    color: colors.tertiaryLabel,
    opacity: { default: 1, ':where(.group:focus-within *)': 0 },
    transitionProperty: 'opacity',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },

  // The landing prompt has a larger inset than the session prompt.
  focusHintLanding: {
    top: `calc(-1 * ${themeSpace[1]})`,
    insetInlineEnd: `calc(-1 * ${themeSpace[1]})`,
  },

  /* The composer's status line. */
  status: { display: 'flex', alignItems: 'start', gap: space[1.5], paddingInline: themeSpace[1] },
  statusMark: { width: space[4], height: space[4], flexShrink: 0 },
  statusWarning: { color: colors.warning },
  statusError: { color: colors.destructive },
  statusMuted: { color: colors.secondaryLabel },

  /* The dialog composer's own rows. */
  dialogRow: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[3],
    '@media (min-width: 640px)': {
      flexDirection: 'row',
      alignItems: 'flex-end',
      justifyContent: 'space-between',
    },
  },
  dialogSelectors: {
    display: 'flex',
    width: '100%',
    flexWrap: 'wrap',
    userSelect: 'none',
    alignItems: 'flex-end',
    gap: themeSpace[2],
  },
  dialogActions: {
    display: 'flex',
    width: '100%',
    flexDirection: 'column',
    userSelect: 'none',
    gap: themeSpace[2],
    '@media (min-width: 640px)': {
      marginLeft: 'auto',
      width: 'auto',
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-end',
    },
  },

  /* The pasted-text editor and its frame. */
  pastedEditor: {
    display: 'block',
    minHeight: 0,
    width: '100%',
    flex: '1 1 0%',
    resize: 'none',
    overflow: 'auto',
  },
  pastedEditorMobile: { paddingInline: themeSpace[4], paddingBlock: themeSpace[3] },
  pastedEditorDesktop: { height: '100%' },
  pastedDrawer: {
    display: 'flex',
    height: '85dvh',
    minHeight: 0,
    flexDirection: 'column',
  },
  pastedDrawerGrabber: {
    display: 'flex',
    flexShrink: 0,
    justifyContent: 'center',
    paddingTop: themeSpace[2],
    paddingBottom: themeSpace[1],
  },
  pastedDrawerHandle: {
    height: themeSpace[1],
    width: themeSpace[9],
    borderRadius: themeRadius.full,
    backgroundColor: colors.gray2,
  },
  pastedDrawerHeader: {
    display: 'flex',
    flexShrink: 0,
    flexDirection: 'column',
    paddingTop: themeSpace[2],
    paddingBottom: themeSpace[2],
    paddingRight: themeSpace[2],
    paddingLeft: themeSpace[4],
  },
  pastedDrawerTitleRow: { display: 'flex', alignItems: 'center', gap: themeSpace[3] },
  pastedTitle: { display: 'flex', alignItems: 'center', gap: themeSpace[2] },
  pastedDrawerTitle: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
  },
  pastedSummary: {
    fontVariantNumeric: 'tabular-nums',
  },
  pastedDrawerSummary: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    paddingRight: themeSpace[2],
  },
  pastedDrawerContent: {
    paddingTop: 0,
    paddingBottom: 0,
    paddingLeft: 0,
    paddingRight: 0,
    paddingBlockStart: 0,
    paddingBlockEnd: 0,
    paddingInlineStart: 0,
    paddingInlineEnd: 0,
    [dialogTokens.gap]: 'calc(var(--spacing) * 0)',
  },
  pastedDialogContent: {
    maxHeight: '85vh',
    display: 'flex',
    height: '85vh',
    flexDirection: 'column',
    overflow: 'hidden',
  },
  pastedDialogHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: themeSpace[3],
    paddingInline: themeSpace[5],
    paddingBlock: themeSpace[3],
  },
  pastedDialogTitleRow: { display: 'flex', alignItems: 'center', gap: themeSpace[3] },
  pastedDialogBody: {
    display: 'flex',
    minHeight: 0,
    flexGrow: 1,
    paddingInline: themeSpace[5],
    paddingBlock: themeSpace[4],
  },
  glyph14: { width: themeSpace[3.5], height: themeSpace[3.5], flexShrink: 0 },
  glyph16: { width: themeSpace[4], height: themeSpace[4] },
  glyph12: { width: themeSpace[3], height: themeSpace[3] },
  truncate: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  glyphMuted: { color: colors.secondaryLabel },
});

/* The `modal` variant: the composer as the body of a create dialog (Today's
   "Convert to task"). The prompt is the page, with no box of its own; the
   selectors sit under it as one wrapping row of pills, and a footer ruled off
   across the panel holds the "+" entry and the dialog's own actions. */
const modalStyles = stylex.create({
  box: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  textarea: {
    minHeight: '132px',
    borderWidth: 0,
    paddingInline: 0,
    paddingBlock: 0,
    resize: 'none',
  },
  // Truncate the project first, then scroll the single row; block padding contains focus rings.
  pills: {
    display: 'flex',
    flexWrap: 'nowrap',
    alignItems: 'center',
    columnGap: space[1.5],
    minWidth: 0,
    userSelect: 'none',
    overflowX: 'auto',
    overflowY: 'hidden',
    scrollbarWidth: 'none',
    '::-webkit-scrollbar': { display: 'none' },
    paddingBlock: '3px',
    marginBlock: '-3px',
    paddingInline: '3px',
    marginInline: '-3px',
  },
  // This row truncates long model names; only the footer's composer-face hides labels.
  face: {
    display: 'flex',
    flexWrap: 'nowrap',
    alignItems: 'center',
    columnGap: space[1.5],
    flexGrow: 0,
    flexShrink: 0,
    minWidth: 0,
    maxWidth: '50%',
    overflow: 'hidden',
  },
  // Ruled off across the whole panel: the negative inline margin is the
  // dialog's own padding (`dialog.padding`, space[4]).
  footer: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    columnGap: space[2],
    marginInline: `calc(-1 * ${space[4]})`,
    paddingInline: space[4],
    paddingTop: space[3],
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    userSelect: 'none',
  },
  actions: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    columnGap: space[2],
    marginInlineStart: 'auto',
  },
});

const promptSuggestionStyles = stylex.create({
  // Match the textarea's type and grow it to the hint; only Apply intercepts pointer events.
  anchor: { position: 'relative' },
  anchorSheet: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' },
  overlay: {
    position: 'absolute',
    insetInlineStart: space[1],
    insetInlineEnd: space[1],
    // Leave the empty caret visible before the hint's key cap.
    paddingInlineStart: space[1.5],
    top: 0,
    zIndex: 20,
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[2],
    minWidth: 0,
    pointerEvents: 'none',
    userSelect: 'none',
    color: colors.secondaryLabel,
    fontSize: textScale.bodySize,
    lineHeight: '1.5rem',
  },
  overlayLanding: {
    insetInlineStart: 0,
    insetInlineEnd: 0,
    lineHeight: textScale.bodyLeading,
  },
  overlaySheet: {
    insetInlineStart: '1.25rem',
    insetInlineEnd: '1.25rem',
    top: space[4],
    fontSize: textScale.headlineSize,
    lineHeight: '1.75rem',
  },
  text: {
    minWidth: 0,
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 3,
    overflow: 'hidden',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  // Keep the leading key cap or Apply control centred on the hint's first line.
  accept: {
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
    height: '1lh',
  },
  apply: { pointerEvents: 'auto' },
});

type ChatComposerTone = 'light' | 'dark';
/** `modal` is the body of a create dialog; see `modalStyles`. */
type ChatComposerVariant = 'landing' | 'session' | 'dialog' | 'sheet' | 'modal';
type ChatComposerStatusTone = 'error' | 'warning' | 'info';

export interface ChatComposerAction {
  label: string;
  onClick: () => void | Promise<void>;
  disabled?: boolean;
  variant?: ButtonProps['variant'];
  xstyle?: stylex.StyleXStyles;
  className?: string;
}

export interface ChatComposerImageItem {
  id: string;
  name: string;
  previewUrl: string;
  sizeLabel?: string;
  source?: ComposerAttachmentAddSource;
  status: 'draft' | 'uploading' | 'uploaded' | 'failed';
  progress: number;
  error?: string;
}

export interface ChatComposerFileItem {
  id: string;
  name: string;
  /** Human-readable size (e.g. "2.4 MB"); rendered as the chip subtitle. */
  sizeLabel: string;
  source?: ComposerAttachmentAddSource;
  status: 'draft' | 'preparing' | 'uploading' | 'verifying' | 'uploaded' | 'failed';
  progress: number;
  error?: string;
  /** The conversation the next Session forks as text; drawn as a fork, not a file. */
  forkedConversation?: ChatLandingFileDraftItem['forkedConversation'];
}

export interface ChatComposerProps {
  title?: ReactNode;
  tone?: ChatComposerTone;
  variant?: ChatComposerVariant;
  mentionSource?: MentionProjectSource;
  availableCommands?: AcpCommandSummary[];
  /** False while this retained composer is not the active command surface. */
  commandsEnabled?: boolean;
  /** Selected ACP provider — filters the `$` skill mention to that provider's
     skill directories. `machineId` is the machine the chat runs on; it lets the
     `$` menu surface that machine's global skills even for GitHub / plain-agent
     chats (not just local-project chats). */
  skillAgent?: SkillMentionAgent;
  /** Dropped from the `@session:` category — a session never references itself. */
  currentSessionId?: string | null;
  /** Controls which Bots appear in `@` mentions: `'direct'` (own + shared Team Bots) or `'all'` (also colleague Primary Bots). */
  botMentionScope?: import('@lody/shared').BotMentionScope;
  excludeBotId?: import('@lody/shared').BotId | null;
  promptId?: string;
  promptValue: string;
  onPromptChange: (value: string) => void;
  onPromptKeyDown?: (event: KeyboardEvent<ComposerInputElement>) => void;
  onPromptPaste?: (event: ClipboardEvent<ComposerInputElement>) => void;
  /**
   * Advisory next-prompt text for an empty composer. Desktop accepts it with
   * Tab; mobile only through the inline Apply control. Accepting writes the
   * text as an ordinary editable draft and never sends or consumes the source
   * suggestion, so clearing the draft reveals it again.
   */
  promptSuggestion?: string | null;
  promptPlaceholder?: string;
  /** Agent or role name for the compact-width placeholder ("Work with {{name}}"). */
  compactPlaceholderName?: string | null;
  promptDisabled?: boolean;
  /** Block pending edits without disabling the focused mobile input/keyboard. */
  preservePromptFocus?: boolean;
  promptRows?: number;
  /** Focus the prompt as soon as this composer mounts (new-chat sheet). */
  promptAutoFocus?: boolean;
  promptEnterKeyHint?: TextareaProps['enterKeyHint'];
  promptRef?: Ref<ComposerInputElement>;
  pastedTextDrafts?: PastedTextDraft[];
  onPastedTextDraftsChange?: (drafts: PastedTextDraft[]) => void;
  /** Follows a clicked quote to its source; without one, its text opens in a dialog. */
  onNavigateToQuote?: QuoteSourceNavigator;
  /**
   * Every committed mention range. The send path needs these to record which
   * regions of the sent text were mentions; see `useMentionPromptExpansion`.
   */
  onMentionRangesChange?: (ranges: MentionRange[]) => void;
  /** Ranges stored with the draft, restored when the composer remounts. */
  persistedMentions?: readonly PersistedMentionRange[];
  /** Identity of the draft `promptValue` belongs to; see `draftKey` there. */
  draftKey?: string;
  /**
   * Handle for writing a mention from outside the composer — the page-level
   * drop target of a dragged sidebar session. See `CombinedMentionTextarea`.
   */
  mentionActionsRef?: Ref<CombinedMentionTextareaHandle>;
  imageItems?: ChatComposerImageItem[];
  attachmentAddDisabled?: boolean;
  onAttachmentAddClick?: () => void;
  onScheduleSend?: () => void;
  scheduleDisabledReason?: string;
  imageDropDisabled?: boolean;
  onImageDrop?: (files: File[]) => void;
  /**
   * Folders in the same drop. They are never attachments: the owner turns
   * each into a `@path` mention (see `lib/dropped-local-path.ts`).
   */
  onDirectoryDrop?: (directories: File[]) => void;
  onImageRemove?: (id: string) => void;
  onImageAnnotate?: (id: string) => void;
  onImageRetry?: (id: string) => void;
  /** Pending file attachments (non-image), rendered as a chip strip. */
  fileItems?: ChatComposerFileItem[];
  onFileRemove?: (id: string) => void;
  onFileRetry?: (id: string) => void;
  /** Preceding attachment items already carried by the edited message (e.g. queue-edit kept blocks). */
  extraAttachmentMentionItems?: readonly ComposerAttachmentMentionItem[];
  /** Per-turn MCP selection, rendered as a second level of the "+" menu. */
  mcp?: AttachmentAddMenuMcp;
  /** Desktop Composer Slash Command Hub controller. */
  slashHub?: SlashHubController;
  /** Comment reference items attached to this message */
  commentReferenceItems?: CommentReferenceChipItem[];
  /** Remove a comment reference by localId */
  onCommentReferenceRemove?: (localId: string) => void;
  /** Called when a comment reference chip is clicked */
  onCommentReferenceClick?: (reference: import('@lody/shared').CommentReferencePayload) => void;
  /** When true, first chip click reveals its remove action before navigation. */
  revealCommentReferenceRemoveOnClick?: boolean;
  /** Visual annotation reference items attached to this message */
  visualAnnotationReferenceItems?: VisualAnnotationReferenceChipItem[];
  /** Remove a visual annotation reference by localId */
  onVisualAnnotationReferenceRemove?: (localId: string) => void;
  /** Optional eyebrow band docked inside a concentric outer wash tray above the composer card. */
  eyebrow?: ReactNode;
  /** Optional reply banner rendered at the top inside the composer container. */
  replyBanner?: ReactNode;
  /** Selector node displayed above the textarea (e.g., repo, agent) */
  topSelector?: ReactNode;
  /**
   * A strip inside the input card, above everything it holds: the composer's
   * own mode (editing a queued message), never a separate card that would
   * break the stack glued above the composer.
   */
  headerStrip?: ReactNode;
  /** Selector node displayed inside the input footer (e.g., model, mode) */
  footerSelector?: ReactNode;
  /** Node displayed below the input box (e.g., machine, agent) */
  bottomBar?: ReactNode;
  /** Inline status shown near the composer instead of interrupting with a toast. */
  statusMessage?: ReactNode;
  statusTone?: ChatComposerStatusTone;
  primaryAction: ReactNode;
  secondaryAction?: ChatComposerAction;
  className?: string;
  xstyle?: stylex.StyleXStyles;
  /** Enable auto-resize based on content. When enabled, the textarea grows up to maxRows. */
  autoResize?: boolean;
  /** Maximum number of rows when autoResize is enabled (default: 12) */
  maxRows?: number;
  /** Focus the textarea when clicking the container background. */
  focusOnContainerClick?: boolean;
}

export function getChatComposerTextareaStyles({
  variant,
  isMobile = false,
}: {
  tone: ChatComposerTone;
  variant: ChatComposerVariant;
  isMobile?: boolean;
}): stylex.StyleXStyles {
  const isModal = variant === 'modal';
  return [
    typography.prompt,
    variant === 'sheet' && typography.sheetPrompt,
    styles.textarea,
    variant === 'sheet'
      ? styles.textareaSheet
      : variant === 'landing'
        ? styles.textareaLanding
        : isModal
          ? styles.textareaModal
          : [styles.textareaSession, isMobile ? styles.textareaMobile : styles.textareaDesktop],
  ];
}

/**
 * Short uppercase type badge for a file attachment card (e.g. "EPUB", "PDF").
 * Derived from the filename extension; falls back to "FILE" when there is no
 * usable extension, and caps overly long extensions so the badge stays compact.
 */
function getFileTypeLabel(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) {
    return '';
  }
  const ext = name.slice(dot + 1).toUpperCase();
  return ext.length > 5 ? ext.slice(0, 5) : ext;
}

export function ChatComposer({
  title,
  tone = 'light',
  variant = 'landing',
  mentionSource,
  availableCommands,
  commandsEnabled = true,
  skillAgent,
  currentSessionId,
  botMentionScope = 'none',
  excludeBotId = null,
  promptId,
  promptValue,
  onPromptChange,
  onPromptKeyDown,
  onPromptPaste,
  promptSuggestion = null,
  promptPlaceholder,
  compactPlaceholderName,
  promptDisabled = false,
  preservePromptFocus = false,
  promptRows = 3,
  promptAutoFocus = false,
  promptEnterKeyHint,
  promptRef,
  pastedTextDrafts = [],
  onPastedTextDraftsChange,
  onNavigateToQuote,
  onMentionRangesChange,
  persistedMentions,
  draftKey,
  mentionActionsRef,
  imageItems = [],
  attachmentAddDisabled = false,
  onAttachmentAddClick,
  onScheduleSend,
  scheduleDisabledReason,
  imageDropDisabled = attachmentAddDisabled,
  onImageDrop,
  onDirectoryDrop,
  onImageRemove,
  onImageAnnotate,
  onImageRetry,
  fileItems = [],
  onFileRemove,
  onFileRetry,
  extraAttachmentMentionItems,
  mcp,
  slashHub,
  commentReferenceItems = [],
  onCommentReferenceRemove,
  onCommentReferenceClick,
  revealCommentReferenceRemoveOnClick = false,
  visualAnnotationReferenceItems = [],
  onVisualAnnotationReferenceRemove,
  eyebrow,
  replyBanner,
  topSelector,
  headerStrip,
  footerSelector,
  bottomBar,
  statusMessage,
  statusTone = 'info',
  primaryAction,
  secondaryAction,
  className,
  xstyle,
  autoResize = false,
  maxRows = 12,
  focusOnContainerClick = false,
}: ChatComposerProps) {
  const { t, i18n } = useTranslation();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const inlineAttachmentsPolicy = useComposerInlineAttachmentsPolicy(workspaceId);
  const shortcutsAllowed = useWorkspaceFeature('shortcuts');
  const shortcutsEnabled = variant !== 'dialog' && shortcutsAllowed;
  const intlLocale = useMemo(
    () => toIntlLocale(i18n.resolvedLanguage ?? i18n.language),
    [i18n.language, i18n.resolvedLanguage]
  );
  const isMobile = useIsMobile();
  const conversationFontSize = useAtomValue(conversationFontSizeAtom);
  const isDialog = variant === 'dialog';
  const isLanding = variant === 'landing';
  const isSheet = variant === 'sheet';
  const isModal = variant === 'modal';
  // Start mobile at one line and desktop at two; both grow with input.
  const singleLineMobile = isMobile && variant === 'session';
  const effectivePromptRows = singleLineMobile || isSheet ? 1 : promptRows;
  // Show the empty, unfocused ⌘L hint only on non-mobile layouts with a fine pointer.
  const focusHintSupported = useMemo(
    () =>
      !isMobile &&
      typeof window !== 'undefined' &&
      !!window.matchMedia?.('(pointer: fine)').matches,
    [isMobile]
  );
  const [previewPastedTextDraftId, setPreviewPastedTextDraftId] = useState<string | null>(null);
  const [previewPastedTextEditorValue, setPreviewPastedTextEditorValue] = useState('');
  const pastedTextModalEditCommittedRef = useRef(false);
  const [previewAttachmentId, setPreviewAttachmentId] = useState<string | null>(null);
  const internalMentionActionsRef = useRef<CombinedMentionTextareaHandle | null>(null);
  const composedMentionActionsRef = useCallback(
    (handle: CombinedMentionTextareaHandle | null) => {
      internalMentionActionsRef.current = handle;
      if (!mentionActionsRef) return;
      if (typeof mentionActionsRef === 'function') {
        mentionActionsRef(handle);
      } else {
        (mentionActionsRef as { current: CombinedMentionTextareaHandle | null }).current = handle;
      }
    },
    [mentionActionsRef]
  );
  const attachmentMentionItems = useMemo<ComposerAttachmentMentionItem[] | undefined>(() => {
    if (!inlineAttachmentsPolicy) return undefined;
    const draftItems = buildComposerAttachmentMentionItems(imageItems, fileItems);
    if (!extraAttachmentMentionItems || extraAttachmentMentionItems.length === 0) {
      return draftItems;
    }
    const merged: ComposerAttachmentMentionItem[] = [];
    for (const item of [...extraAttachmentMentionItems, ...draftItems]) {
      const attachmentIndex = merged.length;
      merged.push({
        ...item,
        attachmentIndex,
        ordinal: attachmentIndex + 1,
      });
    }
    return merged;
  }, [extraAttachmentMentionItems, fileItems, imageItems, inlineAttachmentsPolicy]);
  const attachmentMentionById = useMemo(
    () => new Map((attachmentMentionItems ?? []).map((item) => [item.id, item])),
    [attachmentMentionItems]
  );
  const previewAttachmentItem =
    (previewAttachmentId ? attachmentMentionById.get(previewAttachmentId) : undefined) ?? null;
  const imageDragDepthRef = useRef(0);
  const [isImageDropActive, setIsImageDropActive] = useState(false);
  const retryUploadLabel = t('sessions.retryUpload', 'Retry upload');
  const removeImageLabel = t('sessions.removeImage', 'Remove image');
  const removeAttachmentLabel = t('sessions.removeAttachment', 'Remove attachment');
  const uploadFailedLabel = t('sessions.uploadFailed', 'Upload failed');
  const uploadFailedShortLabel = t('sessions.uploadFailedShort', 'Failed');
  const imagePreviewLabel = t('sessions.imagePreview', 'Image preview');
  const previewIsQuote = pastedTextDrafts.some(
    (draft) => draft.id === previewPastedTextDraftId && draft.kind === 'message_quote'
  );
  const pastedTextDialogTitle = previewIsQuote
    ? t('composer.messageQuoteTitle', 'Quoted message')
    : t('composer.pastedTextTitle', 'Pasted text');
  const pastedTextEditorLabel = previewIsQuote
    ? t('composer.messageQuoteOriginal', 'Original quote')
    : t('composer.pastedTextEditorLabel', 'Edit pasted text');
  const composerBoxRef = useRef<HTMLDivElement>(null);
  const removedQuoteCaret = useRef<{
    key: typeof draftKey;
    value: string;
    position: number;
  } | null>(null);
  useLayoutEffect(() => {
    const removed = removedQuoteCaret.current;
    if (!removed) return;
    if (removed.key !== draftKey) {
      removedQuoteCaret.current = null;
      return;
    }
    if (removed.value !== promptValue) return;
    removedQuoteCaret.current = null;
    const input = composerBoxRef.current?.querySelector<HTMLElement>('[data-lody-composer-input]');
    input?.focus({ preventScroll: true });
    setComposerSelection(input, removed.position, removed.position);
  }, [draftKey, promptValue]);
  const [useCompactPlaceholder, setUseCompactPlaceholder] = useState(false);
  useLayoutEffect(() => {
    const box = composerBoxRef.current;
    if (!box) return undefined;
    const update = (width: number) => {
      setUseCompactPlaceholder(width <= COMPOSER_COMPACT_PLACEHOLDER_MAX_PX);
    };
    // No synchronous measurement here: a layout-effect read forces style and
    // layout of the whole just-committed tree (a full conversation on a session
    // switch). ResizeObserver delivers the first size before that frame paints.
    if (typeof ResizeObserver === 'undefined') {
      update(box.getBoundingClientRect().width);
      return undefined;
    }
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      update(width);
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  const compactPromptPlaceholder = (() => {
    const compact = getChatComposerCompactPlaceholder({ name: compactPlaceholderName });
    return compact.name ? t(compact.key, { name: compact.name }) : t(compact.key);
  })();
  /* The sheet's writing surface is deliberately roomy and its narrow-window
     compact placeholder ("Ask anything") drops the / @ $ discovery hints that
     make the blank composer legible. Keep the full hint there. */
  const resolvedPromptPlaceholder =
    useCompactPlaceholder && !isSheet
      ? compactPromptPlaceholder
      : (promptPlaceholder ??
        (isMobile
          ? t(getChatComposerMobilePromptPlaceholderKey({ mentionSource, skillAgent }))
          : t(
              getChatComposerPromptPlaceholderKey({
                mentionSource,
                availableCommands,
                skillAgent,
              })
            )));
  const numberFormatter = useMemo(() => new Intl.NumberFormat(intlLocale), [intlLocale]);
  const previewPastedTextDraft =
    pastedTextDrafts.find((item) => item.id === previewPastedTextDraftId) ?? null;
  const formatPastedTextInlineLabel = useCallback(
    (text: string) =>
      wrapPastedTextChipLabel(
        t('composer.pastedTextInlineLabel', '[Pasted {{charCount}} chars]', {
          charCount: numberFormatter.format(getPastedTextCharacterCount(text)),
        })
      ),
    [numberFormatter, t]
  );
  const pastedTextMentions = useMemo<MentionRange[]>(
    () =>
      pastedTextDrafts.map((draft) => ({
        value: draft.id,
        start: draft.start,
        end: draft.end,
        kind: 'pasted_text' as const,
        meta: toPastedTextMentionMeta(draft),
      })),
    [pastedTextDrafts]
  );
  const resolveDraftChip = useCallback<
    NonNullable<Parameters<typeof CombinedMentionTextarea>[0]['getMentionChip']>
  >(
    (mention, text) => {
      if (mention.kind === 'attachment' && inlineAttachmentsPolicy && attachmentMentionItems) {
        return buildAttachmentMentionChip(
          attachmentMentionById.get(mention.value),
          attachmentMentionItems,
          text,
          inlineAttachmentsPolicy.chipDetail
        );
      }
      const meta = readPastedTextMentionMeta(mention.meta);
      const isQuote =
        meta?.kind === 'message_quote' ||
        pastedTextDrafts.find((item) => item.id === mention.value)?.kind === 'message_quote';
      return getComposerMentionChip(
        isQuote ? { ...mention, kind: 'message_quote' } : mention,
        text
      );
    },
    [attachmentMentionById, attachmentMentionItems, inlineAttachmentsPolicy, pastedTextDrafts]
  );
  // Live ranges for copy expansion. Send still owns its copy via the parent
  // callback; we mirror here so Cmd/Ctrl+C can expand without waiting on send.
  const [mentionRanges, setMentionRanges] = useState<MentionRange[]>([]);
  const handleMentionRangesChange = useCallback(
    (ranges: MentionRange[]) => {
      setMentionRanges(ranges);
      onMentionRangesChange?.(ranges);
    },
    [onMentionRangesChange]
  );
  const { getRewrites: getMentionPromptRewrites } = useMentionPromptExpansion({
    source: mentionSource,
    skillAgent,
    currentSessionId,
    botMentionScope,
    excludeBotId,
  });
  // Drop stale ranges when the draft identity changes (session swap / remount).
  useEffect(() => {
    setMentionRanges([]);
  }, [draftKey]);
  useEffect(() => {
    pastedTextModalEditCommittedRef.current = false;
  }, [draftKey, previewPastedTextDraftId]);
  const handlePastedTextMentionsChange = useCallback(
    (nextMentions: MentionRange[]) => {
      if (promptDisabled) return;
      if (!onPastedTextDraftsChange) return;

      const nextDrafts = nextMentions
        .filter((mention) => mention.kind === 'pasted_text')
        .map((mention) => {
          const meta = readPastedTextMentionMeta(mention.meta);
          if (meta) {
            return {
              ...meta,
              id: mention.value,
              start: mention.start,
              end: mention.end,
            } satisfies PastedTextDraft;
          }
          const currentDraft = pastedTextDrafts.find((item) => item.id === mention.value);
          if (!currentDraft) {
            return null;
          }

          return {
            ...currentDraft,
            start: mention.start,
            end: mention.end,
            displayText: currentDraft.displayText,
          } satisfies PastedTextDraft;
        })
        .filter((draft): draft is PastedTextDraft => draft !== null);

      if (!arePastedTextDraftsEqual(pastedTextDrafts, nextDrafts)) {
        onPastedTextDraftsChange(nextDrafts);
      }
    },
    [onPastedTextDraftsChange, pastedTextDrafts, promptDisabled]
  );
  const navigateToQuote = useQuoteNavigation(onNavigateToQuote);
  const latestPastedTextDrafts = useRef(pastedTextDrafts);
  latestPastedTextDrafts.current = pastedTextDrafts;
  const handleMentionClick = useCallback(
    (mention: MentionRange) => {
      if (mention.kind === 'attachment') {
        if (attachmentMentionById.has(mention.value)) {
          setPreviewAttachmentId(mention.value);
        }
        return;
      }
      if (mention.kind !== 'pasted_text') return;
      const draft = pastedTextDrafts.find((item) => item.id === mention.value);
      const openPreview = () => {
        pastedTextModalEditCommittedRef.current = false;
        setPreviewPastedTextEditorValue(draft?.text ?? '');
        setPreviewPastedTextDraftId(mention.value);
      };
      if (draft?.kind !== 'message_quote') {
        openPreview();
        return;
      }
      navigateToQuote({ snapshot: draft.text, source: draft.source }, () => {
        // The quote may be gone by the time its source turns out to be missing.
        if (latestPastedTextDrafts.current.some((item) => item.id === draft.id)) openPreview();
      });
    },
    [attachmentMentionById, navigateToQuote, pastedTextDrafts]
  );
  const handlePastedTextDraftTextChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      if (promptDisabled) return;
      if (
        !previewPastedTextDraft ||
        previewPastedTextDraft.kind === 'message_quote' ||
        !onPastedTextDraftsChange
      )
        return;

      const text = event.currentTarget.value;
      setPreviewPastedTextEditorValue(text);
      const displayText = formatPastedTextInlineLabel(text);
      const normalizedText = normalizePastedTextDraft(text);
      const historyMode = pastedTextModalEditCommittedRef.current ? 'merge' : 'push';
      if (
        internalMentionActionsRef.current?.insertExternalMention({
          text: displayText,
          id: previewPastedTextDraft.id,
          at: previewPastedTextDraft.start,
          replaceEnd: previewPastedTextDraft.end,
          meta: toPastedTextMentionMeta({
            text: normalizedText,
            displayText,
            kind: previewPastedTextDraft.kind,
          }),
          focus: false,
          history: historyMode,
        })
      ) {
        pastedTextModalEditCommittedRef.current = true;
        return;
      }
      const result = updatePastedTextDraftContent({
        currentValue: promptValue,
        drafts: pastedTextDrafts,
        draftId: previewPastedTextDraft.id,
        text,
        displayText,
      });

      if (!result) return;

      onPromptChange(result.nextValue);
      onPastedTextDraftsChange(result.nextDrafts);
    },
    [
      formatPastedTextInlineLabel,
      onPastedTextDraftsChange,
      onPromptChange,
      pastedTextDrafts,
      previewPastedTextDraft,
      promptDisabled,
      promptValue,
    ]
  );
  const handlePromptCopy = useCallback(
    (event: ClipboardEvent<ComposerInputElement>) => {
      const input = event.currentTarget;
      // Expand session/skill/role/pasted mentions to the agent-facing plain
      // text — same rewrites as send. Native copy stays when nothing expands.
      const clipboardText = getExpandedClipboardTextForSelection({
        value: promptValue,
        selectionStart: getComposerSelection(input).start,
        selectionEnd: getComposerSelection(input).end,
        rewrites: getMentionPromptRewrites({
          text: promptValue,
          mentions: mentionRanges,
          pastedTextDrafts,
          attachmentItems: attachmentMentionItems,
        }),
      });

      if (clipboardText === null) {
        return;
      }

      event.preventDefault();
      event.clipboardData.setData('text/plain', clipboardText);
    },
    [attachmentMentionItems, getMentionPromptRewrites, mentionRanges, pastedTextDrafts, promptValue]
  );

  const pendingExternalDropOffsetRef = useRef<number | null>(null);
  const seenAttachmentsRef = useRef<{ key: typeof draftKey; ids: Set<string> } | null>(null);
  if (!seenAttachmentsRef.current || seenAttachmentsRef.current.key !== draftKey) {
    seenAttachmentsRef.current = {
      key: draftKey,
      ids: new Set([...imageItems.map((i) => i.id), ...fileItems.map((f) => f.id)]),
    };
  }
  useLayoutEffect(() => {
    const tracker = seenAttachmentsRef.current;
    if (!tracker) return;
    const currentItems = buildComposerAttachmentMentionItems(imageItems, fileItems);
    const currentIds = new Set(currentItems.map((item) => item.id));
    for (const id of [...tracker.ids]) {
      if (!currentIds.has(id)) tracker.ids.delete(id);
    }
    const newlyAdded: ComposerAttachmentMentionItem[] = [];
    for (const item of currentItems) {
      if (!tracker.ids.has(item.id)) {
        tracker.ids.add(item.id);
        if (item.source !== 'restored') {
          newlyAdded.push(item);
        }
      }
    }
    const dropOffset = pendingExternalDropOffsetRef.current;
    pendingExternalDropOffsetRef.current = null;
    if (!inlineAttachmentsPolicy || newlyAdded.length === 0 || promptDisabled) return;
    const mode = inlineAttachmentsPolicy.autoInsert;
    if (mode === 'manual') return;
    if (mode === 'non-empty-only' && promptValue.trim().length === 0) return;
    const eligible =
      mode === 'paste-and-drop'
        ? newlyAdded.filter((item) => item.source === 'paste' || item.source === 'drop')
        : newlyAdded;
    if (eligible.length === 0) return;
    internalMentionActionsRef.current?.insertAttachmentMentions(
      eligible,
      dropOffset !== null ? { at: dropOffset } : undefined
    );
  }, [fileItems, imageItems, inlineAttachmentsPolicy, promptDisabled, promptValue]);

  // The mention input keeps IME preedit text local and commits it only at
  // compositionend, so `promptValue` stays empty while the user composes.
  const [promptComposing, setPromptComposing] = useState(false);

  const attachmentHistoryRef = useRef<{
    key: typeof draftKey;
    knownIds: Set<string>;
    removedIds: Set<string>;
  } | null>(null);
  if (!attachmentHistoryRef.current || attachmentHistoryRef.current.key !== draftKey) {
    attachmentHistoryRef.current = {
      key: draftKey,
      knownIds: new Set((attachmentMentionItems ?? []).map((item) => item.id)),
      removedIds: new Set(),
    };
  }
  // If Undo/Redo restores a snapshot referencing an attachment already removed
  // from the bar, strip that dangling chip in-place before paint.
  useLayoutEffect(() => {
    const tracker = attachmentHistoryRef.current;
    if (!tracker || !inlineAttachmentsPolicy || promptDisabled) return;
    const currentIds = new Set((attachmentMentionItems ?? []).map((item) => item.id));
    for (const id of [...tracker.knownIds]) {
      if (!currentIds.has(id)) {
        tracker.knownIds.delete(id);
        tracker.removedIds.add(id);
      }
    }
    for (const id of currentIds) {
      tracker.knownIds.add(id);
      tracker.removedIds.delete(id);
    }
    if (promptComposing || tracker.removedIds.size === 0) return;
    const dangling = mentionRanges.find(
      (mention) => mention.kind === 'attachment' && tracker.removedIds.has(mention.value)
    );
    if (dangling) {
      internalMentionActionsRef.current?.removeAttachmentMentions(dangling.value);
    }
  }, [
    attachmentMentionItems,
    inlineAttachmentsPolicy,
    mentionRanges,
    promptComposing,
    promptDisabled,
  ]);

  const handleImageRemoveWithInlineCleanup = useCallback(
    (id: string) => {
      if (inlineAttachmentsPolicy) {
        internalMentionActionsRef.current?.removeAttachmentMentions(id);
      }
      if (previewAttachmentId === id) setPreviewAttachmentId(null);
      onImageRemove?.(id);
    },
    [inlineAttachmentsPolicy, onImageRemove, previewAttachmentId]
  );

  const handleFileRemoveWithInlineCleanup = useCallback(
    (id: string) => {
      if (inlineAttachmentsPolicy) {
        internalMentionActionsRef.current?.removeAttachmentMentions(id);
      }
      if (previewAttachmentId === id) setPreviewAttachmentId(null);
      onFileRemove?.(id);
    },
    [inlineAttachmentsPolicy, onFileRemove, previewAttachmentId]
  );

  const visiblePromptSuggestion =
    !promptDisabled &&
    !promptComposing &&
    promptValue.length === 0 &&
    promptSuggestion !== null &&
    promptSuggestion.trim().length > 0
      ? promptSuggestion
      : null;
  // The wrapped hint's rendered height; the empty textarea grows to it.
  const promptSuggestionRef = useRef<HTMLDivElement>(null);
  const [promptSuggestionHeight, setPromptSuggestionHeight] = useState(0);
  useLayoutEffect(() => {
    const overlay = promptSuggestionRef.current;
    if (!overlay) {
      setPromptSuggestionHeight(0);
      return undefined;
    }
    const measure = () => setPromptSuggestionHeight(overlay.offsetHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(overlay);
    return () => observer.disconnect();
  }, [visiblePromptSuggestion]);
  // Written only after the owner's controlled value carries the text, so the
  // caret lands at the end of the accepted draft. A ref, not state: acceptance
  // is a one-shot handoff, not a rendered mode.
  const acceptedPromptSuggestionRef = useRef<string | null>(null);
  const acceptPromptSuggestion = useCallback(() => {
    if (visiblePromptSuggestion === null) return;
    // Focus inside the press itself: the mobile Apply control is a real
    // gesture, and iOS only raises the keyboard for focus it sees there.
    const textarea =
      promptRef && typeof promptRef === 'object' && 'current' in promptRef
        ? promptRef.current
        : null;
    textarea?.focus();
    acceptedPromptSuggestionRef.current = visiblePromptSuggestion;
    onPromptChange(visiblePromptSuggestion);
  }, [onPromptChange, promptRef, visiblePromptSuggestion]);
  useEffect(() => {
    const accepted = acceptedPromptSuggestionRef.current;
    if (accepted === null) return;
    // One commit is the whole handoff window: an owner that ignores the write
    // must not leave a stale value that later edits happen to match.
    acceptedPromptSuggestionRef.current = null;
    if (promptValue !== accepted) return;
    const textarea =
      promptRef && typeof promptRef === 'object' && 'current' in promptRef
        ? promptRef.current
        : null;
    if (!textarea) return;
    const caret = getComposerText(textarea).length;
    textarea.focus();
    setComposerSelection(textarea, caret, caret);
  }, [promptRef, promptValue]);
  const promptInputProps = {
    disabled: promptDisabled && !preservePromptFocus,
    'aria-disabled': promptDisabled || undefined,
    onValueChange: (value: string) => {
      if (!promptDisabled) onPromptChange(value);
    },
    onBeforeInput: (event: React.FormEvent<ComposerInputElement>) => {
      if (promptDisabled) event.preventDefault();
    },
    onKeyDown: (event: KeyboardEvent<ComposerInputElement>) => {
      if (promptDisabled) {
        if (event.key !== 'Tab') event.preventDefault();
        return;
      }
      if (
        event.key === 'Tab' &&
        !isMobile &&
        !event.shiftKey &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.defaultPrevented &&
        visiblePromptSuggestion !== null &&
        !isImeComposingKeyboardEvent(event)
      ) {
        // An empty composer cannot have an open mention/command menu (those
        // require text), so this cannot take Tab from one. For the same reason
        // it can never replace an existing draft, including whitespace.
        event.preventDefault();
        acceptPromptSuggestion();
        return;
      }
      onPromptKeyDown?.(event);
    },
    onPaste: (event: ClipboardEvent<ComposerInputElement>) => {
      if (promptDisabled) event.preventDefault();
      else onPromptPaste?.(event);
    },
    onCompositionStart: (event: React.CompositionEvent<ComposerInputElement>) => {
      clearImeCompositionEnd(event.currentTarget);
      setPromptComposing(true);
    },
    onCompositionEnd: (event: React.CompositionEvent<ComposerInputElement>) => {
      recordImeCompositionEnd(event.currentTarget);
      setPromptComposing(false);
    },
    // A blur can end the textarea's composition without a compositionend in some
    // engines; never leave the hint hidden behind a stale flag.
    onBlur: (event: React.FocusEvent<ComposerInputElement>) => {
      clearImeCompositionEnd(event.currentTarget);
      setPromptComposing(false);
    },
  };

  const canHandleInternalAttachmentDrop = Boolean(inlineAttachmentsPolicy) && !promptDisabled;
  const canHandleImageDrop = Boolean(onImageDrop) && !imageDropDisabled && !promptDisabled;
  const canHandleAnyDrop = canHandleImageDrop || canHandleInternalAttachmentDrop;
  const resetImageDragState = useCallback(() => {
    imageDragDepthRef.current = 0;
    setIsImageDropActive(false);
  }, []);
  useEffect(() => {
    if (!canHandleAnyDrop) {
      resetImageDragState();
    }
  }, [canHandleAnyDrop, resetImageDragState]);
  const handleImageDragEnter = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      const isInternalAttachment =
        canHandleInternalAttachmentDrop && hasComposerAttachmentDragData(event.dataTransfer);
      const isExternalFile = canHandleImageDrop && hasFileTransfer(event.dataTransfer);
      if (!isInternalAttachment && !isExternalFile) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'copy';
      imageDragDepthRef.current += 1;
      setIsImageDropActive(true);
    },
    [canHandleImageDrop, canHandleInternalAttachmentDrop]
  );
  const handleImageDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      const isInternalAttachment =
        canHandleInternalAttachmentDrop && hasComposerAttachmentDragData(event.dataTransfer);
      const isExternalFile = canHandleImageDrop && hasFileTransfer(event.dataTransfer);
      if (!isInternalAttachment && !isExternalFile) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'copy';
    },
    [canHandleImageDrop, canHandleInternalAttachmentDrop]
  );
  const handleImageDragLeave = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      const isInternalAttachment =
        canHandleInternalAttachmentDrop && hasComposerAttachmentDragData(event.dataTransfer);
      const isExternalFile = canHandleImageDrop && hasFileTransfer(event.dataTransfer);
      if (!isInternalAttachment && !isExternalFile) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      imageDragDepthRef.current = Math.max(0, imageDragDepthRef.current - 1);
      if (imageDragDepthRef.current === 0) {
        setIsImageDropActive(false);
      }
    },
    [canHandleImageDrop, canHandleInternalAttachmentDrop]
  );
  const handleImageDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (canHandleInternalAttachmentDrop && hasComposerAttachmentDragData(event.dataTransfer)) {
        event.preventDefault();
        event.stopPropagation();
        resetImageDragState();
        const droppedId = readComposerAttachmentDragData(event.dataTransfer);
        const item = droppedId ? attachmentMentionById.get(droppedId) : undefined;
        if (!item) return;
        const input = composerBoxRef.current?.querySelector<HTMLElement>(
          '[data-lody-composer-input]'
        );
        const dropOffset = getComposerOffsetFromPoint(input, event.clientX, event.clientY);
        internalMentionActionsRef.current?.insertAttachmentMentions(
          [item],
          dropOffset !== null ? { at: dropOffset } : undefined
        );
        return;
      }
      if (!canHandleImageDrop || !hasFileTransfer(event.dataTransfer)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      resetImageDragState();
      if (inlineAttachmentsPolicy) {
        const input = composerBoxRef.current?.querySelector<HTMLElement>(
          '[data-lody-composer-input]'
        );
        pendingExternalDropOffsetRef.current = getComposerOffsetFromPoint(
          input,
          event.clientX,
          event.clientY
        );
      } else {
        pendingExternalDropOffsetRef.current = null;
      }
      const { files, directories } = readDroppedTransfer(event.dataTransfer);
      if (files.length > 0) {
        onImageDrop?.(files);
      }
      if (directories.length > 0) {
        onDirectoryDrop?.(directories);
      }
    },
    [
      attachmentMentionById,
      canHandleImageDrop,
      canHandleInternalAttachmentDrop,
      inlineAttachmentsPolicy,
      onDirectoryDrop,
      onImageDrop,
      resetImageDragState,
    ]
  );

  // Auto-resize effect: adjust textarea height based on content.
  const resizeAutoHeightRef = useRef<() => boolean>(() => false);
  const prevMentionCountForResizeRef = useRef(0);
  useLayoutEffect(() => {
    if (!autoResize) return undefined;

    const textarea =
      promptRef && typeof promptRef === 'object' && 'current' in promptRef
        ? promptRef.current
        : null;
    if (!textarea) return undefined;

    const resize = (): boolean => {
      const computedStyle = getComputedStyle(textarea);
      const lineHeight = parseInt(computedStyle.lineHeight || '24', 10) || 24;
      const paddingTop = parseInt(computedStyle.paddingTop || '0', 10);
      const paddingBottom = parseInt(computedStyle.paddingBottom || '0', 10);
      const minHeight = lineHeight * effectivePromptRows + paddingTop + paddingBottom;
      const maxHeight = lineHeight * maxRows + paddingTop + paddingBottom;

      // When empty, the height is simply minHeight — and must be: Chromium includes
      // the wrapped placeholder text in an empty textarea's scrollHeight, so a long
      // placeholder would grow the box past minHeight and then visibly shrink on
      // the first keystroke. Skipping measurement also avoids constructing a
      // mirror and forcing layout while an empty composer mounts on session switch.
      const hasValue = (promptValue ?? '').length > 0;
      if (!hasValue) {
        // A visible prompt suggestion overlays the empty box; grow to hold it so
        // a wrapped hint never runs over the footer.
        const suggestionHeight =
          promptSuggestionHeight > 0 ? promptSuggestionHeight + paddingTop + paddingBottom : 0;
        const emptyHeight = `${Math.min(maxHeight, Math.max(minHeight, suggestionHeight))}px`;
        if (textarea.style.height !== emptyHeight) textarea.style.height = emptyHeight;
        if (textarea.style.overflowY !== 'hidden') textarea.style.overflowY = 'hidden';
        return false;
      }

      // Measure outside the flex layout. A temporary height:auto on the live
      // textarea expands the conversation viewport and can clamp its scrollTop.
      const scrollHeight = measureComposerContentHeight(textarea, computedStyle);
      const newHeight = `${Math.max(minHeight, Math.min(scrollHeight, maxHeight))}px`;
      const overflowing = scrollHeight > maxHeight;
      const nextOverflowY = overflowing ? 'auto' : 'hidden';

      if (textarea.style.height !== newHeight) textarea.style.height = newHeight;
      if (textarea.style.overflowY !== nextOverflowY) textarea.style.overflowY = nextOverflowY;
      return overflowing;
    };

    resizeAutoHeightRef.current = resize;
    const overflowing = resize();
    const mentionCount = mentionRanges.length;
    const mentionsChanged = mentionCount !== prevMentionCountForResizeRef.current;
    prevMentionCountForResizeRef.current = mentionCount;

    // Only schedule a post-commit rAF when an overflowed editor needs caret
    // scroll clamping or when mention chips changed (Lexical portals chips
    // after the owner's layout effect). Plain typing avoids a second reflow
    // and DOM Range caret measurement on every keystroke.
    if (!overflowing && !mentionsChanged) return undefined;

    const frame = requestAnimationFrame(() => {
      const stillOverflowing = mentionsChanged ? resize() : overflowing;
      if (!stillOverflowing || textarea.ownerDocument.activeElement !== textarea) return;
      const caret = getComposerCaretRect(textarea, getComposerSelection(textarea).end);
      const bounds = textarea.getBoundingClientRect();
      const top = bounds.top + textarea.clientTop;
      const bottom = top + textarea.clientHeight;
      if (caret.bottom > bottom) textarea.scrollTop += caret.bottom - bottom;
      else if (caret.top < top) textarea.scrollTop -= top - caret.top;
    });
    return () => cancelAnimationFrame(frame);
  }, [
    autoResize,
    promptValue,
    promptRef,
    effectivePromptRows,
    maxRows,
    promptSuggestionHeight,
    conversationFontSize,
    mentionRanges.length,
  ]);

  // Re-measure wrapped line height whenever the composer's inline width changes
  // (window resize, side panel toggle/drag) without waiting for the next keystroke.
  useLayoutEffect(() => {
    if (!autoResize) return undefined;
    const textarea =
      promptRef && typeof promptRef === 'object' && 'current' in promptRef
        ? promptRef.current
        : null;
    if (!textarea) return undefined;
    let lastWidth = -1;
    return observeResizeOnAnimationFrame(textarea, (entries) => {
      const width = Math.round(entries[0]?.contentRect.width ?? 0);
      if (width <= 0 || width === lastWidth) return;
      const isInitial = lastWidth === -1;
      lastWidth = width;
      if (!isInitial) {
        resizeAutoHeightRef.current();
      }
    });
  }, [autoResize, promptRef]);

  const boxTextareaStyles = getChatComposerTextareaStyles({ tone, variant, isMobile });
  const mentionContainerClassName = !isLanding
    ? stylex.props(styles.dialogBox, composerSurfaceStyles.composerElevation, styles.mentionSurface)
        .className
    : undefined;
  const dialogTextareaStyles: stylex.StyleXStyles = [
    typography.prompt,
    variant === 'sheet' && typography.sheetPrompt,
    styles.textarea,
    styles.textareaDialog,
    promptDisabled && preservePromptFocus && styles.preservedDisabled,
  ];
  const secondaryButtonStyles: stylex.StyleXStyles = [styles.secondaryAction];
  const secondaryButtonSize = isDialog ? 'large' : isLanding ? 'mini' : 'small';

  const hasEyebrow = Boolean(eyebrow);
  const boxStyle = isSheet
    ? stylex.props(
        styles.boxSheet,
        styles.sheetMentionSurface,
        isImageDropActive && styles.boxDropping
      )
    : isLanding
      ? stylex.props(
          styles.landingBox,
          styles.mentionSurface,
          composerSurfaceStyles.composerElevation,
          isImageDropActive && styles.boxDropping
        )
      : stylex.props(
          composerSurfaceStyles.sessionSurface,
          styles.mentionSurface,
          composerSurfaceStyles.composerElevation,
          hasEyebrow && styles.eyebrowComposerLayer,
          isImageDropActive && styles.boxDropping
        );
  const modalBoxStyle = isModal ? stylex.props(modalStyles.box, styles.mentionSurface) : undefined;
  const resolvedBoxStyle = modalBoxStyle ?? boxStyle;
  const boxClassName = [
    // `group` is the focus hint's anchor: it fades when the box takes focus.
    'group',
    resolvedBoxStyle.className,
  ]
    .filter(Boolean)
    .join(' ');

  const composerHasAttachments =
    Boolean(eyebrow) ||
    Boolean(replyBanner) ||
    imageItems.length > 0 ||
    fileItems.length > 0 ||
    commentReferenceItems.length > 0 ||
    visualAnnotationReferenceItems.length > 0;
  const focusHintBinding = commands.getKeybindingsFor('session.focusInput')[0];
  // Only when the box is idle: desktop, has a focus binding, and nothing entered/attached
  // yet (so the chip never collides with text or thumbnails). focus-within hides it too.
  // A dialog's prompt already holds focus; ⌘L names the page's composer.
  const showFocusHint =
    !isModal &&
    focusHintSupported &&
    Boolean(focusHintBinding) &&
    !promptValue &&
    !composerHasAttachments &&
    visiblePromptSuggestion === null;
  const statusStyle = stylex.props(
    typography.helper,
    styles.status,
    styles.statusMuted,
    isSheet && styles.statusSheet
  );
  const StatusGlyph =
    statusTone === 'warning' ? TriangleAlert : statusTone === 'error' ? CircleAlert : Info;
  const statusMarkStyle = stylex.props(
    styles.statusMark,
    statusTone === 'warning'
      ? styles.statusWarning
      : statusTone === 'error'
        ? styles.statusError
        : styles.statusMuted
  );

  const rootStyle = stylex.props(
    styles.root,
    isSheet
      ? styles.rootSheet
      : isDialog
        ? styles.rootDialog
        : isLanding
          ? styles.rootLanding
          : styles.rootSession,
    xstyle
  );

  return (
    <>
      <div
        className={[rootStyle.className, className].filter(Boolean).join(' ')}
        style={rootStyle.style}
      >
        {title ? (
          <div {...stylex.props(styles.title)}>
            <h1 {...stylex.props(styles.titleText)}>{title}</h1>
          </div>
        ) : null}

        {!isDialog ? (
          <div
            {...stylex.props(
              styles.column,
              isSheet ? styles.columnSheet : isLanding ? styles.columnLanding : styles.columnSession
            )}
          >
            {/* Top selector (repo, branch) - shown outside and above the input box */}
            {topSelector && !isModal ? (
              <div {...stylex.props(styles.topSelector)}>{topSelector}</div>
            ) : null}
            <div
              data-eyebrow-visible={hasEyebrow ? 'true' : 'false'}
              {...stylex.props(styles.eyebrowStack)}
            >
              <AnimatePresence initial={false}>
                {hasEyebrow ? (
                  <motion.div
                    key="composer-eyebrow"
                    data-eyebrow-row="true"
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: 6 }}
                    transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                    {...stylex.props(styles.eyebrowBand)}
                  >
                    {eyebrow}
                  </motion.div>
                ) : null}
              </AnimatePresence>
              <div
                ref={composerBoxRef}
                data-mention-frame=""
                /* The box's own landmark: the composer's classes are StyleX, so a
                   test (and a reader) cannot find it by a utility class any
                   more. */
                data-lody-composer-box=""
                className={boxClassName}
                style={resolvedBoxStyle.style}
                onDragEnter={canHandleAnyDrop ? handleImageDragEnter : undefined}
                onDragOver={canHandleAnyDrop ? handleImageDragOver : undefined}
                onDragLeave={canHandleAnyDrop ? handleImageDragLeave : undefined}
                onDrop={canHandleAnyDrop ? handleImageDrop : undefined}
                onDragEnd={canHandleAnyDrop ? resetImageDragState : undefined}
                onClick={
                  focusOnContainerClick && !promptDisabled
                    ? (event) => {
                        const target = event.target as HTMLElement | null;
                        if (!target) return;
                        if (
                          !event.currentTarget.contains(target) ||
                          target.closest(
                            'button, a, input, textarea, select, [role="button"], [role="menuitem"], [role="option"], [data-comment-ref], [data-visual-annotation-ref]'
                          )
                        ) {
                          return;
                        }
                        const textarea =
                          promptRef && typeof promptRef === 'object' && 'current' in promptRef
                            ? promptRef.current
                            : null;
                        textarea?.focus();
                      }
                    : undefined
                }
              >
                {headerStrip ? (
                  <div {...stylex.props(isSheet && styles.sheetStripInset)}>{headerStrip}</div>
                ) : null}
                {replyBanner ? (
                  <div {...stylex.props(isSheet && styles.sheetStripInset)}>{replyBanner}</div>
                ) : null}
                {commentReferenceItems.length > 0 ? (
                  <div {...stylex.props(styles.referenceStrip, isSheet && styles.sheetStripInset)}>
                    {commentReferenceItems.map((item) => (
                      <CommentReferenceChip
                        key={item.localId}
                        item={item}
                        onRemove={onCommentReferenceRemove}
                        onClick={onCommentReferenceClick}
                        revealRemoveOnClick={revealCommentReferenceRemoveOnClick}
                      />
                    ))}
                  </div>
                ) : null}
                {visualAnnotationReferenceItems.length > 0 ? (
                  <div {...stylex.props(styles.referenceStrip, isSheet && styles.sheetStripInset)}>
                    {visualAnnotationReferenceItems.map((item) => (
                      <VisualAnnotationReferenceChip
                        key={item.localId}
                        item={item}
                        onRemove={onVisualAnnotationReferenceRemove}
                        revealRemoveOnClick={revealCommentReferenceRemoveOnClick}
                      />
                    ))}
                  </div>
                ) : null}
                {imageItems.length > 0 || fileItems.length > 0 ? (
                  // Unified horizontal, scrollable attachment strip: image thumbnails
                  // and file cards scroll sideways together along the composer baseline.
                  <div
                    className={[
                      'input-scrollbar',
                      stylex.props(styles.attachmentStrip, isSheet && styles.sheetStripInset)
                        .className,
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    {imageItems.map((image) => (
                      <div
                        key={image.id}
                        draggable={inlineAttachmentsPolicy && !promptDisabled ? true : undefined}
                        onDragStart={
                          inlineAttachmentsPolicy && !promptDisabled
                            ? (event) =>
                                writeComposerAttachmentDragData(event.dataTransfer, image.id)
                            : undefined
                        }
                        title={
                          image.status === 'failed' ? image.error || uploadFailedLabel : undefined
                        }
                        {...stylex.props(
                          styles.imageCard,
                          isMobile ? styles.imageCardMobile : styles.imageCardDesktop,
                          image.status === 'failed' && styles.imageCardFailed,
                          Boolean(inlineAttachmentsPolicy) &&
                            !promptDisabled &&
                            styles.draggableAttachment
                        )}
                      >
                        <ComposerImagePeek
                          src={image.previewUrl}
                          name={image.name}
                          alt={imagePreviewLabel}
                          trigger={
                            <button
                              type="button"
                              {...stylex.props(styles.imageButton)}
                              aria-label={image.name}
                            >
                              {image.previewUrl ? (
                                <img
                                  src={image.previewUrl}
                                  alt={image.name}
                                  {...stylex.props(styles.imagePreview)}
                                />
                              ) : (
                                <ImageIcon
                                  className={stylex.props(styles.glyph12).className}
                                  aria-hidden="true"
                                />
                              )}
                              {image.status === 'uploading' ? (
                                <div
                                  {...stylex.props(styles.imageProgress)}
                                  style={{
                                    clipPath: `inset(${Math.max(0, Math.min(100, image.progress))}% 0 0 0)`,
                                  }}
                                />
                              ) : null}
                              {image.status === 'failed' ? (
                                <div {...stylex.props(styles.imageScrim)} />
                              ) : null}
                            </button>
                          }
                        />
                        <div {...stylex.props(styles.imageCorner)}>
                          <Button
                            type="button"
                            variant="secondary"
                            size="mini"
                            icon
                            onClick={() => handleImageRemoveWithInlineCleanup(image.id)}
                            aria-label={removeImageLabel}
                          >
                            <X className={stylex.props(styles.glyph12).className} />
                          </Button>
                        </div>
                        {image.status === 'draft' ? (
                          <span {...stylex.props(styles.imageProgressBar, typography.caption)}>
                            {t('sessions.attachmentDraft')}
                          </span>
                        ) : image.status === 'uploading' ? (
                          <div {...stylex.props(styles.imageProgressBar, typography.caption)}>
                            {image.progress}%
                          </div>
                        ) : null}
                        {onImageAnnotate && image.status !== 'uploading' ? (
                          <div {...stylex.props(typography.imageMarkup)}>
                            <Button
                              size="mini"
                              icon
                              variant="secondary"
                              onClick={() => onImageAnnotate(image.id)}
                              aria-label={t(
                                'sessions.fileViewer.selection.markupNamedImage',
                                'Mark up {{name}}',
                                { name: image.name }
                              )}
                            >
                              <Pencil size={14} aria-hidden />
                            </Button>
                          </div>
                        ) : null}
                        {image.status === 'failed' ? (
                          <Button
                            type="button"
                            variant="secondary"
                            size="mini"
                            onClick={() => onImageRetry?.(image.id)}
                            aria-label={retryUploadLabel}
                            xstyle={[styles.imageFailure, typography.caption]}
                          >
                            <RefreshCw className={stylex.props(styles.glyph12).className} />
                            <span {...stylex.props(styles.truncate)}>{uploadFailedShortLabel}</span>
                          </Button>
                        ) : null}
                      </div>
                    ))}
                    {fileItems.map((file) => {
                      if (file.forkedConversation) {
                        return (
                          <ForkedConversationCard
                            key={file.id}
                            item={{ ...file, forkedConversation: file.forkedConversation }}
                            onRemove={onFileRemove && handleFileRemoveWithInlineCleanup}
                          />
                        );
                      }
                      const fileType = getFileTypeLabel(file.name);
                      const isTransferring =
                        file.status === 'preparing' ||
                        file.status === 'uploading' ||
                        file.status === 'verifying';
                      const metaLabel =
                        file.status === 'draft'
                          ? [fileType, t('sessions.attachmentDraft')].filter(Boolean).join(' · ')
                          : file.status === 'preparing'
                            ? t('sessions.filePreparing', 'Preparing… {{progress}}%', {
                                progress: file.progress,
                              })
                            : file.status === 'uploading'
                              ? [fileType, `${file.progress}%`].filter(Boolean).join(' · ')
                              : file.status === 'verifying'
                                ? t('sessions.fileVerifying', 'Verifying…')
                                : [fileType, file.sizeLabel].filter(Boolean).join(' · ');

                      return (
                        <div
                          key={file.id}
                          draggable={inlineAttachmentsPolicy && !promptDisabled ? true : undefined}
                          onDragStart={
                            inlineAttachmentsPolicy && !promptDisabled
                              ? (event) =>
                                  writeComposerAttachmentDragData(event.dataTransfer, file.id)
                              : undefined
                          }
                          title={
                            file.status === 'failed' ? file.error || uploadFailedLabel : file.name
                          }
                          {...stylex.props(
                            styles.fileCard,
                            isMobile ? styles.fileCardMobile : styles.fileCardDesktop,
                            file.status === 'failed' && styles.fileCardFailed,
                            Boolean(inlineAttachmentsPolicy) &&
                              !promptDisabled &&
                              styles.draggableAttachment
                          )}
                        >
                          <FileSheet kind={getSessionFileKind(file.name)} muted={isTransferring} />
                          <div {...stylex.props(styles.fileBody)}>
                            <span {...stylex.props(styles.fileName, typography.helper)}>
                              {file.name}
                            </span>
                            {file.status === 'failed' ? (
                              <Button
                                type="button"
                                variant="secondary"
                                size="mini"
                                onClick={() => onFileRetry?.(file.id)}
                                aria-label={retryUploadLabel}
                                xstyle={[styles.fileRetry, typography.caption]}
                              >
                                <RefreshCw className={stylex.props(styles.glyph12).className} />
                                <span {...stylex.props(styles.truncate)}>
                                  {uploadFailedShortLabel}
                                </span>
                              </Button>
                            ) : (
                              <span {...stylex.props(styles.fileStatus, typography.caption)}>
                                {metaLabel}
                              </span>
                            )}
                          </div>
                          <div {...stylex.props(styles.fileRemove)}>
                            <Button
                              type="button"
                              variant="ghost"
                              size="mini"
                              icon
                              onClick={() => handleFileRemoveWithInlineCleanup(file.id)}
                              aria-label={removeAttachmentLabel}
                            >
                              <X className={stylex.props(styles.glyph12).className} />
                            </Button>
                          </div>
                          {isTransferring ? (
                            <div {...stylex.props(styles.fileProgressTrack)}>
                              <div
                                {...stylex.props(styles.fileProgressFill)}
                                style={{
                                  width: `${Math.max(0, Math.min(100, file.progress))}%`,
                                }}
                              />
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}

                <div
                  {...stylex.props(
                    promptSuggestionStyles.anchor,
                    isSheet && promptSuggestionStyles.anchorSheet
                  )}
                >
                  <CombinedMentionTextarea
                    markdownQuotes
                    enablePromptShortcuts={shortcutsEnabled}
                    menuSide="top"
                    id={promptId}
                    ref={promptRef}
                    mentionSource={mentionSource}
                    availableCommands={availableCommands}
                    commandsEnabled={commandsEnabled}
                    skillAgent={skillAgent}
                    currentSessionId={currentSessionId}
                    botMentionScope={botMentionScope}
                    excludeBotId={excludeBotId}
                    value={promptValue}
                    {...promptInputProps}
                    externalMentions={pastedTextMentions}
                    onExternalMentionsChange={handlePastedTextMentionsChange}
                    onMentionClick={handleMentionClick}
                    getMentionChip={resolveDraftChip}
                    onMentionRangesChange={handleMentionRangesChange}
                    persistedMentions={persistedMentions}
                    draftKey={draftKey}
                    mentionActionsRef={composedMentionActionsRef}
                    attachmentMentionItems={attachmentMentionItems}
                    pinAttachmentsOnRoot={inlineAttachmentsPolicy?.atMenuMode !== 'category-only'}
                    slashHub={!isMobile && !isSheet ? slashHub : undefined}
                    onCopy={handlePromptCopy}
                    rows={effectivePromptRows}
                    enterKeyHint={promptEnterKeyHint}
                    placeholder={
                      visiblePromptSuggestion === null ? resolvedPromptPlaceholder : undefined
                    }
                    // While the ⌘L focus hint is shown the box is empty, so the (long)
                    // placeholder would otherwise run under the top-right ⌘L chip. Reserve
                    // room for it so the placeholder wraps before the chip; the padding is
                    // dropped once the user types (showFocusHint → false → full width).
                    className="input-scrollbar"
                    appearance="bare"
                    focusRing={false}
                    xstyle={[
                      boxTextareaStyles,
                      showFocusHint && styles.textareaHint,
                      promptDisabled && preservePromptFocus && styles.preservedDisabled,
                    ]}
                    fillHeight={isSheet}
                    mentionPanelPlacement={isSheet ? 'bottom' : undefined}
                    autoFocus={promptAutoFocus}
                    data-testid="composer-input"
                    data-keyboard-nav="composer"
                  />

                  {visiblePromptSuggestion !== null ? (
                    <div
                      {...stylex.props(
                        promptSuggestionStyles.overlay,
                        isLanding && promptSuggestionStyles.overlayLanding,
                        isSheet && promptSuggestionStyles.overlaySheet
                      )}
                      data-prompt-suggestion=""
                      ref={promptSuggestionRef}
                    >
                      {isMobile ? (
                        <span
                          {...stylex.props(
                            promptSuggestionStyles.accept,
                            promptSuggestionStyles.apply
                          )}
                        >
                          <Button
                            type="button"
                            variant="secondary"
                            size="mini"
                            shape="pill"
                            onClick={acceptPromptSuggestion}
                            aria-label={t(
                              'chat.composer.promptSuggestion.applyAria',
                              'Apply prompt suggestion'
                            )}
                          >
                            {t('chat.composer.promptSuggestion.apply', 'Apply')}
                          </Button>
                        </span>
                      ) : (
                        <span {...stylex.props(promptSuggestionStyles.accept)}>
                          {/* Literal "Tab": the shared binding formatter renders the
                            Mac tab glyph, which is not the word this hint teaches. */}
                          <KbdPrimitive>Tab</KbdPrimitive>
                        </span>
                      )}
                      <span {...stylex.props(promptSuggestionStyles.text)}>
                        {visiblePromptSuggestion}
                      </span>
                    </div>
                  ) : null}
                  {showFocusHint ? (
                    <div
                      {...stylex.props(styles.focusHint, isLanding && styles.focusHintLanding)}
                      data-testid="composer-focus-hint"
                      title={t('chat.composer.focusHint', {
                        defaultValue: 'Press {{shortcut}} to focus',
                        shortcut: formatKeyBinding(focusHintBinding!),
                      })}
                      aria-hidden="true"
                    >
                      <Kbd binding={focusHintBinding!} />
                    </div>
                  ) : null}
                </div>

                {statusMessage ? (
                  <div
                    role={statusTone === 'error' ? 'alert' : 'status'}
                    aria-live={statusTone === 'error' ? 'assertive' : 'polite'}
                    className={statusStyle.className}
                  >
                    <StatusGlyph {...statusMarkStyle} aria-hidden="true" />
                    <span>{statusMessage}</span>
                  </div>
                ) : null}

                {isModal ? (
                  <>
                    {topSelector || footerSelector ? (
                      <div {...stylex.props(modalStyles.pills)}>
                        {topSelector}
                        {footerSelector ? (
                          <div {...stylex.props(modalStyles.face)}>{footerSelector}</div>
                        ) : null}
                      </div>
                    ) : null}
                    <div {...stylex.props(modalStyles.footer)}>
                      <AttachmentAddMenu
                        isMobile={isMobile}
                        disabled={promptDisabled}
                        onAddAttachment={onAttachmentAddClick}
                        attachmentDisabled={attachmentAddDisabled}
                        mcp={mcp}
                        onScheduleSend={onScheduleSend}
                        scheduleDisabledReason={scheduleDisabledReason}
                      />
                      <div {...stylex.props(modalStyles.actions)}>{primaryAction}</div>
                    </div>
                  </>
                ) : (
                  <div
                    {...stylex.props(
                      styles.footer,
                      isSheet
                        ? styles.footerSheet
                        : isLanding
                          ? styles.footerLanding
                          : styles.footerSession
                    )}
                  >
                    {/* Single bottom-left "+" attachment entry (replaces the old
                    image + paperclip icons). Hidden when neither add callback
                    is provided. */}
                    <AttachmentAddMenu
                      isMobile={isMobile}
                      isLanding={isLanding}
                      isSheet={isSheet}
                      disabled={promptDisabled}
                      onAddAttachment={onAttachmentAddClick}
                      attachmentDisabled={attachmentAddDisabled}
                      mcp={mcp}
                      onScheduleSend={onScheduleSend}
                      scheduleDisabledReason={scheduleDisabledReason}
                    />

                    {/* Single row only: long model names must shrink/truncate inside
                    the run-config face rather than wrapping config chips onto a
                    second line (especially on mobile). */}
                    <div {...stylex.props(styles.footerFace)}>{footerSelector}</div>

                    <div {...stylex.props(styles.footerActions)}>
                      {secondaryAction ? (
                        <Button
                          type="button"
                          variant={secondaryAction.variant ?? 'secondary'}
                          size={secondaryButtonSize}
                          onClick={() => {
                            void secondaryAction.onClick();
                          }}
                          disabled={secondaryAction.disabled}
                          className={secondaryAction.className}
                          xstyle={[secondaryButtonStyles, secondaryAction.xstyle]}
                        >
                          {secondaryAction.label}
                        </Button>
                      ) : null}
                      {primaryAction}
                    </div>
                  </div>
                )}
              </div>
            </div>
            {bottomBar ? <div {...stylex.props(styles.bottomBar)}>{bottomBar}</div> : null}
          </div>
        ) : (
          <>
            <CombinedMentionTextarea
              markdownQuotes
              enablePromptShortcuts={shortcutsEnabled}
              id={promptId}
              ref={promptRef}
              mentionSource={mentionSource}
              availableCommands={availableCommands}
              commandsEnabled={commandsEnabled}
              skillAgent={skillAgent}
              currentSessionId={currentSessionId}
              botMentionScope={botMentionScope}
              excludeBotId={excludeBotId}
              value={promptValue}
              {...promptInputProps}
              externalMentions={pastedTextMentions}
              onExternalMentionsChange={handlePastedTextMentionsChange}
              onMentionClick={handleMentionClick}
              getMentionChip={resolveDraftChip}
              onMentionRangesChange={handleMentionRangesChange}
              persistedMentions={persistedMentions}
              draftKey={draftKey}
              mentionActionsRef={composedMentionActionsRef}
              attachmentMentionItems={attachmentMentionItems}
              pinAttachmentsOnRoot={inlineAttachmentsPolicy?.atMenuMode !== 'category-only'}
              onCopy={handlePromptCopy}
              rows={effectivePromptRows}
              enterKeyHint={promptEnterKeyHint}
              placeholder={resolvedPromptPlaceholder}
              containerClassName={mentionContainerClassName}
              className="input-scrollbar"
              appearance="bare"
              focusRing={false}
              xstyle={dialogTextareaStyles}
              data-testid="composer-input"
              data-keyboard-nav="composer"
            />

            {statusMessage ? (
              <div
                role={statusTone === 'error' ? 'alert' : 'status'}
                aria-live={statusTone === 'error' ? 'assertive' : 'polite'}
                className={statusStyle.className}
              >
                <StatusGlyph {...statusMarkStyle} aria-hidden="true" />
                <span>{statusMessage}</span>
              </div>
            ) : null}

            <div {...stylex.props(styles.dialogRow)}>
              <div {...stylex.props(styles.dialogSelectors)}>{footerSelector}</div>

              <div {...stylex.props(styles.dialogActions)}>
                {secondaryAction ? (
                  <Button
                    type="button"
                    variant={secondaryAction.variant ?? 'secondary'}
                    size={secondaryButtonSize}
                    onClick={() => {
                      void secondaryAction.onClick();
                    }}
                    disabled={secondaryAction.disabled}
                    className={secondaryAction.className}
                    xstyle={[secondaryButtonStyles, secondaryAction.xstyle]}
                  >
                    {secondaryAction.label}
                  </Button>
                ) : null}
                {primaryAction}
              </div>
            </div>
          </>
        )}
      </div>
      {(() => {
        const handlePastedTextOpenChange = (open: boolean) => {
          if (!open) {
            pastedTextModalEditCommittedRef.current = false;
            setPreviewPastedTextDraftId(null);
            setPreviewPastedTextEditorValue('');
          }
        };
        const summaryText = previewPastedTextDraft
          ? t('composer.pastedTextSummary', '{{charCount}} chars · {{lineCount}} lines', {
              charCount: numberFormatter.format(
                getPastedTextCharacterCount(previewPastedTextEditorValue)
              ),
              lineCount: numberFormatter.format(
                getPastedTextLineCount(previewPastedTextEditorValue)
              ),
            })
          : '';

        // The pasted text is still composer content, so its editor reads exactly
        // like the prompt: same face, weight, size and leading. `@lody/ui`'s
        // Textarea is a form control (medium weight, control tracking), which is
        // why this is a plain textarea, as the prompt itself is.
        const removeQuoteButton =
          previewIsQuote && previewPastedTextDraft && onPastedTextDraftsChange ? (
            <Button
              type="button"
              variant="ghost"
              size="small"
              onClick={() => {
                if (promptDisabled) return;
                if (
                  internalMentionActionsRef.current?.replaceRange(
                    previewPastedTextDraft.start,
                    previewPastedTextDraft.end,
                    '',
                    { focus: true }
                  )
                ) {
                  handlePastedTextOpenChange(false);
                  return;
                }
                const result = removePastedTextDraft(
                  promptValue,
                  pastedTextDrafts,
                  previewPastedTextDraft.id
                );
                if (!result) return;
                removedQuoteCaret.current = {
                  key: draftKey,
                  value: result.nextValue,
                  position: previewPastedTextDraft.start,
                };
                onPromptChange(result.nextValue);
                onPastedTextDraftsChange(result.nextDrafts);
                handlePastedTextOpenChange(false);
              }}
            >
              {t('composer.removeMessageQuote', 'Remove quote')}
            </Button>
          ) : null;
        const pastedTextEditor = (layout: stylex.StyleXStyles) => (
          <Textarea
            rows={
              previewIsQuote
                ? Math.min(18, Math.max(3, previewPastedTextEditorValue.split('\n').length))
                : undefined
            }
            aria-label={pastedTextEditorLabel}
            value={previewPastedTextEditorValue}
            onChange={handlePastedTextDraftTextChange}
            readOnly={previewIsQuote || !onPastedTextDraftsChange}
            spellCheck={false}
            className={[
              'input-scrollbar',
              stylex.props(styles.pastedEditor, typography.prompt, layout).className,
            ]
              .filter(Boolean)
              .join(' ')}
          />
        );

        if (isMobile) {
          return (
            <Drawer.Root
              side="bottom"
              open={previewPastedTextDraft !== null}
              onOpenChange={handlePastedTextOpenChange}
            >
              <Drawer.Content side="bottom" closeButton={false} xstyle={styles.pastedDrawerContent}>
                {previewPastedTextDraft ? (
                  // Base UI wraps the children in a block box, so the column
                  // that lets the editor fill the sheet has to be ours, with a
                  // definite height for `flex-1` to divide.
                  <div {...stylex.props(styles.pastedDrawer)}>
                    <div {...stylex.props(styles.pastedDrawerGrabber)}>
                      <div {...stylex.props(styles.pastedDrawerHandle)} />
                    </div>
                    {/* The close shares the title's row so it centres on that
                        first line; the summary sits on its own line beneath. */}
                    <div {...stylex.props(styles.pastedDrawerHeader)}>
                      <div {...stylex.props(styles.pastedDrawerTitleRow)}>
                        <Drawer.Title
                          className={
                            stylex.props(styles.pastedTitle, styles.pastedDrawerTitle).className
                          }
                        >
                          {previewIsQuote ? (
                            <Quote {...stylex.props(styles.glyph14, styles.glyphMuted)} />
                          ) : (
                            <ClipboardPaste {...stylex.props(styles.glyph14, styles.glyphMuted)} />
                          )}
                          {pastedTextDialogTitle}
                        </Drawer.Title>
                        {removeQuoteButton}
                        <Drawer.Close
                          render={
                            <Button
                              type="button"
                              variant="ghost"
                              size="small"
                              icon
                              aria-label={t('common.close', 'Close')}
                            />
                          }
                        >
                          <X className={stylex.props(styles.glyph16).className} />
                        </Drawer.Close>
                      </div>
                      <Drawer.Description
                        className={
                          stylex.props(styles.pastedSummary, styles.pastedDrawerSummary).className
                        }
                      >
                        {summaryText}
                      </Drawer.Description>
                    </div>
                    {pastedTextEditor(styles.pastedEditorMobile)}
                  </div>
                ) : null}
              </Drawer.Content>
            </Drawer.Root>
          );
        }

        return (
          <Dialog.Root
            open={previewPastedTextDraft !== null}
            onOpenChange={handlePastedTextOpenChange}
          >
            <Dialog.Content
              closeButton={false}
              width="48rem"
              padding={previewIsQuote ? undefined : 'none'}
              gap={previewIsQuote ? undefined : 'none'}
              xstyle={!previewIsQuote && styles.pastedDialogContent}
            >
              {previewPastedTextDraft ? (
                <>
                  <div {...stylex.props(styles.pastedDialogHeader)}>
                    <Dialog.Title className={stylex.props(styles.pastedTitle).className}>
                      {previewIsQuote ? (
                        <Quote {...stylex.props(styles.glyph14, styles.glyphMuted)} />
                      ) : (
                        <ClipboardPaste {...stylex.props(styles.glyph14, styles.glyphMuted)} />
                      )}
                      {pastedTextDialogTitle}
                    </Dialog.Title>
                    <div {...stylex.props(styles.pastedDialogTitleRow)}>
                      {removeQuoteButton}
                      <Dialog.Description className={stylex.props(styles.pastedSummary).className}>
                        {summaryText}
                      </Dialog.Description>
                      <Dialog.Close aria-label={t('common.close', 'Close')}>
                        <X className={stylex.props(styles.glyph16).className} />
                      </Dialog.Close>
                    </div>
                  </div>
                  <div {...stylex.props(styles.pastedDialogBody)}>
                    {pastedTextEditor(styles.pastedEditorDesktop)}
                  </div>
                </>
              ) : null}
            </Dialog.Content>
          </Dialog.Root>
        );
      })()}
      {previewAttachmentItem ? (
        <Dialog.Root
          open={previewAttachmentItem !== null}
          onOpenChange={(open) => {
            if (!open) setPreviewAttachmentId(null);
          }}
        >
          <Dialog.Content closeButton={false} width="32rem">
            <div {...stylex.props(styles.pastedDialogHeader)}>
              <Dialog.Title className={stylex.props(styles.pastedTitle).className}>
                {previewAttachmentItem.name}
              </Dialog.Title>
              <div {...stylex.props(styles.pastedDialogTitleRow)}>
                {previewAttachmentItem.sizeLabel ? (
                  <Dialog.Description className={stylex.props(styles.pastedSummary).className}>
                    {previewAttachmentItem.sizeLabel}
                  </Dialog.Description>
                ) : null}
                <Dialog.Close aria-label={t('common.close', 'Close')}>
                  <X className={stylex.props(styles.glyph16).className} />
                </Dialog.Close>
              </div>
            </div>
            <div {...stylex.props(styles.attachmentPreviewBody)}>
              {previewAttachmentItem.kind === 'image' && previewAttachmentItem.previewUrl ? (
                <img
                  src={previewAttachmentItem.previewUrl}
                  alt={previewAttachmentItem.name}
                  {...stylex.props(styles.attachmentPreviewImage)}
                />
              ) : (
                <div {...stylex.props(styles.attachmentPreviewFileRow)}>
                  <FileSheet kind={getSessionFileKind(previewAttachmentItem.name)} />
                  <span {...stylex.props(typography.prompt)}>{previewAttachmentItem.name}</span>
                </div>
              )}
            </div>
          </Dialog.Content>
        </Dialog.Root>
      ) : null}
    </>
  );
}
