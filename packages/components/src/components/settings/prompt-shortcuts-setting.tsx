import { getGithubProjectKey } from '@lody/shared/session-visibility';
import { useGithubWorkspaceQuery } from '@/hooks/use-github-workspace';
import { WorkspaceFeatureNotice } from '@/components/workspace-feature-notice';
import { useWorkspaceFeature } from '@/hooks/use-workspace-feature';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { dialog as dialogTokens } from '@lody/ui/dialog/dialog.tokens.stylex';
import { SettingsPageActions, SettingsPageLead, useSettingsPane } from './settings-page-header';
import { SettingsEmptyState, settingsRecordsCard } from './compact-layout';
import { useAtom, useAtomValue } from 'jotai';
import { settingsActionIntentAtom } from '@/atoms';
import { useTranslation } from 'react-i18next';
import { usePostHog } from '@/lib/posthog-context';
import { usePlatformCapability } from '@lody/platform/react';
import { getServerNow, type LocalProjectId, type MachineId, type WorkspaceId } from '@lody/shared';
import {
  getShortcutMentionGate,
  getShortcutMentionScopeIssues,
  type PromptShortcut,
  type PromptShortcutIndexEntry,
} from '@lody/shared/prompt-shortcuts';
import { Plus, Trash2 } from 'lucide-react';
import { Skeleton } from '@lody/ui/skeleton';
import { Spinner } from '@lody/ui/spinner';
import { getAllAgentConfigAtom } from '@/atoms/agents';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { withClassName } from '@/lib/stylex';
import { capturePostHogEvent } from '@/lib/posthog-analytics';
import { runConfirmedAction } from '@/lib/run-confirmed-action';
import { getPromptShortcutAnalyticsProperties } from '@/lib/prompt-shortcut-analytics';
import { usePromptShortcuts } from '../../providers/prompt-shortcut-provider';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useConfirmedForm } from '@/hooks/use-confirmed-form';
import { useDialogExitSnapshot } from '@/hooks/use-dialog-exit-snapshot';
import { useVisibleLocalProjectsFromMachineIndex } from '@/hooks/use-visible-local-projects';
import { useMachineFlockAgentConfigsForMachineIds } from '@/hooks/use-machine-flock-agent-configs';
import { CombinedMentionTextarea } from '@/components/mentions/combined-mention-textarea';
import { getComposerMentionChip } from '@/components/mentions/mention-chips';
import { toPersistedMentionRanges } from '@/components/mentions/mention-persistence';
import type { MentionProjectSource } from '@/components/mentions/mention-project-file-source';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Dialog } from '@/ui/dialog';
import { Dialog as UiDialog } from '@lody/ui/dialog';
import { AlertDialog } from '@/ui/dialog';
import { field } from '@lody/ui/field/field.tokens.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import {
  corner,
  duration,
  ease,
  radius,
  space,
  text as uiText,
} from '@lody/ui/tokens/scales.stylex';
import { Section } from './form-primitives';
import {
  PromptShortcutForm,
  type ShortcutPromptEditorProps,
  type ShortcutScopeOptions,
} from './prompt-shortcut-form';
import { ScopePills } from './prompt-shortcut-scope';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { getLocalProjectVisibilityKey } from '@/lib/visible-local-project-index';
import {
  settingsEditorDialogStyles,
  SETTINGS_EDITOR_DIALOG_WIDTH,
  settingsCatalog as catalog,
  settingsSurface as surface,
} from './surface';
import { settingsType as type } from './type.stylex';

