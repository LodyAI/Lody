import { useCallback, useRef } from 'react';
import { useAtomValue } from 'jotai';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms';
import type { ClipboardEvent, KeyboardEvent, ReactNode, Ref } from 'react';
import { usePostHog } from '@/lib/posthog-context';
import type { Mention as MentionRange } from '@/ui/mention/index';
import type { CombinedMentionTextareaHandle } from '@/components/mentions/combined-mention-textarea';
import type { PersistedMentionRange } from '@/components/mentions/mention-persistence';

import type { SkillMentionAgent } from '@/components/mentions/mention-skill-source';
import type { AcpCommandSummary } from '@lody/shared';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { useSessionMentionDropZone } from '@/hooks/use-session-mention-drag';
import { Button } from '@lody/ui/button';
import {
  ChatComposer,
  type ChatComposerFileItem,
  type ChatComposerImageItem,
} from '@/components/chat/chat-composer';
import type { AttachmentAddMenuMcp } from '@/components/chat/attachment-add-menu';
import type { SlashHubController } from '@/components/mentions/slash-hub-types';
import { ErrorBoundary } from '@/components/error-boundary';
import type { MentionProjectSource } from '@/components/mentions/mention-project-file-source';
import { ArrowUp, CornerDownLeft, Settings } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import type { PastedTextDraft } from '@/lib/pasted-text-draft';
import { getDroppedFileLocalPath, toPathMentionInsertion } from '@/lib/dropped-local-path';
import { isPlainLinkPasteShortcut, readPastedWorkspaceSessionLink } from '@/lib/session-app-url';
import { capturePostHogEvent } from '@/lib/posthog-analytics';
import { MobileChatLandingScreen } from '@/components/mobile/mobile-chat-landing-screen';
import { NoMachineHint, type NoMachineHintVariant } from './no-machine-hint';
import { WebChatLandingScreen } from './web-chat-landing-screen';
import { DialogChatLandingScreen } from './dialog-chat-landing-screen';
import { themeColors } from '../../style/theme-colors.stylex';
import {
  themeFontSize,
  themeFontWeight,
  themeLineHeight,
  themeRadius,
  themeSpace,
} from '../../style/theme-scale.stylex';
import { type ComposerInputElement, getComposerSelection } from '@/ui/mention/composer-input';

