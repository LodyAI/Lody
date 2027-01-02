import { cn } from '@lody/views/lib/cn';
import * as stylex from '@stylexjs/stylex';
import { control } from '@lody/ui/tokens/scales.stylex';
import { useMentionFileSearch } from './file-search/use-file-search';
import { createShortcutDependencyResolver } from './mention-prompt-shortcut-source';
import { useShortcutMentionSource } from './use-shortcut-mention-source';
import { shortcutComposerScope } from './shortcut-composer-state';
import * as React from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useWorkspaceCatalog } from '@/hooks/use-workspace-catalog';
import {
  type MentionFileSourceKind,
  type MentionSurface,
} from '@/components/mentions/mention-analytics';
import {
  buildItemSuggestions,
  IssuePrMentionHydrator,
  IssuePrMentionTitleHint,
  useKnownIssuePrItems,
} from '@/components/mentions/issue-pr-hash-mention';
import { hydrateFileMentionsFromText } from '@/components/mentions/file-at-mention';
import {
  buildSessionMentionInsertion,
  filterSessionMentionItemsByProject,
  getMentionSourceProjectKey,
  hydrateSessionMentionsFromText,
  resolveSessionMentionIds,
  useSessionMentionItems,
  type SessionMentionItem,
  type SessionMentionProjectKey,
  type SessionMentionProjectScope,
} from '@/components/mentions/mention-session-source';
import {
  hydrateAgentRoleMentionsFromText,
  useAgentRoleMentionItems,
  type AgentRoleMentionItem,
} from '@/components/mentions/mention-agent-role-source';
import {
  hydrateBotMentionsFromText,
  useBotMentionItems,
  type BotMentionItem,
} from '@/components/mentions/mention-bot-source';
import { applyAgentRoleEmojiChip } from '@/components/mentions/mention-chips';
import {
  buildAttachmentMentionInsertRequests,
  getAttachmentMentionRemovalSpans,
  type ComposerAttachmentMentionItem,
} from '@/components/mentions/mention-attachment-source';
import { toPathMentionInsertion, type PathMentionInsertion } from '@/lib/dropped-local-path';
import { useMentionHydration } from '@/components/mentions/mention-hydration';
import {
  sanitizeMentionRanges,
  type PersistedMentionRange,
} from '@/components/mentions/mention-persistence';
import { MentionTwoLevelMenu } from '@/components/mentions/mention-two-level-menu';
import {
  isCommandMenuTrigger,
  toFileCandidate,
  MENTION_TRIGGER,
  useMentionCategories,
  type MentionCategorySources,
} from '@/components/mentions/mention-registry';
import {
  buildLazyDirectoryToken,
  type MentionFileDataState,
  type MentionProjectSource,
  useMentionProjectFiles,
} from '@/components/mentions/mention-project-file-source';
import {
  SKILL_MENTION_TRIGGER,
  SKILL_MENTION_TRIGGER_ALIASES,
  SkillMentionHydrator,
  getAllowedSkillMentionDirs,
  hasProjectSkillSource,
  preparePastedSkillMentions,
  type SkillMentionAgent,
  type SkillMentionItem,
  useMentionProjectSkills,
} from '@/components/mentions/mention-skill-source';
import { getAgentRoleEmoji, type AcpCommandSummary, type MachineId } from '@lody/shared';
import { Mention, MentionInput, MentionLabel, useMentionContext } from '@/ui/mention';
import type {
  Mention as MentionRange,
  MentionChipResolver,
  PreparedMention,
} from '@/ui/mention/index';
import { Textarea, type TextareaProps } from '@lody/ui/textarea';
import { isPlainLinkPasteShortcut } from '@/lib/session-app-url';
import {
  getComposerSelection,
  getComposerText,
  isComposerComposing,
  type ComposerInputElement,
} from '@/ui/mention/composer-input';
import { parseMentionNamespaceSearch } from '@/ui/mention/mention-trigger';
import { getCommandKeybindings, useCommand } from '@/lib/commands';
import type { PromptShortcutScope } from '@lody/shared/prompt-shortcuts';
import { shortcutTemplateCategories } from './mention-shortcut-template';
import {
  DesktopSlashCommandHub,
  type DesktopSlashCommandHubHandle,
} from './desktop-slash-command-hub';
import type { SlashHubController, SlashHubRoleItem } from './slash-hub-types';

/**
 * Whether a lazy source has nothing to show yet. `idle` is "nobody has asked",
 * and rendering the category is exactly what asks — so an unasked source reads
 * as loading, never as "No results".
 */
function isLazySourceLoading(status: string, hasData: boolean) {
  return (status === 'loading' || status === 'idle') && !hasData;
}

/**
 * Builds the mention registry from the composer's already-fetched data and
 * renders the single `@` menu.
 */