const styles = stylex.create({
  rowMain: {
    alignItems: 'center',
    flexWrap: 'wrap',
    columnGap: space[3],
    rowGap: space[1],
    minHeight: '40px',
    paddingInlineStart: space[4],
    paddingInlineEnd: space[1.5],
    paddingBlock: space[2],
    borderRadius: '0px',
  },
  content: {
    display: 'flex',
    alignItems: 'baseline',
    gap: space[2],
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '220px',
    minWidth: 0,
  },
  command: {
    flexShrink: 0,
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.subheadlineSize,
    fontWeight: type.headingWeight,
    lineHeight: uiText.subheadlineLeading,
    color: colors.label,
  },
  readOnlyCommand: {
    fontSize: uiText.bodySize,
    lineHeight: uiText.bodyLeading,
  },
  slash: {
    fontWeight: 400,
    color: colors.secondaryLabel,
    marginInlineEnd: '1px',
  },
  summary: {
    display: 'inline-flex',
    alignItems: 'baseline',
    gap: space[1.5],
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
  },
  name: {
    flexShrink: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.footnoteSize,
    fontWeight: 400,
    lineHeight: uiText.footnoteLeading,
    color: `color-mix(in oklab, ${colors.label} 82%, ${colors.secondaryLabel})`,
  },
  nameWithDescription: {
    maxWidth: '45%',
  },
  separator: {
    flexShrink: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.tertiaryLabel,
  },
  rowDescription: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.footnoteSize,
    fontWeight: 400,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  badges: {
    display: 'inline-flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
    flexShrink: 0,
    maxWidth: '100%',
    minWidth: 0,
  },
  /**
   * Deleting is the row's second action, so it waits for the pointer or the
   * keyboard to reach the row; a touch screen has no hover and always shows it.
   * The slot keeps its width on every row, so trailing badges never shift.
   */
  reveal: {
    opacity: {
      default: 0,
      [stylex.when.ancestor(':hover')]: 1,
      [stylex.when.ancestor(':focus-within')]: 1,
      '@media (hover: none)': 1,
    },
    pointerEvents: {
      default: 'none',
      [stylex.when.ancestor(':hover')]: 'auto',
      [stylex.when.ancestor(':focus-within')]: 'auto',
      '@media (hover: none)': 'auto',
    },
    transitionProperty: 'opacity',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  actions: { paddingInlineEnd: space[2] },
  deleteSlot: { display: 'flex', justifyContent: 'center', width: '24px' },
  /** The read-only view's identity line: the command, optional name, and badge. */
  identity: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    columnGap: space[2],
    rowGap: space[1],
    minWidth: 0,
  },
  identityBadge: { alignSelf: 'center' },
  description: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    textWrap: 'pretty',
    color: colors.secondaryLabel,
  },
  /** A saved prompt read back: the region rung, the editor's own type, no edge. */
  promptText: {
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    fontSize: uiText.bodySize,
    lineHeight: uiText.bodyLeading,
    color: colors.label,
  },
  /**
   * The prompt field is the composer's mention textarea, so it is given the
   * well by hand: the recess, and the ring on `:focus-within` because the
   * element that takes focus is the textarea inside it.
   *
   * A mention chip covers the textarea's glyphs with `--mention-chip-surface`,
   * which has to be opaque and equal to what shows through the well. The well is
   * translucent ink over the dialog. Two native background layers paint that
   * same composition over an opaque dialog backdrop, independent of the
   * well's alpha and the active palette.
   */
  promptWell: {
    boxSizing: 'border-box',
    width: '100%',
    paddingInline: space[3],
    paddingBlock: '10px',
    backgroundColor: field.background,
    boxShadow: {
      default: field.well,
      ':focus-within': `inset 0 0 0 ${field.ringWidth} ${field.ring}`,
    },
    borderRadius: radius.medium,
    cornerShape: corner.round,
    '--mention-chip-surface': dialogTokens.background,
    '--mention-chip-overlay': `linear-gradient(${field.background},${field.background})`,
  },
  promptInput: {
    boxShadow: { default: null, ':focus-visible': 'none' },
    minHeight: '112px',
    width: '100%',
    padding: 0,
    borderWidth: 0,
    outline: 'none',
    fontSize: uiText.bodySize,
    lineHeight: uiText.bodyLeading,
    color: colors.label,
    '::placeholder': { color: colors.tertiaryLabel },
  },
});