const styles = stylex.create({
  /* The hint button. */
  hintButton: {
    display: 'flex',
    width: 'fit-content',
    alignItems: 'center',
    gap: themeSpace[2],
    borderRadius: themeRadius.md,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: themeColors.border,
    backgroundColor: {
      default: 'hsl(var(--background) / 0.7)',
      ':hover': 'hsl(var(--muted) / 0.6)',
    },
    paddingInline: themeSpace[3],
    paddingBlock: themeSpace[1.5],
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    color: themeColors.foreground,
    transitionProperty:
      'color, background-color, border-color, text-decoration-color, fill, stroke',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },

  /* The no-agent-config hint. */
  hint: {
    marginTop: themeSpace[4],
    display: 'flex',
    alignItems: 'flex-start',
    gap: themeSpace[3],
    borderRadius: themeRadius.lg,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 0.6)',
    backgroundColor: 'hsl(var(--background) / 0.6)',
    paddingInline: themeSpace[4],
    paddingBlock: themeSpace[3],
    color: themeColors.mutedForeground,
  },
  hintGlyph: {
    marginTop: '0.5px',
    width: themeSpace[4],
    height: themeSpace[4],
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  hintBody: { display: 'flex', flexGrow: 1, flexDirection: 'column', gap: themeSpace[2] },
  hintActions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: themeSpace[2] },
  hintText: { fontSize: themeFontSize.sm, lineHeight: themeLineHeight.sm },

  /* The composer glyphs. */
  glyph16: { width: themeSpace[4], height: themeSpace[4] },

  /* The composer fallback, when it fails to render. */
  fallback: {
    width: '100%',
    borderRadius: themeRadius.xl,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 0.6)',
    backgroundColor: 'hsl(var(--background) / 0.8)',
    padding: themeSpace[4],
  },
  fallbackTitle: {
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    fontWeight: themeFontWeight.semibold,
    color: themeColors.foreground,
  },
  fallbackDetail: {
    marginTop: themeSpace[1],
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.mutedForeground,
  },
  fallbackPrompt: {
    marginTop: themeSpace[3],
    width: '100%',
    resize: 'none',
    borderRadius: themeRadius.lg,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--input-border) / 0.7)',
    backgroundColor: themeColors.inputField,
    paddingInline: themeSpace[3],
    paddingBlock: themeSpace[2],
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    color: themeColors.inputForeground,
    '::placeholder': { color: themeColors.inputPlaceholder },
    /* The Tailwind `focus-visible:ring-2` this textarea used to carry declared
       a full box-shadow in the utilities layer, which erased the global inset
       focus ring. It painted no ring of its own — the app forces Tailwind rings
       transparent — so the textarea showed NO focus indicator. Keep that: no
       resting shadow, and no focus shadow. */
    boxShadow: { default: null, ':focus-visible': 'none' },
  },
  fallbackStatus: {
    marginTop: themeSpace[2],
    paddingInline: themeSpace[1],
    fontSize: themeFontSize.xs,
    lineHeight: '1.375',
  },
  fallbackStatusMuted: { color: themeColors.mutedForeground },
  fallbackStatusWarning: {
    color: {
      default: 'var(--color-amber-600)',
      ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))':
        'var(--color-amber-400)',
    },
  },
  fallbackStatusError: { color: themeColors.destructive },
  fallbackActions: {
    marginTop: themeSpace[3],
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: themeSpace[2],
  },
  fallbackSelectors: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: themeSpace[1],
  },
  fallbackActionsEnd: {
    marginLeft: 'auto',
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
  },
  retryButton: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.md,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: themeColors.inputBorder,
    paddingInline: themeSpace[3],
    paddingBlock: themeSpace[2],
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    fontWeight: themeFontWeight.medium,
    color: { default: themeColors.foreground, ':hover': themeColors.hoverForeground },
    backgroundColor: { default: themeColors.background, ':hover': themeColors.hover },
  },
  // The Return glyph inside the dialog's submit button: part of the label,
  // one step quieter than the word. An icon, never the ↩ character, which
  // macOS paints as a colour emoji.
  chord: { opacity: 0.6, fontWeight: 400, flexShrink: 0 },
});

export type ChatLandingTone = 'light' | 'dark';

export type ChatLandingHintType = 'no-machine' | 'no-agent-config' | null;