function TwoLevelMentionMenu({
  fileData,
  fileSourceKind,
  enableFileMentions,
  onLazyDirectoryOpen,
  onFilesActivate,
  searchRemoteFiles,
  enableIssueMentions,
  repoFullName,
  issuePrData,
  enableSkillMentions,
  skillItems,
  skillState,
  allowedSkillDirs,
  enableCommandMentions,
  availableCommands,
  enableSessionMentions,
  sessionItems,
  sessionProjectKey,
  commandsEnabled,
  enableAgentRoleMentions,
  agentRoleItems,
  enableBotMentions,
  botItems,
  attachmentItems,
  pinAttachmentsOnRoot,
  surface,
  templateScope,
  promptShortcutSource,
  menuSide,
  menuAnchor,
  menuMobileDocked,
  mobilePanelPlacement,
}: {
  fileData: MentionFileDataState;
  fileSourceKind: MentionFileSourceKind;
  enableFileMentions: boolean;
  onLazyDirectoryOpen?: (directoryId: string) => void;
  /** Starts the file index; the composer keeps it off until something asks. */
  onFilesActivate: () => void;
  /** Present when the host searches files: called with each typed file term. */
  searchRemoteFiles?: (term: string) => void;
  enableIssueMentions: boolean;
  repoFullName?: string;
  issuePrData: ReturnType<typeof useKnownIssuePrItems>['issuePrData'];
  enableSkillMentions: boolean;
  skillItems: SkillMentionItem[];
  skillState: { status: string; error?: string };
  allowedSkillDirs: ReadonlySet<string> | null;
  enableCommandMentions: boolean;
  availableCommands?: AcpCommandSummary[];
  enableSessionMentions: boolean;
  sessionItems: SessionMentionItem[];
  sessionProjectKey: SessionMentionProjectKey;
  commandsEnabled: boolean;
  enableAgentRoleMentions: boolean;
  agentRoleItems: readonly AgentRoleMentionItem[];
  enableBotMentions: boolean;
  botItems: readonly BotMentionItem[];
  attachmentItems?: readonly ComposerAttachmentMentionItem[];
  pinAttachmentsOnRoot?: boolean;
  surface: MentionSurface;
  mobilePanelPlacement?: 'above-composer' | 'bottom';
  templateScope?: PromptShortcutScope;
  promptShortcutSource?: MentionCategorySources['promptShortcut'];
  menuSide?: 'top' | 'bottom';
  /** `caret` follows the insertion point; `composer` fixes the menu to the
   *  nearest `[data-mention-frame]`. Defaults to `caret`. */
  menuAnchor?: 'caret' | 'composer';
  /** Keep the <640px docked panel. False keeps the floating caret popover on
   *  mobile — for an editor mid-conversation where there is no bottom composer
   *  to dock above. */
  menuMobileDocked?: boolean;
}) {
  const context = useMentionContext('TwoLevelMentionMenu');
  const { t } = useTranslation();
  const active = context.open;
  const [sessionProjectScope, setSessionProjectScope] =
    React.useState<SessionMentionProjectScope>('current');

  React.useEffect(() => {
    if (!active) setSessionProjectScope('current');
  }, [active]);

  const toggleSessionProjectScope = React.useCallback(() => {
    setSessionProjectScope((scope) => (scope === 'current' ? 'all' : 'current'));
  }, []);
  const sessionMenuOpen =
    active &&
    context.trigger === '@' &&
    parseMentionNamespaceSearch(context.filterStore.search)?.namespace === 'session';
  useCommand(
    {
      id: 'mention.toggleSessionProjectScope',
      titleKey: 'commands.mention.toggleSessionProjectScope',
      title: 'Toggle Session Mention Project Scope',
      category: 'Editor',
      keybindings: getCommandKeybindings('mention.toggleSessionProjectScope'),
      allowInTextInput: true,
      when: () => sessionMenuOpen,
      run: toggleSessionProjectScope,
    },
    enableSessionMentions && active && commandsEnabled
  );

  const issuePrSuggestions = React.useMemo(
    () =>
      enableIssueMentions && issuePrData.entry ? buildItemSuggestions(issuePrData.entry.items) : [],
    [enableIssueMentions, issuePrData.entry]
  );
  const fileSource = React.useMemo<NonNullable<MentionCategorySources['file']>>(
    () => ({
      enabled: enableFileMentions,
      status:
        fileData.status === 'error'
          ? 'error'
          : fileData.status === 'loading' && !fileData.entry
            ? 'loading'
            : 'ready',
      message:
        fileData.status === 'error'
          ? (fileData.error ?? t('mention.file.loadError', 'Failed to load files.'))
          : undefined,
      notice: fileData.entry?.truncated
        ? fileSourceKind === 'github'
          ? t(
              'mention.file.truncatedGithub',
              'Repo is very large; GitHub returned a truncated file list.'
            )
          : t(
              'mention.file.truncatedLocal',
              'Project is very large; local file list was truncated.'
            )
        : undefined,
      onActivate: onFilesActivate,
      // Attach worker results after resolving the registered namespaces.
      getCandidates: () => [],
    }),
    [enableFileMentions, fileData, fileSourceKind, onFilesActivate, t]
  );

  // `refresh` is async, but `onActivate` is fire-and-forget (`() => void`).
  // Wrap once so the promise is explicitly discarded while keeping a stable
  // identity — the source memo lists it as a dependency.
  const refreshIssuePr = issuePrData.refresh;
  const activateIssuePr = React.useCallback(() => {
    void refreshIssuePr();
  }, [refreshIssuePr]);

  const issuePrSource = React.useMemo<NonNullable<MentionCategorySources['issuePr']>>(
    () => ({
      enabled: enableIssueMentions,
      status:
        issuePrData.status === 'error'
          ? 'error'
          : isLazySourceLoading(issuePrData.status, Boolean(issuePrData.entry))
            ? 'loading'
            : 'ready',
      message: !repoFullName
        ? t('mention.issuePr.selectRepo', 'Select a repo to mention issues/PRs.')
        : issuePrData.status === 'error'
          ? (issuePrData.error ?? t('mention.issuePr.loadError', 'Failed to load issues and PRs.'))
          : undefined,
      onActivate: activateIssuePr,
      suggestions: issuePrSuggestions,
    }),
    [activateIssuePr, enableIssueMentions, issuePrData, issuePrSuggestions, repoFullName, t]
  );

  const skillSource = React.useMemo<NonNullable<MentionCategorySources['skill']>>(
    () => ({
      enabled: enableSkillMentions,
      status:
        skillState.status === 'error' && skillItems.length === 0
          ? 'error'
          : isLazySourceLoading(skillState.status, skillItems.length > 0)
            ? 'loading'
            : 'ready',
      message:
        skillState.status === 'error' && skillItems.length === 0
          ? (skillState.error ??
            t('workspace.projects.skills.mention.error', 'Failed to load skills.'))
          : undefined,
      items: skillItems,
      allowedDirs: allowedSkillDirs,
    }),
    [allowedSkillDirs, enableSkillMentions, skillItems, skillState, t]
  );

  const visibleSessionItems = React.useMemo(
    () => filterSessionMentionItemsByProject(sessionItems, sessionProjectKey, sessionProjectScope),
    [sessionItems, sessionProjectKey, sessionProjectScope]
  );
  const currentSessionScopeLabel =
    sessionProjectKey === 'chat'
      ? t('mention.session.scope.none', 'No project')
      : t('mention.session.scope.current', 'Current project');
  const sessionSource = React.useMemo<MentionCategorySources['session']>(
    () => ({
      enabled: enableSessionMentions,
      items: visibleSessionItems,
      header: {
        ariaLabel: t('mention.session.scope.label', 'Session project scope'),
        options: [
          {
            label: currentSessionScopeLabel,
            selected: sessionProjectScope === 'current',
            onSelect: () => setSessionProjectScope('current'),
          },
          {
            label: t('mention.session.scope.all', 'All projects'),
            selected: sessionProjectScope === 'all',
            onSelect: () => setSessionProjectScope('all'),
          },
        ],
      },
      emptyState:
        sessionProjectScope === 'current' && visibleSessionItems.length === 0
          ? {
              message:
                sessionProjectKey === 'chat'
                  ? t(
                      'mention.session.empty.none',
                      'There are no other sessions without a project.'
                    )
                  : t(
                      'mention.session.empty.current',
                      'There are no other sessions in the current project.'
                    ),
              action: {
                label: t('mention.session.scope.viewAll', 'View all projects'),
                ariaLabel: t(
                  'mention.session.scope.showAllAria',
                  'Show sessions from all projects'
                ),
                onAction: toggleSessionProjectScope,
              },
            }
          : undefined,
    }),
    [
      currentSessionScopeLabel,
      enableSessionMentions,
      sessionProjectKey,
      sessionProjectScope,
      t,
      toggleSessionProjectScope,
      visibleSessionItems,
    ]
  );

  const agentRoleSource = React.useMemo<NonNullable<MentionCategorySources['agentRole']>>(
    () => ({ enabled: enableAgentRoleMentions, items: agentRoleItems }),
    [agentRoleItems, enableAgentRoleMentions]
  );

  const botSource = React.useMemo<NonNullable<MentionCategorySources['bot']>>(
    () => ({ enabled: enableBotMentions, items: botItems }),
    [botItems, enableBotMentions]
  );

  const referencedAttachmentIds = React.useMemo(
    () =>
      new Set(
        context.mentions
          .filter((mention) => mention.kind === 'attachment')
          .map((mention) => mention.value)
      ),
    [context.mentions]
  );
  const attachmentSource = React.useMemo<MentionCategorySources['attachment']>(
    () =>
      attachmentItems && attachmentItems.length > 0
        ? {
            enabled: true,
            items: attachmentItems,
            referencedIds: referencedAttachmentIds,
            pinOnRoot: pinAttachmentsOnRoot,
          }
        : undefined,
    [attachmentItems, pinAttachmentsOnRoot, referencedAttachmentIds]
  );

  const commandSource = React.useMemo<MentionCategorySources['command']>(
    () => ({ enabled: enableCommandMentions, commands: availableCommands ?? [] }),
    [availableCommands, enableCommandMentions]
  );

  const baseCategories = useMentionCategories(
    React.useMemo(
      () => ({
        attachment: templateScope ? undefined : attachmentSource,
        file: templateScope ? { ...fileSource, enabled: true } : fileSource,
        issuePr: templateScope ? { ...issuePrSource, enabled: true } : issuePrSource,
        skill: templateScope ? { ...skillSource, enabled: true } : skillSource,
        session: sessionSource,
        agentRole: templateScope ? { ...agentRoleSource, enabled: true } : agentRoleSource,
        bot: templateScope ? undefined : botSource,
        command:
          isCommandMenuTrigger(context.trigger) && !/^[/、]\S*$/.test(context.inputValue)
            ? undefined
            : commandSource,
        promptShortcut: templateScope ? undefined : promptShortcutSource,
      }),
      [
        attachmentSource,
        agentRoleSource,
        botSource,
        context.trigger,
        context.inputValue,
        promptShortcutSource,
        commandSource,
        fileSource,
        issuePrSource,
        sessionSource,
        skillSource,
        templateScope,
      ]
    )
  );
  const namespacedSearch = parseMentionNamespaceSearch(context.filterStore.search);
  const scopedCategory = namespacedSearch
    ? baseCategories.find((category) => category.namespace === namespacedSearch.namespace)
    : undefined;
  const fileTerm =
    active && context.trigger === '@' && enableFileMentions
      ? scopedCategory
        ? scopedCategory.id === 'file'
          ? namespacedSearch!.term
          : null
        : context.filterStore.search || null
      : null;
  React.useEffect(() => {
    if (fileTerm !== null) searchRemoteFiles?.(fileTerm);
  }, [fileTerm, searchRemoteFiles]);
  const fileSearch = useMentionFileSearch(fileData.entry, fileTerm, {
    keepAlive: active && enableFileMentions,
  });
  const searchedCategories = React.useMemo(
    () =>
      baseCategories.map((category) => {
        if (category.id !== 'file') return category;
        return {
          ...category,
          status:
            category.status === 'error' || category.status === 'loading'
              ? category.status
              : fileSearch.status,
          message:
            category.message ??
            (fileSearch.status === 'error'
              ? t('mention.file.loadError', 'Failed to load files.')
              : undefined),
          getCandidates: (term: string, limit?: number) =>
            term === fileTerm ? fileSearch.items.slice(0, limit).map(toFileCandidate) : [],
        };
      }),
    [baseCategories, fileSearch.items, fileSearch.status, fileTerm, t]
  );
  const categories = React.useMemo(
    () =>
      templateScope
        ? shortcutTemplateCategories({
            categories: searchedCategories,
            scope: templateScope,
            skills: skillItems,
            allowedDirs: allowedSkillDirs,
            disabledReason: (missing) =>
              missing.length === 0
                ? t(
                    'settings.promptShortcuts.mentionScope',
                    'Not available for the scope set in “Applies to”.'
                  )
                : t('settings.promptShortcuts.mentionScopeMissing', {
                    defaultValue: 'Set {{axes}} in “Applies to” first.',
                    axes: missing
                      .map((axis) =>
                        axis === 'project'
                          ? t('settings.promptShortcuts.project', 'Project')
                          : axis === 'machineId'
                            ? t('settings.promptShortcuts.machine', 'Machine')
                            : t('settings.promptShortcuts.agent', 'Agent')
                      )
                      .join(' + '),
                  }),
          })
        : searchedCategories,
    [templateScope, searchedCategories, skillItems, allowedSkillDirs, t]
  );

  // Ask the provider to list a directory the user has drilled into but that was
  // never expanded, so the second level fills in instead of showing nothing.
  const requestedLazyDirectoriesRef = React.useRef<Set<string>>(new Set());
  const lazyDirectoryIdByToken = React.useMemo(() => {
    const ids = new Map<string, string>();
    for (const entry of fileData.entry?.lazyDirectories ?? []) {
      const token = buildLazyDirectoryToken(entry.path);
      if (token) ids.set(token, entry.directoryId);
    }
    return ids;
  }, [fileData.entry]);
  const search = context.filterStore.search;
  React.useEffect(() => {
    if (!active || !onLazyDirectoryOpen) return;
    const directoryId = lazyDirectoryIdByToken.get(search.trim());
    if (!directoryId || requestedLazyDirectoriesRef.current.has(directoryId)) return;
    requestedLazyDirectoriesRef.current.add(directoryId);
    onLazyDirectoryOpen(directoryId);
  }, [active, lazyDirectoryIdByToken, onLazyDirectoryOpen, search]);

  return (
    <MentionTwoLevelMenu
      categories={categories}
      surface={surface}
      menuSide={menuSide}
      anchor={menuAnchor}
      mobileDocked={menuMobileDocked}
      mobilePanelPlacement={mobilePanelPlacement}
    />
  );
}