/**
 * Returns whether the human-readable name conveys something beyond the command
 * slug itself (e.g. CJK titles or distinct aliases vs. `Fact Check` / `fact-check`).
 */
export function hasDistinctPromptName(name: string, slug: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  const normalized = trimmed
    .toLowerCase()
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized !== slug.toLowerCase();
}

/** The row the delete action waits on: its hover and focus reveal it. */
const ROW_MARKER = stylex.props(stylex.defaultMarker()).className;

export function PromptShortcutsSetting() {
  const allowed = useWorkspaceFeature('shortcuts');
  const state = usePromptShortcuts();
  if (!allowed) return <WorkspaceFeatureNotice feature="shortcuts" />;
  return (
    <PromptShortcutsSettingContent
      key={
        state.runtime
          ? JSON.stringify([state.runtime.workspaceId, state.runtime.userId])
          : 'unavailable'
      }
      state={state}
    />
  );
}

/** Drafts and late async reads must not survive an account/workspace switch. */
function PromptShortcutsSettingContent({
  state,
}: {
  state: ReturnType<typeof usePromptShortcuts>;
}) {
  const { t } = useTranslation();
  const postHog = usePostHog();
  const { runtime, entries, loading, canWrite } = state;
  const scope = useShortcutScopeOptions(runtime?.workspaceId);
  const [editor, setEditor] = useState<{
    value: PromptShortcut;
    base: PromptShortcutIndexEntry | null;
  } | null>(null);
  const { shown: shownEditor, onOpenChangeComplete } = useDialogExitSnapshot(editor);
  const settingsPane = useSettingsPane();
  const [removal, setRemoval] = useState<PromptShortcutIndexEntry | null>(null);
  const [busy, setBusy] = useState(false);
  const saveForm = useConfirmedForm();
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const edit = async (entry: PromptShortcutIndexEntry) => {
    if (!runtime) return;
    setBusy(true);
    try {
      setEditor({ value: await runtime.read(entry), base: entry });
    } catch (error) {
      console.warn('Failed to read Prompt Shortcut', error);
    } finally {
      setBusy(false);
    }
  };
  const create = () => {
    if (!runtime || !canWrite) return;
    const now = getServerNow();
    setEditor({
      base: null,
      value: {
        v: 1,
        id: crypto.randomUUID(),
        revision: crypto.randomUUID(),
        workspaceId: runtime.workspaceId,
        ownerUserId: runtime.userId,
        name: '',
        slug: '',
        prompt: '',
        scope: {},
        mentions: [],
        createdAt: now,
        updatedAt: now,
      },
    });
  };
  const owned = canWrite && shownEditor ? shownEditor.value.ownerUserId === runtime?.userId : false;
  const [actionIntent, setActionIntent] = useAtom(settingsActionIntentAtom);
  useEffect(() => {
    if (!actionIntent || actionIntent.action.tab !== 'prompt-shortcuts') return;
    if (!actionIntent.action.create || !canWrite) {
      setActionIntent(null);
      return;
    }
    if (!runtime) return;
    setActionIntent(null);
    create();
  });
  return (
    <div {...stylex.props(surface.container)}>
      <SettingsPageLead>
        {t('settings.promptShortcuts.intro', 'Saved Prompts you can call with a slash command.')}
      </SettingsPageLead>

      <PromptShortcutsList
        entries={entries}
        options={scope.options}
        currentUserId={runtime?.userId ?? null}
        loading={loading}
        busy={busy}
        canCreate={!!runtime && canWrite}
        onCreate={create}
        onOpen={(entry) => void edit(entry)}
        onDelete={setRemoval}
      />

      <Dialog.Root
        open={!!editor && !!runtime}
        onOpenChange={(open) => {
          if (!open) setEditor(null);
        }}
        onOpenChangeComplete={onOpenChangeComplete}
      >
        <Dialog.Content
          width={SETTINGS_EDITOR_DIALOG_WIDTH}
          centerOn={settingsPane}
          xstyle={settingsEditorDialogStyles.panel}
        >
          <Dialog.Header>
            <Dialog.Title>
              {!shownEditor?.base
                ? t('settings.promptShortcuts.new', 'New Prompt')
                : owned
                  ? t('settings.promptShortcuts.edit', 'Edit Prompt')
                  : t('settings.promptShortcuts.view', 'Prompt')}
            </Dialog.Title>
            <Dialog.Description>
              {owned
                ? t(
                    'settings.promptShortcuts.editorHelp',
                    'Saved to this workspace and sent as one message.'
                  )
                : !canWrite
                  ? t('settings.promptShortcuts.readOnly', 'Read-only')
                  : t(
                      'settings.promptShortcuts.readOnlyHelp',
                      'Shared by another member. Only its author can change it.'
                    )}
            </Dialog.Description>
          </Dialog.Header>
          {shownEditor && runtime ? (
            owned ? (
              <ShortcutEditor
                key={shownEditor.value.id}
                initial={shownEditor.value}
                isNew={!shownEditor.base}
                scope={scope}
                onCancel={() => setEditor(null)}
                onSave={async (value) => {
                  if (!canWrite) return;
                  const { base } = shownEditor;
                  setEditor(null);
                  void saveForm(
                    async () => {
                      await runtime.save({
                        value: {
                          ...value,
                          revision: crypto.randomUUID(),
                          updatedAt: getServerNow(),
                        },
                        base,
                        bodyDocId: base ? base.bodyDocId : value.id,
                      });
                      capturePostHogEvent(
                        postHog,
                        base ? 'prompt_shortcut/updated' : 'prompt_shortcut/created',
                        getPromptShortcutAnalyticsProperties(value, value.mentions.length)
                      );
                    },
                    {
                      failureTitle: t('common.saveNamedFailed', { name: value.name }),
                      reopen: () => {
                        if (editorRef.current) return false;
                        setEditor({ value, base });
                        return true;
                      },
                    }
                  );
                }}
              />
            ) : (
              <PromptShortcutReadOnlyView
                shortcut={shownEditor.value}
                options={scope.options}
                onClose={() => setEditor(null)}
              />
            )
          ) : null}
        </Dialog.Content>
      </Dialog.Root>

      <AlertDialog.Root
        open={!!removal}
        onOpenChange={(open) => {
          if (!open) setRemoval(null);
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>
              {t('settings.promptShortcuts.deleteTitle', 'Delete Prompt')}
            </AlertDialog.Title>
            <AlertDialog.Description>
              {t('settings.promptShortcuts.deleteHelp', {
                defaultValue:
                  'Delete “{{name}}”? Prompts already inserted into drafts or sent messages are unchanged.',
                name: removal?.name ?? '',
              })}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('common.cancel', 'Cancel')}</AlertDialog.Cancel>
            <Button
              disabled={!canWrite}
              variant="destructive"
              onClick={() => {
                if (!runtime || !removal || !canWrite) return;
                const deleted = removal;
                setRemoval(null);
                void runConfirmedAction(
                  t,
                  async () => {
                    await runtime.remove(deleted);
                    capturePostHogEvent(
                      postHog,
                      'prompt_shortcut/deleted',
                      getPromptShortcutAnalyticsProperties(
                        deleted,
                        deleted.dependencySummary.length
                      )
                    );
                  },
                  { failureTitle: t('common.removeNamedFailed', { name: deleted.name }) }
                );
              }}
            >
              {t('common.delete', 'Delete')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </div>
  );
}

/**
 * The catalog, including the Shortcuts that cannot run right now.
 *
 * Settings is where a Shortcut gets FIXED, so a row that vanishes when its
 * machine sleeps is a row nobody can repair — unlike the `/` menu, which shows
 * only what the current chat can actually call.
 */
export function PromptShortcutsList({
  entries,
  options,
  currentUserId,
  loading,
  busy,
  canCreate,
  onCreate,
  onOpen,
  onDelete,
}: {
  entries: readonly PromptShortcutIndexEntry[];
  options?: ShortcutScopeOptions;
  currentUserId: string | null;
  loading: boolean;
  busy: boolean;
  canCreate: boolean;
  onCreate: () => void;
  onOpen: (entry: PromptShortcutIndexEntry) => void;
  onDelete: (entry: PromptShortcutIndexEntry) => void;
}) {
  const { t } = useTranslation();
  const sortedEntries = useMemo(
    () => [...entries].sort((a, b) => a.slug.localeCompare(b.slug)),
    [entries]
  );
  const addLabel = t('settings.promptShortcuts.new', 'New Prompt');
  const showEmpty = sortedEntries.length === 0 && !loading;
  const addButton = (
    <Button size="small" variant="secondary" disabled={!canCreate || busy} onClick={onCreate}>
      <Plus {...stylex.props(catalog.icon)} size={14} strokeWidth={1.75} absoluteStrokeWidth />
      {addLabel}
    </Button>
  );
  return (
    <>
      <SettingsPageActions>
        {loading ? (
          <span role="status" {...stylex.props(catalog.syncing)}>
            <Spinner size="small" aria-hidden="true" />
            {t('common.loading', 'Loading…')}
          </span>
        ) : null}
        {showEmpty ? null : addButton}
      </SettingsPageActions>

      {sortedEntries.length === 0 ? (
        showEmpty ? (
          <SettingsEmptyState
            title={t('settings.promptShortcuts.empty', 'No saved Prompts yet')}
            action={addButton}
          />
        ) : (
          <div aria-hidden="true" {...stylex.props(settingsRecordsCard)}>
            {[128, 184, 152].map((width, index) => (
              <div key={width} {...stylex.props(surface.line, index > 0 && surface.lineRuled)}>
                <div {...stylex.props(catalog.rowMain, styles.rowMain)}>
                  <Skeleton width={width} height={12} />
                </div>
              </div>
            ))}
          </div>
        )
      ) : (
        <div {...stylex.props(settingsRecordsCard)}>
          {sortedEntries.map((entry, index) => (
            <div key={entry.id} {...stylex.props(surface.line, index > 0 && surface.lineRuled)}>
              <PromptShortcutRow
                entry={entry}
                options={options}
                canManage={canCreate && entry.ownerUserId === currentUserId}
                busy={busy}
                onOpen={() => onOpen(entry)}
                onDelete={() => onDelete(entry)}
              />
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/**
 * One catalog row: a line of the catalog's card, not a card of its own.
 *
 * Leads with the `/command` a caller types, paired with a distinct human name
 * and one-line description when present, and trailing badges for scope,
 * read-only ownership, or out-of-scope reference warnings.
 */
export function PromptShortcutRow({
  entry,
  options,
  canManage,
  busy,
  onOpen,
  onDelete,
}: {
  entry: PromptShortcutIndexEntry;
  options?: ShortcutScopeOptions;
  canManage: boolean;
  busy: boolean;
  onOpen: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const outOfScope = entry.dependencySummary.some(
    (target) => getShortcutMentionScopeIssues(entry.scope, target).length > 0
  );
  const hasScope = Boolean(entry.scope.project || entry.scope.machineId || entry.scope.providerKey);
  const hasBadges = !canManage || outOfScope || hasScope;
  const showName = hasDistinctPromptName(entry.name, entry.slug);
  const description = entry.description?.trim();
  return (
    <div {...withClassName(stylex.props(catalog.row, surface.pressableLine), ROW_MARKER)}>
      <button
        type="button"
        onClick={onOpen}
        disabled={busy}
        aria-label={canManage ? t('common.edit', 'Edit') : t('common.view', 'View')}
        {...stylex.props(catalog.rowMain, styles.rowMain)}
      >
        <span {...stylex.props(styles.content)}>
          <span {...stylex.props(styles.command)}>
            <span {...stylex.props(styles.slash)}>/</span>
            <bdi>{entry.slug}</bdi>
          </span>
          {showName || description ? (
            <span {...stylex.props(styles.summary)}>
              {showName ? (
                <span
                  {...stylex.props(styles.name, Boolean(description) && styles.nameWithDescription)}
                  title={entry.name}
                >
                  <bdi>{entry.name}</bdi>
                </span>
              ) : null}
              {showName && description ? (
                <span aria-hidden="true" {...stylex.props(styles.separator)}>
                  ·
                </span>
              ) : null}
              {description ? (
                <span {...stylex.props(styles.rowDescription)} title={description}>
                  {description}
                </span>
              ) : null}
            </span>
          ) : null}
        </span>
        {hasBadges ? (
          <span {...stylex.props(styles.badges)}>
            {outOfScope ? (
              <Badge tone="warning">
                {t('settings.promptShortcuts.needsAttention', 'A reference is outside this scope')}
              </Badge>
            ) : null}
            {canManage ? null : (
              <Badge>{t('settings.promptShortcuts.readOnly', 'Read-only')}</Badge>
            )}
            {hasScope ? <ScopePills scope={entry.scope} options={options} /> : null}
          </span>
        ) : null}
      </button>
      <div {...stylex.props(catalog.actions, styles.actions)}>
        <span {...stylex.props(styles.deleteSlot, styles.reveal)}>
          {canManage ? <DeletePromptButton disabled={busy} onDelete={onDelete} /> : null}
        </span>
      </div>
    </div>
  );
}

/**
 * Row delete button: neutral on row hover and destructive only when the
 * pointer or focus reaches the delete button itself.
 */
function DeletePromptButton({ disabled, onDelete }: { disabled: boolean; onDelete: () => void }) {
  const { t } = useTranslation();
  const [armed, setArmed] = useState(false);
  const label = t('settings.promptShortcuts.delete', 'Delete Prompt');
  return (
    <Button
      type="button"
      size="mini"
      icon
      variant="ghost"
      tone={armed ? 'destructive' : 'neutral'}
      disabled={disabled}
      aria-label={label}
      title={label}
      onPointerEnter={() => setArmed(true)}
      onPointerLeave={() => setArmed(false)}
      onFocus={() => setArmed(true)}
      onBlur={() => setArmed(false)}
      onClick={onDelete}
    >
      <Trash2 {...stylex.props(catalog.icon)} size={14} strokeWidth={1.6} absoluteStrokeWidth />
    </Button>
  );
}

/**
 * Someone else's Shortcut in this workspace.
 *
 * Read-only because only its author may change it (a copy-to-mine action is not
 * built yet). Rendered with the editor's own sections so the same Shortcut looks
 * like the same thing whether or not you own it.
 */
export function PromptShortcutReadOnlyView({
  shortcut,
  options,
  onClose,
  className,
}: {
  shortcut: PromptShortcut;
  options?: ShortcutScopeOptions;
  onClose: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const { openSettings } = useOpenSettings();
  const showName = hasDistinctPromptName(shortcut.name, shortcut.slug);
  return (
    <div {...withClassName(stylex.props(catalog.editorForm), className)}>
      <div {...withClassName(stylex.props(catalog.editorBody), 'scrollbar-pro')}>
        <div {...stylex.props(styles.identity)}>
          <span {...stylex.props(styles.command, styles.readOnlyCommand)}>
            <span {...stylex.props(styles.slash)}>/</span>
            <bdi>{shortcut.slug}</bdi>
          </span>
          {showName ? (
            <span {...stylex.props(styles.name)} title={shortcut.name}>
              <bdi>{shortcut.name}</bdi>
            </span>
          ) : null}
          <Badge className={stylex.props(styles.identityBadge).className}>
            {t('settings.promptShortcuts.readOnly', 'Read-only')}
          </Badge>
        </div>
        {shortcut.description ? (
          <p {...stylex.props(styles.description)}>{shortcut.description}</p>
        ) : null}
        <Section title={t('settings.promptShortcuts.scope', 'Applies to')}>
          <ScopePills
            scope={shortcut.scope}
            options={options}
            showUnscoped
            onOpen={{
              project: (project) => {
                if (project.kind === 'local') {
                  openSettings('projects', {
                    machineId: project.machineId as MachineId,
                    projectKey: getLocalProjectVisibilityKey(
                      project.machineId as MachineId,
                      project.id
                    ),
                  });
                } else {
                  openSettings('projects', { projectKey: getGithubProjectKey(project.repository) });
                }
              },
              machine: (machineId) =>
                openSettings('machines', { machineId: machineId as MachineId }),
              agent: () =>
                openSettings('agents', {
                  machineId: (shortcut.scope.machineId as MachineId | undefined) ?? undefined,
                }),
            }}
          />
        </Section>
        <Section title={t('settings.promptShortcuts.prompt', 'Prompt')}>
          {/* Same type as the editor's own prompt field: one Shortcut should not
              look like two different things depending on who opened it. */}
          <div {...stylex.props(surface.formBlock, styles.promptText)}>{shortcut.prompt}</div>
        </Section>
      </div>
      <UiDialog.Footer>
        <Button type="button" variant="secondary" onClick={onClose}>
          {t('common.close', 'Close')}
        </Button>
      </UiDialog.Footer>
    </div>
  );
}

/**
 * Everything the scope axes can be set to, resolved once for the whole panel.
 *
 * The list needs the same labels as the editor's selectors — a row that printed
 * a raw machine id next to a selector that prints its name is two different
 * answers to one question.
 */
function useShortcutScopeOptions(workspaceIdInput?: string) {
  const workspaceId = workspaceIdInput as WorkspaceId | undefined;
  const machineIndex = useVisibleMachineMetas(workspaceId ? { workspaceId } : undefined);
  const machineIds = useMemo(() => [...machineIndex.machines.keys()], [machineIndex.machines]);
  useMachineFlockAgentConfigsForMachineIds(machineIds);
  const { projects } = useVisibleLocalProjectsFromMachineIndex(
    machineIndex,
    workspaceId ? { workspaceId } : undefined
  );
  const configs = useAtomValue(getAllAgentConfigAtom);
  const repositories = useGithubWorkspaceQuery(
    cloudOperations.github.getWorkspaceRepositories,
    workspaceId ? { workspaceId } : 'skip'
  );
  const providers = useMemo(
    () =>
      new Map(
        configs
          .filter((config) => machineIndex.machines.has(config.machineId))
          .map((config) => [`${config.cliType}:${config.agentType}`, config])
      ),
    [configs, machineIndex.machines]
  );
  const options: ShortcutScopeOptions = {
    projects: [
      ...(repositories ?? []).map((repo) => ({
        value: { kind: 'github' as const, repository: repo.fullName },
        label: repo.fullName,
      })),
      ...[...projects.values()].map(({ project, machine }) => ({
        value: { kind: 'local' as const, id: project.id, machineId: machine.id },
        label: `${project.name} · ${machine.name}`,
      })),
    ],
    machines: [...machineIndex.machines.values()].map((machine) => ({
      value: machine.id,
      label: machine.name,
    })),
    providers: [...providers].map(([value, config]) => ({ value, label: config.name })),
  };
  return { options, providers, repositories, workspaceId };
}

type ShortcutScopeData = ReturnType<typeof useShortcutScopeOptions>;

/**
 * The editor, wired to this workspace's mention sources.
 *
 * The prompt field is the composer's own mention textarea in template mode:
 * `@` / `$` / `#` complete from what "Applies to" allows, and the semantic
 * target is frozen at selection instead of re-parsed from a label at save time.
 */
function ShortcutEditor({
  scope,
  ...props
}: {
  initial: PromptShortcut;
  isNew: boolean;
  scope: ShortcutScopeData;
  className?: string;
  onCancel(): void;
  onSave(value: PromptShortcut): Promise<void>;
}) {
  const allowMachineSelection = usePlatformCapability('remoteMachines');
  const { options, providers, repositories, workspaceId } = scope;
  const renderPrompt = (editor: ShortcutPromptEditorProps) => {
    const { project } = editor.scope;
    const mentionSource: MentionProjectSource | undefined =
      getShortcutMentionGate('file', editor.scope).enabled && project
        ? project.kind === 'github'
          ? {
              kind: 'github',
              repoFullName: project.repository,
              isPublic:
                repositories?.find((repo) => repo.fullName === project.repository)?.private ===
                false,
            }
          : {
              kind: 'local',
              workspaceId: workspaceId as WorkspaceId,
              machineId: project.machineId as MachineId,
              localProjectId: project.id as LocalProjectId,
            }
        : undefined;
    const config = editor.scope.providerKey ? providers.get(editor.scope.providerKey) : undefined;
    return (
      <ShortcutPromptField
        editor={editor}
        mentionSource={mentionSource}
        disabled={false}
        skillAgent={
          config
            ? {
                magpieGatewayUrl: config.magpieGatewayUrl,
                cliType: config.cliType,
                agentType: config.agentType,
                machineId: editor.scope.machineId,
              }
            : undefined
        }
      />
    );
  };
  return (
    <PromptShortcutForm
      {...props}
      allowMachineSelection={allowMachineSelection}
      options={options}
      renderPrompt={renderPrompt}
    />
  );
}

/**
 * The prompt field: the composer's own mention textarea, in template mode.
 *
 * Exported so Storybook renders the field that ships rather than a plain
 * textarea — the chip cover colour has to match the surface behind it, and that
 * is only visible in the real thing.
 */
export function ShortcutPromptField({
  editor,
  mentionSource,
  skillAgent,
  disabled,
}: {
  editor: ShortcutPromptEditorProps;
  mentionSource?: MentionProjectSource;
  skillAgent?: React.ComponentProps<typeof CombinedMentionTextarea>['skillAgent'];
  disabled: boolean;
}) {
  const { t } = useTranslation();
  return (
    <CombinedMentionTextarea
      // Scope owns the candidate sources, so a change rebuilds them; the draft's
      // own ranges come back through `persistedMentions`.
      key={JSON.stringify(editor.scope)}
      id="shortcut-prompt"
      aria-label={t('settings.promptShortcuts.prompt', 'Prompt')}
      placeholder={t(
        'settings.promptShortcuts.promptPlaceholder',
        'Write the prompt you would otherwise retype. @ mentions a file or Role, $ a skill, # an issue.'
      )}
      value={editor.value}
      onValueChange={editor.onValueChange}
      templateScope={editor.scope}
      mentionSource={mentionSource}
      persistedMentions={editor.initialRanges}
      getMentionChip={getComposerMentionChip}
      commandsEnabled={false}
      disabled={disabled}
      rows={4}
      // A value holder, so the well every other field in the form is.
      appearance="bare"
      containerXstyle={styles.promptWell}
      // The wrapper owns this field's focus ring; suppress the shell's global
      // inset focus shadow on the textarea inside it.
      className="input-scrollbar"
      xstyle={styles.promptInput}
      skillAgent={skillAgent}
      onMentionRangesChange={(ranges) => editor.onRangesChange(toPersistedMentionRanges(ranges))}
    />
  );
}