export interface ChatLandingViewProps {
  /** Color tone for the landing page */
  tone: ChatLandingTone;
  /** Whether the view is in mobile mode */
  isMobile?: boolean;
  /**
   * `page` is the new-chat route; `dialog` is the compact layout of a landing
   * embedded in a dialog: hints and composer only, no greeting, ambient boards,
   * page chrome or sidebar session drop target. Ignored on mobile.
   */
  layout?: 'page' | 'dialog';
  /** DOM id of the prompt; an embedded landing needs its own beside the page's. */
  promptId?: string;
  /** Scope root for desktop keyboard navigation (web layout only) — wraps the config
   *  controls + composer so arrow/Esc nav stays out of the sidebar and page chrome. */
  navRootRef?: Ref<HTMLDivElement>;
  /** Mention source for @ / # input enhancement */
  mentionSource?: MentionProjectSource;
  /** Controls which Bots appear in `@` mentions on this landing composer. */
  botMentionScope?: import('@lody/shared').BotMentionScope;
  /** Available slash commands for / mention */
  availableCommands?: AcpCommandSummary[];
  /** Selected ACP provider — filters the `$` skill mention to its skill dirs.
     `machineId` (the selected agent's machine) lets the `$` menu surface that
     machine's global skills in non-local chats. */
  skillAgent?: SkillMentionAgent;
  /** Page title displayed above the composer */
  title: string;
  /** Optional subtle notice rendered above the greeting on narrow or mobile screens. */
  topNotice?: ReactNode;
  /** Current prompt value */
  promptValue: string;
  /** Callback when prompt changes */
  onPromptChange: (value: string) => void;
  /** Callback for prompt keydown events */
  onPromptKeyDown?: (event: KeyboardEvent<ComposerInputElement>) => void;
  /** Callback for prompt paste events */
  onPromptPaste?: (event: ClipboardEvent<ComposerInputElement>) => void;
  /** Callback when files are dropped onto the composer */
  onImageDrop?: (files: File[]) => void;
  /** Placeholder text for the prompt textarea */
  promptPlaceholder?: string;
  compactPlaceholderName?: string | null;
  /** Mobile keyboard action hint for the prompt textarea */
  promptEnterKeyHint?: 'send' | 'enter';
  /** Ref for the prompt textarea */
  promptRef?: Ref<ComposerInputElement>;
  /** Inline pasted text drafts rendered as protected tokens inside the textarea */
  pastedTextDrafts?: PastedTextDraft[];
  /** Callback when pasted text draft ranges change */
  onPastedTextDraftsChange?: (drafts: PastedTextDraft[]) => void;
  onMentionRangesChange?: (ranges: MentionRange[]) => void;
  mentionActionsRef?: Ref<CombinedMentionTextareaHandle>;
  persistedMentions?: readonly PersistedMentionRange[];
  draftKey?: string;
  /** Pending image drafts shown above the textarea */
  imageItems?: ChatComposerImageItem[];
  /** Whether the unified attachment picker should be disabled */
  attachmentAddDisabled?: boolean;
  /** Callback when the unified attachment picker is clicked */
  onAttachmentAddClick?: () => void;
  /** Callback when a pending image is removed */
  onImageRemove?: (id: string) => void;
  /** Callback when retrying a failed image upload */
  onImageRetry?: (id: string) => void;
  /** Pending file (non-image) drafts shown above the textarea */
  fileItems?: ChatComposerFileItem[];
  /** Callback when a pending file is removed */
  onFileRemove?: (id: string) => void;
  /** Callback when retrying a failed file upload */
  onFileRetry?: (id: string) => void;
  /** Per-turn MCP selection, rendered inside the composer's "+" menu. */
  mcp?: AttachmentAddMenuMcp;
  /** Desktop Composer Slash Command Hub controller. */
  slashHub?: SlashHubController;
  /** Selector node displayed above the textarea (e.g., repo, branch) */
  topSelector?: ReactNode;
  /** Selector node displayed inside the input footer (e.g., model, mode) */
  footerSelector?: ReactNode;
  /** Node displayed below the input box (e.g., machine, agent) */
  bottomBar?: ReactNode;
  /** Workspace prompts independent of the desktop composer and its error fallback. */
  homeNotices?: ReactNode;
  /** Persistent notice rendered above the composer (e.g. free-plan limits). */
  composerNotice?: ReactNode;
  /** Wait for the first notices before showing the centred greeting and boards. */
  settling?: boolean;
  /** Inline composer status, used for validation and local context errors. */
  composerStatusMessage?: ReactNode;
  composerStatusTone?: 'error' | 'warning' | 'info';
  /** Context switch (Local Projects / GitHub repositories) shown below the title */
  contextSwitch?: ReactNode;
  /** Shown under the desktop greeting; the mobile landing ignores it. */
  ambient?: ReactNode;
  /** Quiet corner card on the desktop page landing; omitted on mobile and dialogs. */
  cornerAccessory?: ReactNode;
  /** Whether the submit button is disabled */
  submitDisabled?: boolean;
  /** Draft is handed off for durable acceptance but remains restorable on failure. */
  submissionPending?: boolean;
  /** Callback when submit button is clicked */
  onSubmit?: () => void;
  /** Label for submit button when submitting */
  submitLabel?: string;
  /** Label for submit button when idle */
  submittingLabel?: string;
  /**
   * The dialog layout's dismiss action, beside its labelled submit button.
   * Absent: no Cancel button (the panel's own close still dismisses).
   */
  onCancel?: () => void;
  cancelLabel?: string;
  /** Hint type to display around the composer area */
  hintType?: ChatLandingHintType;
  /**
   * Which flavour of the no-machine hint to show. `download-client` (the
   * default) tells web/mobile users to download the desktop client; in the
   * Electron client we instead reassure that the local daemon is still coming
   * up (`daemon-starting`).
   */
  noMachineVariant?: NoMachineHintVariant;
  /** No-machine hint message shown to web/mobile users without a client. */
  hintDownloadClientTitle?: string;
  hintDownloadClientMessage?: string;
  /** Label for the download-client button. */
  hintDownloadClientLabel?: string;
  /** No-machine hint message shown in the Electron client while the daemon boots. */
  hintDaemonStartingTitle?: string;
  hintDaemonStartingMessage?: string;
  /** Label for the report-bug button in the daemon-starting hint. */
  hintReportBugLabel?: string;
  /** Hint message for no agent config */
  hintNoAgentConfigMessage?: string;
  /** Label for set up Lody Agent button */
  hintSetupLodyAgentLabel?: string;
  /** Label for go to settings button */
  hintGoToSettingsLabel?: string;
  /** Discord help message shown in the no-machine hint */
  hintDiscordMessage?: string;
  /** Discord link label */
  hintDiscordLabel?: string;
  /** Callback when the download-client button is clicked */
  onDownloadClient?: () => void;
  /** Callback when the report-bug button (daemon-starting hint) is clicked */
  onReportBug?: () => void;
  /** Callback when set up Lody Agent button is clicked */
  onSetupLodyAgent?: () => void;
  /** Callback when go to agent settings button is clicked */
  onGoToAgentSettings?: () => void;
  /** Callback when mobile drawer open button is clicked */
  onOpenMobileDrawer?: () => void;
  /**
   * Floating top-left action shown only on desktop. Used to expand the left
   * sidebar when it is collapsed; rendered as an absolute overlay so the
   * desktop layout stays header-less.
   */
  leftSidebarExpandSlot?: ReactNode;
  /** Error boundary reset keys */
  resetKeys?: unknown[];
  /** Labels for error boundary fallback */
  errorLabels?: {
    somethingWentWrong?: string;
    composerCrashed?: string;
    tryAgain?: string;
    unavailable?: string;
  };
}