function FileMentionHydrator({
  text,
  getKnownPaths,
  enabled,
}: {
  text: string;
  /** Lazy: building the token set walks the whole file index, and hydration
   *  bails out on an empty/edited draft before it ever needs one. */
  getKnownPaths: () => Set<string>;
  enabled: boolean;
}) {
  const hydrate = React.useCallback(
    (value: string) => {
      const knownPaths = getKnownPaths();
      return knownPaths.size === 0 ? null : hydrateFileMentionsFromText(value, knownPaths);
    },
    [getKnownPaths]
  );
  useMentionHydration('FileMentionHydrator', { text, enabled, hydrate });

  return null;
}

/**
 * Restores the ranges stored with the draft.
 *
 * Runs through the same hydrate-the-initial-text-once contract as the token
 * scanners, which is the point: it inherits their guards — only against the
 * text the offsets were measured for, never while the menu is mid-commit — and
 * it composes with them, so a draft written before ranges were persisted still
 * falls back to recognising its own tokens.
 *
 * Unlike them it needs nothing loaded, so it is the one that works on a cold
 * start.
 */
function PersistedMentionHydrator({
  ranges,
  text,
  enabled,
}: {
  ranges: readonly PersistedMentionRange[];
  text: string;
  enabled: boolean;
}) {
  const hydrate = React.useCallback(
    (value: string) => {
      const restored = sanitizeMentionRanges(value, ranges);
      if (restored.length === 0) return null;
      return {
        mentions: restored,
        values: Array.from(new Set(restored.map((range) => range.value))),
      };
    },
    [ranges]
  );
  useMentionHydration('PersistedMentionHydrator', { text, enabled, hydrate });

  return null;
}

function SessionMentionHydrator({
  getKnownFileTokens,
  text,
  items,
  enabled,
}: {
  /** Paths the file source knows; they win a token both sources claim. */
  getKnownFileTokens: () => ReadonlySet<string>;
  text: string;
  items: readonly SessionMentionItem[];
  enabled: boolean;
}) {
  /**
   * Memoized because the hydration effect is not one-shot in practice: it stays
   * armed until it actually produces a range, and a draft whose `@` tokens are
   * all file paths never does. `items` changes on every session-list tick —
   * several a second while an agent streams — so building this inside `hydrate`
   * re-read and re-parsed `localStorage` on each of them, for a composer nobody
   * is typing in.
   */
  const slugToId = React.useMemo(() => resolveSessionMentionIds(items), [items]);
  const hydrate = React.useCallback(
    (value: string) =>
      // There is no `@session:` anchor to gate on any more — a session mention
      // is now a plain `@<slug>`, told apart from a path only by the slug being
      // one we know — so scan only once the draft carries an `@` at all.
      value.includes('@')
        ? hydrateSessionMentionsFromText(
            value,
            slugToId,
            // A token that is also a real path belongs to the file hydrator.
            getKnownFileTokens()
          )
        : null,
    [getKnownFileTokens, slugToId]
  );
  useMentionHydration('SessionMentionHydrator', { text, enabled, hydrate });

  return null;
}

function AgentRoleMentionHydrator({
  getKnownFileTokens,
  text,
  items,
  enabled,
}: {
  /** Paths the file source knows; they win a token both sources claim. */
  getKnownFileTokens: () => ReadonlySet<string>;
  text: string;
  items: readonly AgentRoleMentionItem[];
  enabled: boolean;
}) {
  const hydrate = React.useCallback(
    (value: string) =>
      value.includes('@')
        ? hydrateAgentRoleMentionsFromText(value, items, getKnownFileTokens())
        : null,
    [getKnownFileTokens, items]
  );
  useMentionHydration('AgentRoleMentionHydrator', { text, enabled, hydrate });

  return null;
}

function BotMentionHydrator({
  getKnownFileTokens,
  text,
  items,
  enabled,
}: {
  /** Paths the file source knows; they win a token both sources claim. */
  getKnownFileTokens: () => ReadonlySet<string>;
  text: string;
  items: readonly BotMentionItem[];
  enabled: boolean;
}) {
  const hydrate = React.useCallback(
    (value: string) =>
      value.includes('@') ? hydrateBotMentionsFromText(value, items, getKnownFileTokens()) : null,
    [getKnownFileTokens, items]
  );
  useMentionHydration('BotMentionHydrator', { text, enabled, hydrate });

  return null;
}

/**
 * What a surface outside the composer may write into it.
 *
 * Today's one caller is the drag-and-drop route: a sidebar session dropped on a
 * chat surface. It takes an id, not a slug, because `useSessionMentionItems` is
 * the single owner of the mentionable-session list and this component already
 * holds it — a drop target that resolved its own slug would be a second owner
 * re-slugging every visible session on every session-list tick.
 */
export type CombinedMentionTextareaHandle = {
  /** Insert an externally owned atom through the same splice as menu/drop edits. */
  insertExternalMention: (request: {
    text: string;
    id: string;
    at: number;
    replaceEnd?: number;
    /** Plain text written right before the atom in the same transaction. */
    prefix?: string;
    /** Plain text written right after the atom in the same transaction. */
    suffix?: string;
    /** Immutable opaque payload retained on the Lexical node across undo/redo. */
    meta?: unknown;
    /** Whether to focus the input after inserting. @default true */
    focus?: boolean;
    /** History grouping for this edit. @default 'push' */
    history?: 'push' | 'merge';
  }) => boolean;
  /** Replace `[start, end)` with plain text inside the editor's single undo transaction. */
  replaceRange: (
    start: number,
    end: number,
    text: string,
    options?: { history?: 'push' | 'merge'; focus?: boolean }
  ) => boolean;
  /**
   * Append a session mention. Returns false when nothing was written: an
   * unknown/archived/own session, or one the draft already mentions.
   *
   * Paste supplies `at`/`replaceEnd` so the mention lands on the caret (or
   * replaces the current selection) instead of appending.
   */
  insertSessionMention: (
    sessionId: string,
    options?: { at?: number; replaceEnd?: number }
  ) => boolean;
  /**
   * Append `@path` mentions in one transaction for paths outside the menu —
   * folders dropped from the OS. Each writes text plus a committed range,
   * so chips and the before-send rewrite see the same artefact as a menu commit.
   * Returns false when every path is empty.
   */
  insertPathMentions: (insertions: PathMentionInsertion[]) => boolean;
  /**
   * Insert inline attachment chips in one transaction at the current or explicit caret.
   */
  insertAttachmentMentions: (
    attachments: ReadonlyArray<Pick<ComposerAttachmentMentionItem, 'id' | 'name'>>,
    options?: { at?: number; replaceEnd?: number }
  ) => boolean;
  /**
   * Remove every inline `attachment` chip targeting `attachmentId` and collapse adjacent spaces.
   */
  removeAttachmentMentions: (attachmentId: string) => boolean;
  /**
   * Drop current mention ranges and re-arm hydrators on an in-place draft swap without replacing the DOM input.
   */
  resetMentionsForDraftSwap: () => void;
  /**
   * Insert a committed `@role` mention replacing `[at, replaceEnd]` (used by ⌥Enter on a Role in Slash Hub).
   */
  insertAgentRoleMention: (request: {
    text: string;
    value: string;
    at: number;
    replaceEnd: number;
  }) => boolean;
  /**
   * Replace `[at, replaceEnd]` with prepared text and its own ranges (used by
   * Slash Hub Prompt Shortcuts), so a body's Role, file or skill references stay
   * mentions instead of plain text.
   */
  insertPreparedMentions: (request: {
    prepared: PreparedMention;
    at: number;
    replaceEnd: number;
  }) => boolean;
  /**
   * Insert a committed `/command` mention replacing `[at, replaceEnd]` (used by Slash Hub ACP commands).
   */
  insertCommandMention: (request: {
    text: string;
    value: string;
    at: number;
    replaceEnd: number;
  }) => boolean;
};

/**
 * Bridges the mention context out to `mentionActionsRef`.
 *
 * A child of `<Mention>` for the same reason the hydrators are: the context is
 * only readable from inside it.
 */
function MentionActionsBridge({
  actionsRef,
  items,
  onResetMentions,
}: {
  actionsRef: React.Ref<CombinedMentionTextareaHandle>;
  items: readonly SessionMentionItem[];
  onResetMentions: () => void;
}) {
  const context = useMentionContext('MentionActionsBridge');
  const { mentions, onMentionInsert } = context;
  React.useImperativeHandle(
    actionsRef,
    () => ({
      insertExternalMention: ({
        text,
        id,
        at,
        replaceEnd,
        prefix,
        suffix,
        meta,
        focus,
        history,
      }) => {
        if (context.disabled || context.readonly || !text) return false;
        onMentionInsert({
          text,
          value: id,
          kind: 'pasted_text',
          at,
          replaceEnd,
          prefix,
          suffix,
          meta,
          focus,
          history,
        });
        return true;
      },
      replaceRange: (start, end, text, options) => {
        if (context.disabled || context.readonly) return false;
        return context.onReplaceRange(start, end, text, options);
      },
      insertSessionMention: (sessionId, options) => {
        // Session mentions being disabled IS an empty list, so the lookup is
        // also the enablement check — there is nothing to mention.
        const item = items.find((candidate) => candidate.sessionId === sessionId);
        if (!item) return false;
        const insertion = buildSessionMentionInsertion(mentions, item, options);
        if (!insertion) return false;
        onMentionInsert(insertion);
        return true;
      },
      insertPathMentions: (insertions) => {
        const requests = insertions.flatMap(({ path, kind }) => {
          const token = toPathMentionInsertion(path, kind).path;
          if (!token) return [];
          return [
            {
              text: `${MENTION_TRIGGER}${token}`,
              value: kind === 'dir' && !token.endsWith('/') ? `${token}/` : token,
              kind,
              separate: true,
              suffix: ' ',
            },
          ];
        });
        if (requests.length === 0) return false;
        onMentionInsert(requests);
        return true;
      },
      insertAttachmentMentions: (attachments, options) => {
        if (context.disabled || context.readonly || attachments.length === 0) return false;
        const requests = buildAttachmentMentionInsertRequests(attachments, options);
        if (requests.length === 0) return false;
        onMentionInsert(requests);
        return true;
      },
      removeAttachmentMentions: (attachmentId) => {
        if (context.disabled || context.readonly || !attachmentId) return false;
        const cuts = getAttachmentMentionRemovalSpans({
          text: context.inputValue,
          mentions,
          attachmentId,
        });
        if (cuts.length === 0) return false;
        // Removing an attachment outside the editor is irreversible; merge the
        // chip cleanup into the current history entry so Undo never resurrects
        // a dangling chip for a deleted attachment.
        for (const { start, end } of cuts) {
          context.onReplaceRange(start, end, '', { history: 'merge' });
        }
        return true;
      },
      resetMentionsForDraftSwap: () => {
        onResetMentions();
      },
      insertAgentRoleMention: ({ text, value, at, replaceEnd }) => {
        if (context.disabled || context.readonly || !text || !value) return false;
        onMentionInsert({
          text,
          value,
          kind: 'agent_role',
          at,
          replaceEnd,
          suffix: ' ',
        });
        return true;
      },
      insertPreparedMentions: ({ prepared, at, replaceEnd }) => {
        if (context.disabled || context.readonly) return false;
        onMentionInsert({
          text: prepared.text,
          value: '',
          mentions: prepared.mentions,
          at,
          replaceEnd,
        });
        return true;
      },
      insertCommandMention: ({ text, value, at, replaceEnd }) => {
        if (context.disabled || context.readonly || !text || !value) return false;
        onMentionInsert({
          text,
          value,
          kind: 'command',
          at,
          replaceEnd,
          suffix: ' ',
        });
        return true;
      },
    }),
    [context, items, mentions, onMentionInsert, onResetMentions]
  );

  return null;
}