/**
 * Landing-wide drop target for a session dragged out of the sidebar.
 *
 * Owned here rather than in `chat-landing.tsx` because nothing outside this
 * layout needs it: the handle goes straight into the composer it renders, and
 * the drop writes a mention into that composer's draft. Mobile gets the handle
 * but no drop target — touch has no HTML5 drag.
 */
function useSessionMentionDrop(enabled: boolean) {
  const mentionActionsRef = useRef<CombinedMentionTextareaHandle | null>(null);
  const { dropZone, pointerDropRef, overlayActive } = useSessionMentionDropZone({
    enabled,
    onDropSessionId: useCallback((sessionId: string) => {
      mentionActionsRef.current?.insertSessionMention(sessionId);
    }, []),
  });
  return {
    mentionActionsRef,
    dropZone,
    pointerDropRef,
    overlayActive,
  };
}

export function ChatLandingView({
  tone,
  isMobile = false,
  layout = 'page',
  promptId: promptIdProp,
  navRootRef,
  mentionSource,
  botMentionScope = 'none',
  availableCommands,
  skillAgent,
  title,
  promptValue,
  onPromptChange,
  onPromptKeyDown,
  onPromptPaste,
  onImageDrop,
  promptPlaceholder,
  compactPlaceholderName,
  promptEnterKeyHint = 'send',
  promptRef,
  pastedTextDrafts = [],
  onPastedTextDraftsChange,
  onMentionRangesChange,
  mentionActionsRef: forwardedMentionActionsRef,
  persistedMentions,
  draftKey,
  imageItems = [],
  attachmentAddDisabled = false,
  onAttachmentAddClick,
  onImageRemove,
  onImageRetry,
  fileItems = [],
  onFileRemove,
  onFileRetry,
  mcp,
  slashHub,
  topSelector,
  footerSelector,
  bottomBar,
  homeNotices,
  composerNotice,
  settling = false,
  composerStatusMessage,
  composerStatusTone = 'info',
  contextSwitch,
  topNotice,
  ambient,
  cornerAccessory,
  submitDisabled = false,
  submissionPending = false,
  onSubmit,
  submitLabel = 'Send',
  submittingLabel = 'Sending...',
  onCancel,
  cancelLabel = 'Cancel',
  hintType = null,
  noMachineVariant = 'download-client',
  hintDownloadClientTitle = "Nothing's plugged in yet",
  hintDownloadClientMessage = 'Your agents run on the desktop client. Install and open it, and your machine will show up here.',
  hintDownloadClientLabel = 'Download the client',
  hintDaemonStartingTitle = 'Plugging in…',
  hintDaemonStartingMessage = "The local daemon doesn't seem to have finished starting yet. If you run into trouble, report a bug and we'll take a look.",
  hintReportBugLabel = 'Report a Bug',
  hintNoAgentConfigMessage = 'No agent configured. Go to settings to create one:',
  hintSetupLodyAgentLabel = 'Set up Lody Agent',
  hintGoToSettingsLabel = 'Go to Settings',
  hintDiscordMessage = 'Have questions? Join our Discord community for help.',
  hintDiscordLabel = 'Discord',
  onDownloadClient,
  onReportBug,
  onSetupLodyAgent,
  onGoToAgentSettings,
  onOpenMobileDrawer,
  leftSidebarExpandSlot,
  resetKeys = [],
  errorLabels = {},
}: ChatLandingViewProps) {
  const postHog = usePostHog();
  const isDialogLayout = !isMobile && layout === 'dialog';
  const promptId = promptIdProp ?? (isMobile ? 'chat-prompt-mobile' : 'chat-prompt');
  // A dialog's backdrop covers the sidebar, so no session can be dragged in.
  const { mentionActionsRef, dropZone, pointerDropRef, overlayActive } = useSessionMentionDrop(
    !isMobile && !submissionPending && !isDialogLayout
  );
  const composedMentionActionsRef = useCallback(
    (handle: CombinedMentionTextareaHandle | null) => {
      mentionActionsRef.current = handle;
      if (!forwardedMentionActionsRef) return;
      if (typeof forwardedMentionActionsRef === 'function') {
        forwardedMentionActionsRef(handle);
      } else {
        (forwardedMentionActionsRef as { current: CombinedMentionTextareaHandle | null }).current =
          handle;
      }
    },
    [forwardedMentionActionsRef, mentionActionsRef]
  );
  // A folder is not an attachment — it becomes a `@path` mention, through the
  // same handle the session drop uses, so it lands in this composer's draft.
  const handleDirectoryDrop = useCallback(
    (directories: File[]) => {
      const insertions = directories.flatMap((directory) => {
        const localPath = getDroppedFileLocalPath(directory);
        return localPath ? [toPathMentionInsertion(localPath, 'dir')] : [];
      });
      mentionActionsRef.current?.insertPathMentions(insertions);
    },
    [mentionActionsRef]
  );
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const handlePromptPasteWithSessionUrl = useCallback(
    (event: ClipboardEvent<ComposerInputElement>) => {
      const text = event.clipboardData.getData('text/plain');
      // Cmd/Ctrl+Shift+V keeps a conversation URL as a plain link.
      const sessionUrl = text
        ? readPastedWorkspaceSessionLink(text, { workspaceId, workspaceSlug })
        : null;
      if (sessionUrl) {
        if (isPlainLinkPasteShortcut(event)) {
          capturePostHogEvent(postHog, 'mention/session_link_pasted', {
            converted: false,
            surface: 'chat_landing',
          });
        } else {
          const target = event.currentTarget;
          const { start: at, end: replaceEnd } = getComposerSelection(target);
          if (
            mentionActionsRef.current?.insertSessionMention(sessionUrl.sessionId, {
              at,
              replaceEnd,
            })
          ) {
            capturePostHogEvent(postHog, 'mention/session_link_pasted', {
              converted: true,
              surface: 'chat_landing',
            });
            event.preventDefault();
            return;
          }
        }
      }
      onPromptPaste?.(event);
    },
    [mentionActionsRef, onPromptPaste, postHog, workspaceId, workspaceSlug]
  );

  const {
    somethingWentWrong = 'Something went wrong',
    composerCrashed = 'The chat composer failed to render. Your draft is preserved below.',
    tryAgain = 'Try again',
  } = errorLabels;

  // `group` stays a plain class: the hint button is the group anchor.
  const hintButtonClassName = ['group', stylex.props(styles.hintButton).className]
    .filter(Boolean)
    .join(' ');

  // No-agent-config hint shown in scrollable area (not as overlay)
  const agentConfigHintNode =
    hintType === 'no-agent-config' ? (
      <div {...stylex.props(styles.hint)}>
        <Settings {...stylex.props(styles.hintGlyph)} />
        <div {...stylex.props(styles.hintBody)}>
          <p {...stylex.props(styles.hintText)}>{hintNoAgentConfigMessage}</p>
          <div {...stylex.props(styles.hintActions)}>
            {onSetupLodyAgent ? (
              <button type="button" onClick={onSetupLodyAgent} className={hintButtonClassName}>
                <span>{hintSetupLodyAgentLabel}</span>
              </button>
            ) : null}
            <button type="button" onClick={onGoToAgentSettings} className={hintButtonClassName}>
              <span>{hintGoToSettingsLabel}</span>
            </button>
          </div>
        </div>
      </div>
    ) : null;

  // No-machine hint shown below composer (does not block input). Its copy and
  // primary action depend on where the app is running: web/mobile users need to
  // download the desktop client, while the Electron client already bundles the
  // daemon and just needs a moment for it to finish starting.
  const isDaemonStartingHint = noMachineVariant === 'daemon-starting';
  const noMachineHintNode =
    hintType === 'no-machine' ? (
      <NoMachineHint
        variant={noMachineVariant}
        title={isDaemonStartingHint ? hintDaemonStartingTitle : hintDownloadClientTitle}
        message={isDaemonStartingHint ? hintDaemonStartingMessage : hintDownloadClientMessage}
        downloadLabel={hintDownloadClientLabel}
        reportBugLabel={hintReportBugLabel}
        discordMessage={hintDiscordMessage}
        discordLabel={hintDiscordLabel}
        onDownloadClient={onDownloadClient}
        onReportBug={onReportBug}
      />
    ) : null;

  const primaryActionNode = (
    <ErrorBoundary name="ChatLandingPrimaryAction" variant="inline" resetKeys={resetKeys}>
      <Button
        type="button"
        variant="primary"
        size="medium"
        shape="pill"
        icon
        data-testid="composer-send"
        onClick={onSubmit}
        disabled={submitDisabled}
        aria-label={submissionPending ? submittingLabel : submitLabel}
      >
        {submissionPending ? (
          <Spinner diameter="calc(var(--spacing) * 4)" />
        ) : (
          <ArrowUp {...stylex.props(styles.glyph16)} />
        )}
      </Button>
    </ErrorBoundary>
  );

  const composerStatusStyle = stylex.props(
    styles.fallbackStatus,
    composerStatusTone === 'warning'
      ? styles.fallbackStatusWarning
      : composerStatusTone === 'error'
        ? styles.fallbackStatusError
        : styles.fallbackStatusMuted
  );

  // A create dialog states its action in words, with the chord that sends it.
  // Enter sends too (the prompt's own keydown); the chord is what a person
  // who has learned to press it for a newline-friendly editor expects.
  const dialogActionsNode = (
    <ErrorBoundary name="ChatLandingPrimaryAction" variant="inline" resetKeys={resetKeys}>
      {onCancel ? (
        <Button
          type="button"
          variant="ghost"
          size="small"
          data-testid="composer-cancel"
          onClick={onCancel}
          disabled={submissionPending}
        >
          {cancelLabel}
        </Button>
      ) : null}
      <Button
        type="button"
        variant="primary"
        size="small"
        data-testid="composer-send"
        onClick={onSubmit}
        disabled={submitDisabled}
        aria-label={submissionPending ? submittingLabel : submitLabel}
      >
        {submissionPending ? <Spinner diameter="calc(var(--spacing) * 3.5)" /> : null}
        <span>{submitLabel}</span>
        {/* Return sends, as in the new-conversation composer. */}
        <CornerDownLeft size={14} strokeWidth={2} aria-hidden {...stylex.props(styles.chord)} />
      </Button>
    </ErrorBoundary>
  );

  const fallbackRender = ({ resetErrorBoundary }: { resetErrorBoundary: () => void }) => (
    <div {...stylex.props(styles.fallback)}>
      <div {...stylex.props(styles.fallbackTitle)}>{somethingWentWrong}</div>
      <div {...stylex.props(styles.fallbackDetail)}>{composerCrashed}</div>
      <textarea
        id={promptId}
        data-keyboard-nav="composer"
        ref={promptRef as Ref<HTMLTextAreaElement>}
        value={submissionPending ? '' : promptValue}
        onChange={(event) => onPromptChange(event.target.value)}
        onKeyDown={onPromptKeyDown}
        onPaste={handlePromptPasteWithSessionUrl}
        rows={isMobile ? 3 : 4}
        enterKeyHint={promptEnterKeyHint}
        placeholder={promptPlaceholder}
        disabled={submissionPending}
        // `input-scrollbar` is the global scrollbar class of the app.
        className={['input-scrollbar', stylex.props(styles.fallbackPrompt).className]
          .filter(Boolean)
          .join(' ')}
      />
      {composerStatusMessage ? (
        <div
          role={composerStatusTone === 'error' ? 'alert' : 'status'}
          aria-live={composerStatusTone === 'error' ? 'assertive' : 'polite'}
          className={composerStatusStyle.className}
          style={composerStatusStyle.style}
        >
          {composerStatusMessage}
        </div>
      ) : null}
      <div {...stylex.props(styles.fallbackActions)}>
        <div {...stylex.props(styles.fallbackSelectors)}>{footerSelector}</div>
        <div {...stylex.props(styles.fallbackActionsEnd)}>
          {primaryActionNode}
          <button type="button" {...stylex.props(styles.retryButton)} onClick={resetErrorBoundary}>
            {tryAgain}
          </button>
        </div>
      </div>
    </div>
  );

  const composerNode = (
    <ErrorBoundary
      name="ChatLandingComposer"
      variant="section"
      resetKeys={resetKeys}
      fallbackRender={fallbackRender}
    >
      {composerNotice}
      <ChatComposer
        tone={tone}
        variant={isMobile ? 'landing' : isDialogLayout ? 'modal' : 'session'}
        mentionSource={mentionSource}
        botMentionScope={botMentionScope}
        availableCommands={availableCommands}
        skillAgent={skillAgent}
        promptId={promptId}
        promptRef={promptRef}
        promptValue={submissionPending ? '' : promptValue}
        onPromptChange={onPromptChange}
        onPromptKeyDown={onPromptKeyDown}
        onPromptPaste={handlePromptPasteWithSessionUrl}
        onImageDrop={submissionPending ? undefined : onImageDrop}
        onDirectoryDrop={submissionPending ? undefined : handleDirectoryDrop}
        imageDropDisabled={submissionPending}
        promptPlaceholder={promptPlaceholder}
        compactPlaceholderName={compactPlaceholderName}
        promptDisabled={submissionPending}
        promptRows={2}
        promptEnterKeyHint={promptEnterKeyHint}
        pastedTextDrafts={submissionPending ? [] : pastedTextDrafts}
        onPastedTextDraftsChange={submissionPending ? undefined : onPastedTextDraftsChange}
        onMentionRangesChange={submissionPending ? undefined : onMentionRangesChange}
        mentionActionsRef={composedMentionActionsRef}
        persistedMentions={persistedMentions}
        draftKey={draftKey}
        imageItems={submissionPending ? [] : imageItems}
        attachmentAddDisabled={submissionPending || attachmentAddDisabled}
        onAttachmentAddClick={onAttachmentAddClick}
        onImageRemove={submissionPending ? undefined : onImageRemove}
        onImageRetry={submissionPending ? undefined : onImageRetry}
        fileItems={submissionPending ? [] : fileItems}
        onFileRemove={submissionPending ? undefined : onFileRemove}
        onFileRetry={submissionPending ? undefined : onFileRetry}
        mcp={mcp}
        slashHub={isMobile ? undefined : slashHub}
        commandsEnabled={!isDialogLayout}
        topSelector={topSelector}
        footerSelector={footerSelector}
        bottomBar={bottomBar}
        statusMessage={composerStatusMessage}
        statusTone={composerStatusTone}
        primaryAction={isDialogLayout ? dialogActionsNode : primaryActionNode}
        autoResize
        maxRows={isMobile ? 10 : isDialogLayout ? 14 : 11}
      />
    </ErrorBoundary>
  );

  if (isMobile) {
    return (
      <MobileChatLandingScreen
        title={title}
        topNotice={topNotice}
        contextSwitch={contextSwitch}
        composer={composerNode}
        noMachineHint={noMachineHintNode}
        agentConfigHint={agentConfigHintNode}
        onOpenMobileDrawer={onOpenMobileDrawer}
      />
    );
  }

  if (isDialogLayout) {
    return (
      <DialogChatLandingScreen
        navRootRef={navRootRef}
        composer={composerNode}
        noMachineHint={noMachineHintNode}
        agentConfigHint={agentConfigHintNode}
      />
    );
  }

  return (
    <WebChatLandingScreen
      title={title}
      topNotice={topNotice}
      dropActive={overlayActive}
      dropKind="session-mention"
      dropHandlers={dropZone.handlers}
      dropRef={pointerDropRef}
      navRootRef={navRootRef}
      contextSwitch={contextSwitch}
      ambient={
        ambient == null ? null : (
          // The boards are optional; a failure there must never take the composer with it.
          <ErrorBoundary name="ChatLandingAmbient" variant="inline">
            {ambient}
          </ErrorBoundary>
        )
      }
      cornerAccessory={
        cornerAccessory == null ? null : (
          <ErrorBoundary name="ChatLandingStarCard" variant="inline">
            {cornerAccessory}
          </ErrorBoundary>
        )
      }
      homeNotices={homeNotices}
      composer={composerNode}
      noMachineHint={noMachineHintNode}
      agentConfigHint={agentConfigHintNode}
      leftSidebarExpandSlot={leftSidebarExpandSlot}
      settling={settling}
    />
  );
}