/** Handlers a composer accepts; they receive the mention editor or, without
 * mention sources, the plain textarea. */
type ComposerEventProps = {
  onKeyDown?: React.KeyboardEventHandler<ComposerInputElement>;
  onPaste?: React.ClipboardEventHandler<ComposerInputElement>;
  onCopy?: React.ClipboardEventHandler<ComposerInputElement>;
  onCut?: React.ClipboardEventHandler<ComposerInputElement>;
  onBeforeInput?: React.FormEventHandler<ComposerInputElement>;
  onCompositionStart?: React.CompositionEventHandler<ComposerInputElement>;
  onCompositionEnd?: React.CompositionEventHandler<ComposerInputElement>;
  onFocus?: React.FocusEventHandler<ComposerInputElement>;
  onBlur?: React.FocusEventHandler<ComposerInputElement>;
  onClick?: React.MouseEventHandler<ComposerInputElement>;
};

export interface CombinedMentionTextareaProps
  extends
    Omit<TextareaProps, 'value' | 'defaultValue' | 'onChange' | keyof ComposerEventProps>,
    ComposerEventProps {
  /** Explicit template scope. Disables token hydration and context-dependent session/command mentions. */
  templateScope?: PromptShortcutScope;
  promptShortcutSource?: MentionCategorySources['promptShortcut'];
  enablePromptShortcuts?: boolean;
  /** Use the chat editor even without mention sources, for editable Markdown quotes. */
  markdownQuotes?: boolean;
  mentionSource?: MentionProjectSource;
  availableCommands?: AcpCommandSummary[];
  /** The selected ACP provider. When set, the `$` skill menu only offers
     skills from the directories that provider is known to use; omit to offer
     every discovered skill. ACP does not define a universal project skill dir. */
  skillAgent?: SkillMentionAgent;
  /** Entry point for mention analytics (spec §8e). Defaults to 'unknown'. */
  mentionSurface?: MentionSurface;
  /** Preferred side; an explicit `top` caret menu scrolls above unless no row fits. */
  menuSide?: 'top' | 'bottom';
  /** `caret` follows the insertion point; `composer` fixes the menu to the
   *  nearest `[data-mention-frame]`. Defaults to `caret`. */
  menuAnchor?: 'caret' | 'composer';
  /** Keep the <640px docked panel. False keeps the floating caret popover on
   *  mobile — for an editor mid-conversation where there is no bottom composer
   *  to dock above. */
  menuMobileDocked?: boolean;
  /** False for a mounted but hidden composer that must not own app commands. */
  commandsEnabled?: boolean;
  /** Dropped from the `@session:` category — a session never references itself. */
  currentSessionId?: string | null;
  value: string;
  onValueChange: (value: string) => void;
  containerClassName?: string;
  containerXstyle?: stylex.StyleXStyles;
  /** Let the input fill a flex-column parent (the full-height chat sheet). */
  fillHeight?: boolean;
  /** Full-height composers dock the mobile mention panel above their footer. */
  mentionPanelPlacement?: 'above-composer' | 'bottom';
  mentionValues?: string[];
  onMentionValuesChange?: (values: string[]) => void;
  label?: string;
  resetOnEmpty?: boolean;
  externalMentions?: MentionRange[];
  onExternalMentionsChange?: (mentions: MentionRange[]) => void;
  onMentionClick?: (mention: MentionRange) => void;
  /** Renders matching ranges as icon chips instead of plain highlights. */
  getMentionChip?: MentionChipResolver;
  /**
   * Ranges stored with the draft, restored on mount. Without these a returning
   * draft has to have its mentions recognised again from the text, which only
   * works once each source has loaded.
   */
  persistedMentions?: readonly PersistedMentionRange[];
  /**
   * Identity of the draft `value` belongs to — the session id, for a composer
   * that switches sessions in place.
   *
   * Without it a swap is indistinguishable from a very large edit: the ranges
   * of the draft that left stay committed and land on the incoming text at
   * their old offsets, and hydration — which arms once per mount — has already
   * fired, so the incoming draft's own mentions never appear. Changing this
   * drops the committed ranges and re-arms every hydrator.
   */
  draftKey?: string;
  /**
   * Every committed range, not just the external ones.
   *
   * `onExternalMentionsChange` only reports `pasted_text` because that is the
   * only kind the composer does not own. The before-send rewrite needs all of
   * them: a `@path` or `#123` survives into the sent text unchanged, so the
   * only record that the region was ever a mention is the range itself.
   */
  onMentionRangesChange?: (ranges: MentionRange[]) => void;
  /**
   * Lets a surface outside the composer write a mention into it — the drop
   * target of a dragged sidebar session, today.
   *
   * Null while the composer has no mention sources at all and renders a plain
   * textarea; a caller must treat a false return as "nothing was inserted".
   */
  mentionActionsRef?: React.Ref<CombinedMentionTextareaHandle>;
  /** Draft attachments offered as inline `@` mentions when inline-attachments is active. */
  attachmentMentionItems?: readonly ComposerAttachmentMentionItem[];
  pinAttachmentsOnRoot?: boolean;
  /** Controls which Bots appear in `@` mentions: `'direct'` (own + shared Team Bots) or `'all'` (also colleague Primary Bots). */
  botMentionScope?: import('@lody/shared').BotMentionScope;
  excludeBotId?: import('@lody/shared').BotId | null;
  /** Desktop Composer Slash Command Hub controller. When present, owns `/` and `、` triggers on desktop. */
  slashHub?: SlashHubController;
}

export const CombinedMentionTextarea = React.forwardRef<
  ComposerInputElement,
  CombinedMentionTextareaProps
>(
  (
    {
      mentionSource,
      templateScope,
      promptShortcutSource: promptShortcutSourceProp,
      enablePromptShortcuts = false,
      markdownQuotes = false,
      availableCommands,
      skillAgent,
      mentionSurface = 'unknown',
      menuSide,
      menuAnchor,
      menuMobileDocked,
      commandsEnabled = true,
      currentSessionId,
      value,
      onValueChange,
      containerClassName,
      containerXstyle,
      mentionValues: mentionValuesProp,
      onMentionValuesChange,
      label = 'Message',
      resetOnEmpty = true,
      externalMentions = [],
      onExternalMentionsChange,
      onMentionClick,
      getMentionChip,
      onMentionRangesChange,
      persistedMentions,
      draftKey,
      mentionActionsRef,
      attachmentMentionItems,
      pinAttachmentsOnRoot = true,
      botMentionScope = 'none',
      excludeBotId = null,
      slashHub,
      className,
      xstyle,
      focusRing,
      appearance = 'well',
      fillHeight = false,
      mentionPanelPlacement,
      ...props
    },
    ref
  ) => {
    const githubRepoFullName =
      mentionSource?.kind === 'github'
        ? mentionSource.repoFullName
        : mentionSource?.kind === 'local'
          ? mentionSource.githubRepoFullName
          : mentionSource?.kind === 'provider'
            ? mentionSource.githubRepoFullName
            : undefined;
    const githubRepoIsPublic =
      mentionSource?.kind === 'github' ||
      mentionSource?.kind === 'local' ||
      mentionSource?.kind === 'provider'
        ? mentionSource.isPublic
        : undefined;
    const issuePrAllowedBySource =
      mentionSource?.kind === 'github' || mentionSource?.kind === 'provider'
        ? mentionSource.issuePrEnabled !== false
        : true;
    const { knownItems: knownIssuePrItems, issuePrData } = useKnownIssuePrItems(
      issuePrAllowedBySource ? githubRepoFullName : undefined,
      githubRepoIsPublic
    );
    // Resolve the analytics source_kind: worktree (live session FS) wins over the
    // project/github source, mirroring useMentionProjectFiles' source resolution.
    const usesWorktreeSource =
      mentionSource?.kind === 'provider' ||
      Boolean(mentionSource?.localWorktree?.sessionId && mentionSource?.localWorktree?.repoKey);
    const fileSourceKind: MentionFileSourceKind = usesWorktreeSource
      ? 'worktree'
      : mentionSource?.kind === 'local'
        ? 'local'
        : 'github';
    const enableFileMentions =
      mentionSource?.kind === 'provider'
        ? Boolean(mentionSource.provider || mentionSource.providerPending)
        : mentionSource?.kind === 'local'
          ? Boolean(mentionSource.localProjectId)
          : Boolean(githubRepoFullName);
    const enableIssueMentions =
      Boolean(githubRepoFullName) && issuePrAllowedBySource && issuePrData.status !== 'unavailable';
    // The machine the chat runs on (selected agent's machine). Lets the `$` menu
    // list that machine's global skills even when the chat has no local project
    // (GitHub / plain-agent chats) — see useMentionProjectSkills.
    const skillGlobalMachineId = skillAgent?.machineId;
    // Enable `$` when there are project skills OR a known machine whose global
    // skills we can list (so GitHub / plain-agent chats still offer skills).
    const enableSkillMentions =
      (hasProjectSkillSource(mentionSource) || Boolean(skillGlobalMachineId)) &&
      (!templateScope || (!!templateScope.providerKey && !!skillAgent));
    // Preload as soon as this composer knows its project/machine, so opening the
    // Skills menu reads an already-warm catalog instead of starting a scan. The
    // shared hook coalesces concurrent composers and expansion hooks into one
    // RPC per cache key and shows cached groups while it revalidates.
    const skillsActive = enableSkillMentions;

    const [filesRequested, setFilesRequested] = React.useState(false);
    const activateFiles = React.useCallback(() => setFilesRequested(true), []);
    const hasMentionTrigger = value.includes(MENTION_TRIGGER);
    React.useEffect(() => {
      if (!hasMentionTrigger) setFilesRequested(false);
    }, [hasMentionTrigger]);
    const filesActive = hasMentionTrigger || filesRequested;
    const { fileData, initializeLazyDirectory, getKnownFileTokens, searchRemoteFiles } =
      useMentionProjectFiles(mentionSource, { active: filesActive, hydrationText: value });
    // `initializeLazyDirectory` is async, but the menu's `onLazyDirectoryOpen`
    // is fire-and-forget (`=> void`). Wrap once so the promise is explicitly
    // discarded while keeping a stable identity — the consumer effect lists it
    // as a dependency, so an inline wrapper would re-fire on every render.
    const handleLazyDirectoryOpen = React.useCallback(
      (directoryId: string) => {
        void initializeLazyDirectory(directoryId);
      },
      [initializeLazyDirectory]
    );
    const sessionItems = useSessionMentionItems(currentSessionId);
    const sessionProjectKey = React.useMemo(
      () => getMentionSourceProjectKey(mentionSource),
      [mentionSource]
    );
    const agentRoleItems = useAgentRoleMentionItems(
      (skillAgent?.machineId as MachineId | undefined) ?? null
    );
    const botItems = useBotMentionItems({ scope: botMentionScope, excludeBotId });
    // A committed range carries only the Role id, so the caller's chip resolver
    // cannot reach the Role's emoji on its own. The composer already owns the
    // mentionable list, so it upgrades the glyph on the way through.
    const agentRoleEmojiById = React.useMemo(
      () => new Map(agentRoleItems.map((item) => [item.value, getAgentRoleEmoji(item.role)])),
      [agentRoleItems]
    );
    const resolveMentionChip = React.useMemo<MentionChipResolver | undefined>(() => {
      if (!getMentionChip) return undefined;
      return (mention, text) => {
        const chip = getMentionChip(mention, text);
        if (!chip || mention.kind !== 'agent_role') return chip;
        const emoji = agentRoleEmojiById.get(mention.value);
        return emoji ? applyAgentRoleEmojiChip(chip, emoji) : chip;
      };
    }, [agentRoleEmojiById, getMentionChip]);

    const { skillState, skillItems, knownSkillTokens } = useMentionProjectSkills(
      mentionSource,
      skillsActive,
      skillAgent
    );
    // Limit the `$` menu to the selected provider's project + global skill directories.
    // Null when no provider is selected.
    const allowedSkillDirs = React.useMemo(
      () => getAllowedSkillMentionDirs(skillAgent),
      [skillAgent]
    );
    const workspaceRuntime = useAtomValue(activeWorkspaceRuntimeAtom);
    const workspaceCatalog = useWorkspaceCatalog();
    const agentRolesSynced = !workspaceRuntime || workspaceCatalog.synced;
    const shortcutScope = React.useMemo(
      () =>
        enablePromptShortcuts && !templateScope
          ? shortcutComposerScope(mentionSource, skillAgent)
          : null,
      [enablePromptShortcuts, mentionSource, skillAgent, templateScope]
    );
    const resolveShortcutDependency = React.useMemo(
      () =>
        createShortcutDependencyResolver({
          enableFileMentions,
          enableIssueMentions,
          issuePrUnavailable: issuePrData.status === 'unavailable',
          enableSkillMentions,
          skillStateStatus: skillState.status,
          skillItems,
          allowedSkillDirs,
          agentRoleItems,
          agentRolesSynced,
        }),
      [
        agentRoleItems,
        agentRolesSynced,
        allowedSkillDirs,
        enableFileMentions,
        enableIssueMentions,
        enableSkillMentions,
        issuePrData.status,
        skillItems,
        skillState.status,
      ]
    );
    const liveShortcutSource = useShortcutMentionSource(
      shortcutScope,
      draftKey,
      resolveShortcutDependency
    );
    const promptShortcutSource = promptShortcutSourceProp ?? liveShortcutSource;

    const [uncontrolledMentionValues, setUncontrolledMentionValues] = React.useState<string[]>([]);
    const mentionValues = mentionValuesProp ?? uncontrolledMentionValues;
    const [internalMentions, setInternalMentions] = React.useState<MentionRange[]>([]);
    const [hasLiveMentionSnapshot, setHasLiveMentionSnapshot] = React.useState(false);

    const handleMentionValuesChange = React.useCallback(
      (next: string[]) => {
        if (mentionValuesProp === undefined) setUncontrolledMentionValues(next);
        onMentionValuesChange?.(next);
      },
      [mentionValuesProp, onMentionValuesChange]
    );
    const handleMentionsChange = React.useCallback(
      (nextMentions: MentionRange[]) => {
        setHasLiveMentionSnapshot(true);
        onMentionRangesChange?.(nextMentions);
        const nextInternalMentions = nextMentions.filter(
          (mention) => mention.kind !== 'pasted_text'
        );
        const nextExternalMentions = nextMentions.filter(
          (mention) => mention.kind === 'pasted_text'
        );

        setInternalMentions(nextInternalMentions);
        onExternalMentionsChange?.(nextExternalMentions);
      },
      [onExternalMentionsChange, onMentionRangesChange]
    );
    const mergedMentions = React.useMemo(() => {
      const seen = new Set<string>();
      return [...internalMentions, ...externalMentions]
        .sort((a, b) => a.start - b.start)
        .filter((mention) => {
          const key = `${mention.start}:${mention.end}:${mention.value}:${mention.kind ?? 'mention'}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
    }, [externalMentions, internalMentions]);
    const slashHubCommittedMentions = React.useMemo(
      () =>
        mergedMentions.length > 0 || hasLiveMentionSnapshot
          ? mergedMentions
          : sanitizeMentionRanges(value, persistedMentions),
      [hasLiveMentionSnapshot, mergedMentions, persistedMentions, value]
    );

    const prevValueRef = React.useRef(value);
    const [hydrationKey, setHydrationKey] = React.useState(0);
    const [menuOpen, setMenuOpen] = React.useState(false);
    const [slashHubOpen, setSlashHubOpen] = React.useState(false);

    // A draft swap, applied during render so the outgoing draft's ranges are
    // never painted over the incoming text — not even for one frame. Remounting
    // the tree is what re-arms the hydrators, which otherwise fire once per
    // mount and would leave the incoming draft's mentions undecorated forever.
    const [renderedDraftKey, setRenderedDraftKey] = React.useState(draftKey);
    if (renderedDraftKey !== draftKey) {
      setRenderedDraftKey(draftKey);
      setInternalMentions([]);
      setHasLiveMentionSnapshot(false);
      setMenuOpen(false);
      setSlashHubOpen(false);
      // The swap is not an edit, so it must not read as one: an incoming empty
      // draft would otherwise trip the cleared-input reset below and report the
      // *new* draft's ranges as emptied.
      prevValueRef.current = value;
    }

    // Clearing content resets data and re-arms hydration, not the input DOM.
    // Replacing the textarea here loses browser focus and breaks submission's
    // disabled → enabled handoff. Only a different draft replaces the tree.
    React.useEffect(() => {
      const prevValue = prevValueRef.current;
      prevValueRef.current = value;
      if (!resetOnEmpty) return;
      if (prevValue !== '' && value === '') {
        setInternalMentions([]);
        setHasLiveMentionSnapshot(true);
        handleMentionValuesChange([]);
        onExternalMentionsChange?.([]);
        onMentionRangesChange?.([]);
        setMenuOpen(false);
        setHydrationKey((k) => k + 1);
      }
    }, [
      handleMentionValuesChange,
      onExternalMentionsChange,
      onMentionRangesChange,
      resetOnEmpty,
      value,
    ]);

    const enableCommandMentions =
      !templateScope && Boolean(availableCommands && availableCommands.length > 0);
    const hasExternalMentionSupport =
      externalMentions.length > 0 || Boolean(onExternalMentionsChange) || Boolean(onMentionClick);
    // One list of what `@` can reach, so registering the trigger and mounting
    // the mention tree can never disagree about a type. They drifted once
    // already: a composer with only issues rendered a plain textarea.
    const enableSessionMentions = !templateScope && sessionItems.length > 0;
    // Having any mentionable Role IS the enablement rule: the list is already
    // filtered by visibility, so an empty one means there is nothing this
    // composer could offer.
    const enableAgentRoleMentions = agentRoleItems.length > 0;
    const enableBotMentions = !templateScope && botItems.length > 0;
    const enableAttachmentMentions =
      !templateScope && Boolean(attachmentMentionItems && attachmentMentionItems.length > 0);
    const enableShortcutMentions = !templateScope && Boolean(promptShortcutSource?.enabled);
    const enableAtMentions =
      !!templateScope ||
      enableAttachmentMentions ||
      enableFileMentions ||
      enableIssueMentions ||
      enableSkillMentions ||
      enableSessionMentions ||
      enableAgentRoleMentions ||
      enableBotMentions ||
      enableShortcutMentions;
    const enableDesktopSlashHub = !templateScope && Boolean(slashHub);
    const slashHubRef = React.useRef<DesktopSlashCommandHubHandle | null>(null);
    const internalActionsBridgeRef = React.useRef<CombinedMentionTextareaHandle | null>(null);
    const composedActionsBridgeRef = React.useCallback(
      (handle: CombinedMentionTextareaHandle | null) => {
        internalActionsBridgeRef.current = handle;
        if (!mentionActionsRef) return;
        if (typeof mentionActionsRef === 'function') {
          mentionActionsRef(handle);
        } else {
          (mentionActionsRef as { current: CombinedMentionTextareaHandle | null }).current = handle;
        }
      },
      [mentionActionsRef]
    );
    // Chromium exposes the modifiers on keydown, but can omit them on paste.
    const plainPasteRef = React.useRef(false);
    const [promptElement, setPromptElement] = React.useState<ComposerInputElement | null>(null);
    const composedInputRef = React.useCallback(
      (node: ComposerInputElement | null) => {
        setPromptElement(node);
        if (!ref) return;
        if (typeof ref === 'function') {
          ref(node);
        } else {
          (ref as { current: ComposerInputElement | null }).current = node;
        }
      },
      [ref]
    );
    const handleInsertAgentRoleMention = React.useCallback(
      (roleItem: SlashHubRoleItem, replaceStart: number, replaceEnd: number) => {
        if (!roleItem.mentionInsertText || !roleItem.mentionValue) return false;
        return (
          internalActionsBridgeRef.current?.insertAgentRoleMention({
            text: roleItem.mentionInsertText,
            value: roleItem.mentionValue,
            at: replaceStart,
            replaceEnd,
          }) ?? false
        );
      },
      []
    );
    const handleInsertCommandMention = React.useCallback(
      (commandToken: string, replaceStart: number, replaceEnd: number) => {
        const clean = commandToken.replace(/^\/+/, '');
        if (!clean) return false;
        return (
          internalActionsBridgeRef.current?.insertCommandMention({
            text: `/${clean}`,
            value: clean,
            at: replaceStart,
            replaceEnd,
          }) ?? false
        );
      },
      []
    );
    const handleInsertPreparedPrompt = React.useCallback(
      (prepared: PreparedMention, replaceStart: number, replaceEnd: number) =>
        internalActionsBridgeRef.current?.insertPreparedMentions({
          prepared,
          at: replaceStart,
          replaceEnd,
        }) ?? false,
      []
    );
    const handleReplaceRange = React.useCallback(
      (start: number, end: number, text: string) =>
        internalActionsBridgeRef.current?.replaceRange(start, end, text) ?? false,
      []
    );
    const enableMentions =
      enableAtMentions ||
      enableCommandMentions ||
      enableShortcutMentions ||
      enableDesktopSlashHub ||
      hasExternalMentionSupport;

    // Command triggers require the whole input; shortcuts can also appear inline.
    // When Desktop Slash Hub is active, `/` and `、` are owned by DesktopSlashCommandHub.
    const isSlashOnly = !value || /^[/、]\S*$/.test(value);
    const triggers = React.useMemo(() => {
      const nextTriggers: string[] = [];
      // Every mention type is reachable through `@`; skills also retain their
      // direct `$` / `￥` / `¥` entry points, and commands accept `/` and `、` because they must
      // own the whole prompt.
      if (enableAtMentions) nextTriggers.push('@');
      if (enableSkillMentions)
        nextTriggers.push(SKILL_MENTION_TRIGGER, ...SKILL_MENTION_TRIGGER_ALIASES);
      if (
        !enableDesktopSlashHub &&
        (enableShortcutMentions || (enableCommandMentions && isSlashOnly))
      )
        nextTriggers.push('/', '、');
      return nextTriggers;
    }, [
      enableAtMentions,
      enableCommandMentions,
      enableDesktopSlashHub,
      enableShortcutMentions,
      enableSkillMentions,
      isSlashOnly,
    ]);

    if (!enableMentions && !markdownQuotes) {
      const textarea = (
        <Textarea
          ref={ref as React.Ref<HTMLTextAreaElement>}
          // Marks the message composer so the ⇧Tab "cycle mode" command can scope
          // itself to the composer and not hijack reverse-Tab elsewhere.
          data-lody-composer-input=""
          value={value}
          onChange={(event) => {
            onValueChange(event.target.value);
          }}
          className={className}
          focusRing={focusRing}
          appearance={appearance}
          xstyle={[
            styles.input,
            appearance === 'bare' && styles.bareDisabled,
            fillHeight && styles.fillRoot,
            xstyle,
          ]}
          aria-label={props['aria-label'] ?? label}
          {...props}
          resize="none"
        />
      );

      const wrapper = stylex.props(containerXstyle);
      return containerClassName || containerXstyle ? (
        <div className={cn(wrapper.className, containerClassName)} style={wrapper.style}>
          {textarea}
        </div>
      ) : (
        textarea
      );
    }

    return (
      <Mention
        key={draftKey}
        disabled={props.disabled}
        readonly={props.readOnly}
        open={value !== '' && menuOpen}
        onOpenChange={setMenuOpen}
        triggers={triggers}
        trigger={triggers[0] ?? '@'}
        inputValue={value}
        onInputValueChange={(next) => {
          onValueChange(next);
        }}
        mentions={mergedMentions}
        onMentionsChange={handleMentionsChange}
        onMentionClick={onMentionClick}
        getMentionChip={resolveMentionChip}
        value={mentionValues}
        onValueChange={handleMentionValuesChange}
        onFilter={(options) => options}
        autoCloseOnEmpty={false}
        loop
        {...stylex.props(styles.root, fillHeight && styles.fillRoot)}
      >
        <React.Fragment key={hydrationKey}>
          <FileMentionHydrator
            text={value}
            getKnownPaths={getKnownFileTokens}
            enabled={enableFileMentions && !templateScope}
          />
          {persistedMentions && persistedMentions.length > 0 ? (
            <PersistedMentionHydrator text={value} ranges={persistedMentions} enabled />
          ) : null}
          <SessionMentionHydrator
            getKnownFileTokens={getKnownFileTokens}
            text={value}
            items={sessionItems}
            enabled={enableSessionMentions}
          />
          <AgentRoleMentionHydrator
            getKnownFileTokens={getKnownFileTokens}
            text={value}
            items={agentRoleItems}
            enabled={enableAgentRoleMentions && !templateScope}
          />
          <BotMentionHydrator
            getKnownFileTokens={getKnownFileTokens}
            text={value}
            items={botItems}
            enabled={enableBotMentions}
          />
          {mentionActionsRef || enableDesktopSlashHub || enableSkillMentions ? (
            <MentionActionsBridge
              actionsRef={composedActionsBridgeRef}
              items={sessionItems}
              onResetMentions={() => {
                setInternalMentions([]);
                handleMentionValuesChange([]);
                setMenuOpen(false);
                setHydrationKey((k) => k + 1);
              }}
            />
          ) : null}
          {enableSkillMentions ? (
            <SkillMentionHydrator
              text={value}
              knownTokens={knownSkillTokens}
              enabled={skillsActive && !templateScope}
            />
          ) : null}
          {enableIssueMentions ? (
            <>
              <IssuePrMentionHydrator
                text={value}
                knownItems={knownIssuePrItems}
                enabled={enableIssueMentions && !templateScope}
              />
              <IssuePrMentionTitleHint
                repoFullName={githubRepoFullName}
                knownItems={knownIssuePrItems}
                enabled={enableIssueMentions && !templateScope}
              />
            </>
          ) : null}
        </React.Fragment>
        <MentionLabel xstyle={styles.label}>{label}</MentionLabel>
        <MentionInput
          markdownQuotes={markdownQuotes}
          ref={composedInputRef as React.Ref<HTMLDivElement>}
          // See the data attribute note above — scopes the ⇧Tab mode cycle.
          data-lody-composer-input=""
          aria-expanded={enableDesktopSlashHub && slashHubOpen ? true : undefined}
          value={value}
          containerClassName={containerClassName}
          containerXstyle={[fillHeight && styles.fillHeight, containerXstyle]}
          className={className}
          appearance={appearance}
          focusRing={focusRing}
          xstyle={[styles.input, fillHeight && styles.fillHeight, xstyle]}
          {...(props as Omit<React.ComponentProps<typeof MentionInput>, 'ref'>)}
          onPaste={(event) => {
            const plainPaste = plainPasteRef.current || isPlainLinkPasteShortcut(event);
            plainPasteRef.current = false;
            // Let the owning composer handle session links, files and large pastes first.
            props.onPaste?.(event);
            if (
              event.defaultPrevented ||
              !enableSkillMentions ||
              templateScope ||
              skillState.status !== 'ready' ||
              isComposerComposing(event.currentTarget) ||
              plainPaste
            ) {
              return;
            }
            const { start, end } = getComposerSelection(event.currentTarget);
            const prepared = preparePastedSkillMentions(
              event.clipboardData.getData('text/plain'),
              skillItems,
              allowedSkillDirs,
              getComposerText(event.currentTarget).slice(end)
            );
            if (prepared && handleInsertPreparedPrompt(prepared, start, end)) {
              event.preventDefault();
            }
          }}
          onKeyDown={(event) => {
            plainPasteRef.current =
              (event.code === 'KeyV' || event.key.toLowerCase() === 'v') &&
              isPlainLinkPasteShortcut(event);
            if (enableDesktopSlashHub && slashHubRef.current?.handleKeyDown(event)) {
              return;
            }
            props.onKeyDown?.(event);
          }}
          onClick={(event) => {
            props.onClick?.(event);
            if (enableDesktopSlashHub) {
              slashHubRef.current?.syncSelection();
            }
          }}
          onFocus={(event) => {
            props.onFocus?.(event);
            if (enableDesktopSlashHub) {
              slashHubRef.current?.syncSelection();
            }
          }}
          onBlur={(event) => {
            plainPasteRef.current = false;
            props.onBlur?.(event);
          }}
          onKeyUp={(event) => {
            plainPasteRef.current = false;
            (props as { onKeyUp?: React.KeyboardEventHandler<HTMLDivElement> }).onKeyUp?.(event);
            if (enableDesktopSlashHub) {
              slashHubRef.current?.syncSelection();
            }
          }}
        />
        {enableDesktopSlashHub && slashHub ? (
          <DesktopSlashCommandHub
            ref={slashHubRef}
            controller={slashHub}
            promptValue={value}
            onPromptChange={onValueChange}
            promptElement={promptElement}
            availableCommands={availableCommands}
            committedMentionRanges={slashHubCommittedMentions}
            promptShortcutSource={promptShortcutSource}
            onInsertAgentRoleMention={handleInsertAgentRoleMention}
            onInsertCommandMention={handleInsertCommandMention}
            onInsertPreparedPrompt={handleInsertPreparedPrompt}
            onReplaceRange={handleReplaceRange}
            onOpenChange={setSlashHubOpen}
            disabled={props.disabled || props.readOnly}
          />
        ) : null}
        <TwoLevelMentionMenu
          templateScope={templateScope}
          promptShortcutSource={promptShortcutSource}
          fileData={fileData}
          fileSourceKind={fileSourceKind}
          enableFileMentions={enableFileMentions}
          onLazyDirectoryOpen={handleLazyDirectoryOpen}
          onFilesActivate={activateFiles}
          searchRemoteFiles={searchRemoteFiles}
          enableIssueMentions={enableIssueMentions}
          repoFullName={githubRepoFullName}
          issuePrData={issuePrData}
          enableSkillMentions={enableSkillMentions}
          skillItems={skillItems}
          skillState={skillState}
          allowedSkillDirs={allowedSkillDirs}
          enableCommandMentions={enableCommandMentions}
          availableCommands={availableCommands}
          enableSessionMentions={enableSessionMentions}
          sessionItems={sessionItems}
          sessionProjectKey={sessionProjectKey}
          commandsEnabled={commandsEnabled}
          enableAgentRoleMentions={enableAgentRoleMentions}
          agentRoleItems={agentRoleItems}
          enableBotMentions={enableBotMentions}
          botItems={botItems}
          attachmentItems={attachmentMentionItems}
          pinAttachmentsOnRoot={pinAttachmentsOnRoot}
          surface={mentionSurface}
          menuSide={menuSide}
          menuAnchor={menuAnchor}
          menuMobileDocked={menuMobileDocked}
          mobilePanelPlacement={mentionPanelPlacement}
        />
      </Mention>
    );
  }
);

CombinedMentionTextarea.displayName = 'CombinedMentionTextarea';

const styles = stylex.create({
  fillRoot: { minHeight: 0, flex: '1 1 0%' },
  fillHeight: { height: '100%' },
  input: { resize: 'none' },
  bareDisabled: { opacity: { default: 1, ':disabled': control.disabledOpacity } },
  root: { width: '100%' },
  label: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    margin: '-1px',
    overflow: 'hidden',
    clip: 'rect(0, 0, 0, 0)',
    whiteSpace: 'nowrap',
    borderWidth: 0,
  },
});
