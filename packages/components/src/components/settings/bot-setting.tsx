import * as stylex from '@stylexjs/stylex';
import {
  DEFAULT_BOT_NAME,
  DEFAULT_BOT_SOUL_TONE,
  MEMORY_SOUL_FILE,
  buildDefaultSoulMarkdown,
  isLodyMemoryBinding,
  resolveBotChildPermissionPolicy,
  type BotChildPermissionPolicy,
  type MachineId,
  type MemoryBinding,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue, useSetAtom } from 'jotai';
import { ArrowUpRight, Laptop, Sparkles, SquarePen } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom, settingsDialogOpenAtom } from '@/atoms';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { BotAvatarPicker, BotSoulField } from '@/components/bot/bot-form-primitives';
import {
  saveBotProfileAndTitle,
  syncBotAvatarMutation,
  useResetBotConversation,
} from '@/components/bot/bot-session-lifecycle';
import { SwitchBotMachineDialog } from '@/components/bot/switch-bot-machine-dialog';
import { useBotRunConfigSummary } from '@/components/bot/bot-run-config';
import { LodyBotMascot } from '@/components/bot/lody-bot-icon';
import { MemoryBindingPicker } from '@/components/memory/memory-binding-picker';
import {
  useEffectiveOnlineMachineIds,
  useMachineOnlineStatus,
} from '@/hooks/use-machine-online-status';
import {
  createBotMemoryRepo,
  resolveMemoryRepoTargetMachineId,
  useMemoryRepoActions,
  useMemoryRepos,
} from '@/hooks/use-memory-catalog';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import {
  resolveBotAvatarUrl,
  useWorkspaceBotActions,
  useWorkspaceBotsCatalog,
} from '@/hooks/use-workspace-bots-catalog';
import { toast } from '@/lib/toast';
import { settingContainerClass } from '.';
import { CompactRow, CompactSection } from './compact-layout';
import { SettingsPageActions, SettingsPageLead } from './settings-page-header';
import { settingsSurface as surface } from './surface';

const styles = stylex.create({
  nameInputWrap: {
    width: 'min(280px, 100%)',
  },
  soulRow: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    minWidth: 0,
    paddingInline: space[4],
    paddingBlock: space[2],
  },
  soulLabel: {
    display: 'block',
  },
  promptWrap: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    width: '100%',
    minWidth: 0,
  },
  promptTextarea: {
    minHeight: 140,
    resize: 'vertical',
  },
  soulStatusRow: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  soulHelperNote: {
    margin: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  memoryPickerWrap: {
    width: 'min(400px, 100%)',
  },
  resetFieldRow: {
    display: 'flex',
    justifyContent: 'flex-end',
  },
  footerRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[2],
    paddingBlock: space[3],
  },
  metaValue: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  machineRowActions: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    flexWrap: 'wrap',
  },
  emptyCard: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    textAlign: 'center',
    gap: space[3],
    paddingBlock: space[6],
    paddingInline: space[4],
  },
  emptyTitle: {
    margin: 0,
    fontSize: text.titleSize,
    lineHeight: text.titleLeading,
    fontWeight: 600,
    textWrap: 'balance',
    color: colors.label,
  },
  emptyBody: {
    margin: 0,
    maxWidth: 380,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    textWrap: 'pretty',
    color: colors.secondaryLabel,
  },
});

const AVATAR_DATA_ATTRS = {
  input: 'data-bot-settings-avatar-input',
  button: 'data-bot-settings-avatar-btn',
  preview: 'data-bot-settings-avatar-preview',
  defaultImg: 'data-bot-settings-avatar-default',
  upload: 'data-bot-settings-upload-btn',
} as const;

const SOUL_DATA_ATTRS = {
  input: 'data-bot-settings-soul-input',
  reset: 'data-bot-settings-soul-reset',
} as const;

const noopMemoryChange = () => {};

interface BotSettingViewProps {
  readonly hasBot: boolean;
  readonly initialName: string;
  readonly initialSoul: string;
  readonly soulLoading?: boolean;
  readonly soulDisabled?: boolean;
  readonly soulHelperNote?: string | null;
  readonly initialAvatarUrl: string | null;
  readonly initialMemoryBinding?: MemoryBinding | null;
  readonly memoryBinding?: MemoryBinding | null;
  readonly onMemoryBindingChange?: (next: MemoryBinding | undefined) => void;
  readonly onCreateMemory?: (name: string) => Promise<void>;
  readonly targetMachineId?: MachineId | null;
  readonly machineName?: string | null;
  readonly agentName?: string | null;
  readonly modelSummary?: string | null;
  readonly childPermissionPolicy?: BotChildPermissionPolicy;
  readonly onChildPermissionPolicyChange?: (policy: BotChildPermissionPolicy) => void;
  readonly saving?: boolean;
  readonly creatingNewConversation?: boolean;
  readonly onSave: (next: {
    name: string;
    soul: string;
    avatarUrl: string | null;
  }) => Promise<void> | void;
  readonly onNewConversation?: () => void;
  readonly onSwitchMachine?: () => void;
  readonly onOpenBot?: () => void;
  readonly onStartOnboarding?: () => void;
}

/** Pure Bot settings editor for avatar, name, `SOUL.md`, memory binding, and runtime summary. */
export function BotSettingView({
  hasBot,
  initialName,
  initialSoul,
  soulLoading = false,
  soulDisabled = false,
  soulHelperNote,
  initialAvatarUrl,
  initialMemoryBinding,
  memoryBinding,
  onMemoryBindingChange,
  onCreateMemory,
  targetMachineId,
  machineName,
  agentName,
  modelSummary,
  childPermissionPolicy = 'bypass',
  onChildPermissionPolicyChange,
  saving = false,
  creatingNewConversation = false,
  onSave,
  onNewConversation,
  onSwitchMachine,
  onOpenBot,
  onStartOnboarding,
}: BotSettingViewProps) {
  const { t } = useTranslation();
  const defaultSoulTone = t('bot.soul.defaultTone', DEFAULT_BOT_SOUL_TONE);
  const resolvedInitialName = initialName.trim() || DEFAULT_BOT_NAME;
  const defaultSoul = useMemo(
    () => buildDefaultSoulMarkdown({ name: resolvedInitialName, tone: defaultSoulTone }),
    [defaultSoulTone, resolvedInitialName]
  );
  const [name, setName] = useState(initialName);
  const [soul, setSoul] = useState(initialSoul);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(initialAvatarUrl);
  const memoryBindingId = memoryBinding?.memoryId ?? null;

  useEffect(() => {
    setName(initialName);
    setAvatarUrl(initialAvatarUrl);
  }, [initialAvatarUrl, initialName]);

  useEffect(() => {
    setSoul(initialSoul);
  }, [initialSoul, memoryBindingId]);

  const normalizedName = name.trim() || DEFAULT_BOT_NAME;
  const normalizedAvatar = avatarUrl?.trim() || null;

  const isDirty =
    normalizedName !== resolvedInitialName ||
    (!soulLoading && !soulDisabled && soul !== initialSoul) ||
    normalizedAvatar !== (initialAvatarUrl?.trim() || null) ||
    memoryBindingId !== (initialMemoryBinding?.memoryId ?? null);

  const handleSubmit = () => {
    if (saving || !isDirty) return;
    void onSave({
      name: normalizedName,
      soul,
      avatarUrl: normalizedAvatar,
    });
  };

  if (!hasBot) {
    return (
      <div className={settingContainerClass} data-testid="bot-settings">
        <SettingsPageLead>
          {t(
            'settings.bot.description',
            'Customize your personal assistant’s avatar, name, and instructions.'
          )}
        </SettingsPageLead>
        <CompactSection boxed>
          <div {...stylex.props(styles.emptyCard)}>
            <LodyBotMascot size={72} />
            <h3 {...stylex.props(styles.emptyTitle)}>
              {t('settings.bot.emptyTitle', 'Set up your personal assistant')}
            </h3>
            <p {...stylex.props(styles.emptyBody)}>
              {t(
                'settings.bot.emptyBody',
                'Give your assistant a name, avatar, and instructions to start dispatching work across your machines and projects.'
              )}
            </p>
            {onStartOnboarding ? (
              <Button variant="primary" data-bot-settings-setup="" onClick={onStartOnboarding}>
                <Sparkles size={14} aria-hidden="true" />
                {t('settings.bot.startSetup', 'Set up assistant')}
              </Button>
            ) : null}
          </div>
        </CompactSection>
      </div>
    );
  }

  return (
    <div className={settingContainerClass} data-testid="bot-settings">
      <SettingsPageLead>
        {t(
          'settings.bot.description',
          'Customize your personal assistant’s avatar, name, and instructions.'
        )}
      </SettingsPageLead>
      {onOpenBot ? (
        <SettingsPageActions>
          <Button variant="ghost" size="small" onClick={onOpenBot} data-bot-settings-open="">
            {t('settings.bot.openChat', 'Open chat')}
            <ArrowUpRight size={14} aria-hidden="true" />
          </Button>
        </SettingsPageActions>
      ) : null}

      <CompactSection title={t('settings.bot.profileSection', 'Identity')}>
        <CompactRow
          label={t('settings.bot.avatarLabel', 'Avatar')}
          helper={t(
            'settings.bot.avatarHelper',
            'Shown in the sidebar, header, and conversation bubbles with a circular frame.'
          )}
        >
          <BotAvatarPicker
            avatarUrl={normalizedAvatar}
            alt={normalizedName}
            onChange={setAvatarUrl}
            size="small"
            layout="row"
            defaultVariant="idle"
            allowReset={false}
            dataAttrs={AVATAR_DATA_ATTRS}
          />
        </CompactRow>

        <CompactRow
          label={t('settings.bot.nameLabel', 'Name')}
          helper={t('settings.bot.nameHelper', 'Displayed in the sidebar and conversation header.')}
        >
          <div {...stylex.props(styles.nameInputWrap)}>
            <Input
              value={name}
              maxLength={40}
              placeholder={DEFAULT_BOT_NAME}
              aria-label={t('settings.bot.nameLabel', 'Name')}
              data-bot-settings-name-input=""
              onChange={(event) => setName(event.target.value)}
            />
          </div>
        </CompactRow>

        <BotSoulField
          id="bot-settings-soul"
          value={soul}
          onChange={setSoul}
          defaultSoul={defaultSoul}
          rows={6}
          loading={soulLoading}
          disabled={soulDisabled}
          textareaXstyle={styles.promptTextarea}
          dataAttrs={SOUL_DATA_ATTRS}
          renderField={({ id, label, hint, loading, resetButton, control }) => (
            <div {...stylex.props(styles.soulRow)} data-bot-settings-soul-row="">
              <div {...stylex.props(surface.rowText)}>
                <label htmlFor={id} {...stylex.props(surface.rowLabel, styles.soulLabel)}>
                  {label}
                </label>
                {hint ? <p {...stylex.props(surface.rowHelper)}>{hint}</p> : null}
              </div>
              <div {...stylex.props(styles.promptWrap)}>
                {loading ? (
                  <span {...stylex.props(styles.soulStatusRow)}>
                    <Spinner size="small" />
                    <span>{t('common.loading', 'Loading...')}</span>
                  </span>
                ) : null}
                {control}
                {soulHelperNote ? (
                  <p {...stylex.props(styles.soulHelperNote)}>{soulHelperNote}</p>
                ) : null}
                {resetButton ? (
                  <div {...stylex.props(styles.resetFieldRow)}>{resetButton}</div>
                ) : null}
              </div>
            </div>
          )}
        />

        <CompactRow
          alignTop
          label={t('bot.memory.sectionTitle', 'Memory')}
          helper={t(
            'bot.memory.editHint',
            'Choose the Lody Memory repository mounted to this Bot.'
          )}
        >
          <div {...stylex.props(styles.memoryPickerWrap)}>
            <MemoryBindingPicker
              value={memoryBinding}
              onChange={onMemoryBindingChange ?? noopMemoryChange}
              machineId={targetMachineId}
              disabled={saving}
              onCreateNew={onCreateMemory}
            />
          </div>
        </CompactRow>

        <div {...stylex.props(styles.footerRow)}>
          <Button
            variant="primary"
            size="small"
            disabled={!isDirty || saving}
            data-bot-settings-save=""
            onClick={handleSubmit}
          >
            {saving ? <Spinner size="small" /> : null}
            {t('common.save', 'Save')}
          </Button>
        </div>
      </CompactSection>

      {machineName || agentName || modelSummary || onNewConversation ? (
        <CompactSection title={t('settings.bot.runtimeSection', 'Runtime')}>
          {machineName ? (
            <CompactRow label={t('bot.onboarding.machineLabel', 'Machine')}>
              <div {...stylex.props(styles.machineRowActions)}>
                <span {...stylex.props(styles.metaValue)}>
                  <Laptop size={13} aria-hidden="true" />
                  {machineName}
                </span>
                {onSwitchMachine ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="small"
                    data-bot-settings-switch-machine=""
                    onClick={onSwitchMachine}
                  >
                    {t('bot.switchMachine.action', 'Change machine')}
                  </Button>
                ) : null}
              </div>
            </CompactRow>
          ) : null}
          {agentName ? (
            <CompactRow label={t('bot.onboarding.agentLabel', 'Lody Agent')}>
              <span {...stylex.props(styles.metaValue)}>{agentName}</span>
            </CompactRow>
          ) : null}
          {modelSummary ? (
            <CompactRow
              label={t('chat.runConfig.modelLabel', 'Model')}
              helper={t(
                'bot.runConfig.sharedHelper',
                'Shared across main chat and all connected channels. Quick-switch it anytime from the chat bar.'
              )}
            >
              <span {...stylex.props(styles.metaValue)}>{modelSummary}</span>
            </CompactRow>
          ) : null}
          {onChildPermissionPolicyChange ? (
            <CompactRow label={t('settings.bot.childPermissionsLabel', 'Child task permissions')}>
              <div {...stylex.props(styles.machineRowActions)} role="radiogroup">
                <Button
                  type="button"
                  size="small"
                  variant={childPermissionPolicy === 'bypass' ? 'primary' : 'secondary'}
                  aria-pressed={childPermissionPolicy === 'bypass'}
                  data-bot-settings-child-perm-bypass=""
                  onClick={() => {
                    if (childPermissionPolicy !== 'bypass') {
                      onChildPermissionPolicyChange('bypass');
                    }
                  }}
                >
                  {t('settings.bot.childPermissionsBypass', 'Bypass')}
                </Button>
                <Button
                  type="button"
                  size="small"
                  variant={childPermissionPolicy === 'ask' ? 'primary' : 'secondary'}
                  aria-pressed={childPermissionPolicy === 'ask'}
                  data-bot-settings-child-perm-ask=""
                  onClick={() => {
                    if (childPermissionPolicy !== 'ask') {
                      onChildPermissionPolicyChange('ask');
                    }
                  }}
                >
                  {t('settings.bot.childPermissionsAsk', 'Ask')}
                </Button>
              </div>
            </CompactRow>
          ) : null}
          {onNewConversation ? (
            <CompactRow
              label={t('bot.newConversation', 'New chat')}
              helper={t(
                'settings.bot.newConversationHelper',
                'Create a fresh underlying conversation while keeping your Bot’s name, avatar, SOUL.md, memory, and agent configuration.'
              )}
            >
              <Button
                variant="secondary"
                size="small"
                disabled={creatingNewConversation}
                onClick={onNewConversation}
                data-bot-settings-new-chat=""
              >
                {creatingNewConversation ? (
                  <Spinner size="small" />
                ) : (
                  <SquarePen size={13} aria-hidden="true" />
                )}
                {t('bot.newConversation', 'New chat')}
              </Button>
            </CompactRow>
          ) : null}
        </CompactSection>
      ) : null}
    </div>
  );
}

/** Connected Settings page for the workspace's standalone Bot. */
export function BotSetting() {
  const { t } = useTranslation();
  const router = useRouter();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const effectiveOnlineMachineIds = useEffectiveOnlineMachineIds();
  const setSettingsOpen = useSetAtom(settingsDialogOpenAtom);
  const { primaryBot, avatarsByBotId } = useWorkspaceBotsCatalog();
  const primaryBotAvatarUrl = resolveBotAvatarUrl(primaryBot, avatarsByBotId);
  const { upsert: upsertBot } = useWorkspaceBotActions();
  const { repos: memoryRepos } = useMemoryRepos();
  const { readFile, writeFile } = useMemoryRepoActions();
  const { machines } = useVisibleMachineMetas({ includeMachineFlock: false });
  const { updateSessionMetadata } = useSessionActions();
  const { resetBotConversation, creating: creatingNewConversation } = useResetBotConversation();
  const [saving, setSaving] = useState(false);
  const [switchMachineOpen, setSwitchMachineOpen] = useState(false);

  const defaultSoulTone = t('bot.soul.defaultTone', DEFAULT_BOT_SOUL_TONE);
  const primaryBotId = primaryBot?.id ?? null;
  const primaryBotName = primaryBot?.name ?? DEFAULT_BOT_NAME;
  const primaryBotMachineId = primaryBot?.machineId ?? null;
  const primaryMemoryProviderId = primaryBot?.memory?.providerId ?? null;
  const primaryMemoryId = primaryBot?.memory?.memoryId ?? null;
  const defaultSoul = useMemo(
    () => buildDefaultSoulMarkdown({ name: primaryBotName, tone: defaultSoulTone }),
    [defaultSoulTone, primaryBotName]
  );

  const [selectedMemory, setSelectedMemory] = useState<MemoryBinding | undefined>(
    primaryBot?.memory
  );
  const [initialSoul, setInitialSoul] = useState(() =>
    isLodyMemoryBinding(primaryBot?.memory) ? '' : defaultSoul
  );
  const [soulLoading, setSoulLoading] = useState(() => isLodyMemoryBinding(primaryBot?.memory));
  const [soulDisabled, setSoulDisabled] = useState(() =>
    Boolean(primaryBot?.memory && !isLodyMemoryBinding(primaryBot.memory))
  );
  const [soulHelperNote, setSoulHelperNote] = useState<string | null>(null);
  const soulLoadGenRef = useRef(0);
  const loadedMemoryKeyRef = useRef<string | null>(null);

  useEffect(() => {
    setSelectedMemory(
      primaryBotId && primaryMemoryProviderId && primaryMemoryId
        ? { providerId: primaryMemoryProviderId, memoryId: primaryMemoryId }
        : undefined
    );
  }, [primaryBotId, primaryMemoryId, primaryMemoryProviderId]);

  const selectedMemoryId = isLodyMemoryBinding(selectedMemory) ? selectedMemory.memoryId : null;
  const hasExternalMemoryBinding = selectedMemory != null && selectedMemoryId === null;
  const selectedMemoryRepo = useMemo(
    () =>
      selectedMemoryId ? (memoryRepos.find((repo) => repo.id === selectedMemoryId) ?? null) : null,
    [memoryRepos, selectedMemoryId]
  );
  const memoryTargetMachineId = useMemo(() => {
    if (!selectedMemoryId) return null;
    if (selectedMemoryRepo) {
      return resolveMemoryRepoTargetMachineId(selectedMemoryRepo, {
        localMachineId,
        preferredMachineId: primaryBotMachineId,
        onlineMachineIds: effectiveOnlineMachineIds,
      });
    }
    return primaryBotMachineId;
  }, [
    effectiveOnlineMachineIds,
    localMachineId,
    primaryBotMachineId,
    selectedMemoryId,
    selectedMemoryRepo,
  ]);
  const memoryTargetMachineStatus = useMachineOnlineStatus(memoryTargetMachineId);
  const memoryTargetMachineOffline =
    memoryTargetMachineId !== null &&
    memoryTargetMachineId !== localMachineId &&
    memoryTargetMachineStatus === 'offline';

  useEffect(() => {
    const unavailableMessage = t(
      'bot.memory.soulUnavailable',
      'SOUL.md is unavailable while the host machine is offline or unreachable.'
    );
    if (!primaryBotId || !selectedMemoryId) {
      soulLoadGenRef.current += 1;
      loadedMemoryKeyRef.current = null;
      setSoulLoading(false);
      if (hasExternalMemoryBinding) {
        setInitialSoul('');
        setSoulDisabled(true);
        setSoulHelperNote(unavailableMessage);
      } else {
        setInitialSoul(defaultSoul);
        setSoulDisabled(false);
        setSoulHelperNote(null);
      }
      return;
    }
    const scopeKey = `${primaryBotId}:${selectedMemoryId}`;
    if (loadedMemoryKeyRef.current === scopeKey) {
      return;
    }
    if (!memoryTargetMachineId || memoryTargetMachineOffline) {
      soulLoadGenRef.current += 1;
      setSoulLoading(false);
      setInitialSoul('');
      setSoulDisabled(true);
      setSoulHelperNote(unavailableMessage);
      return;
    }
    let cancelled = false;
    const gen = ++soulLoadGenRef.current;
    setSoulLoading(true);
    setInitialSoul('');
    setSoulDisabled(false);
    setSoulHelperNote(null);
    void readFile(memoryTargetMachineId, { memoryId: selectedMemoryId, path: MEMORY_SOUL_FILE })
      .then((response) => {
        if (cancelled || soulLoadGenRef.current !== gen) return;
        setSoulLoading(false);
        if (response.ok && response.file) {
          loadedMemoryKeyRef.current = scopeKey;
          setInitialSoul(response.file.content);
          setSoulDisabled(false);
          setSoulHelperNote(null);
        } else if (!response.ok && response.errorCode === 'not_found') {
          loadedMemoryKeyRef.current = scopeKey;
          setInitialSoul('');
          setSoulDisabled(false);
          setSoulHelperNote(null);
        } else {
          setInitialSoul('');
          setSoulDisabled(true);
          setSoulHelperNote(unavailableMessage);
        }
      })
      .catch(() => {
        if (cancelled || soulLoadGenRef.current !== gen) return;
        setSoulLoading(false);
        setInitialSoul('');
        setSoulDisabled(true);
        setSoulHelperNote(unavailableMessage);
      });
    return () => {
      cancelled = true;
    };
  }, [
    defaultSoul,
    hasExternalMemoryBinding,
    memoryTargetMachineId,
    memoryTargetMachineOffline,
    primaryBotId,
    readFile,
    selectedMemoryId,
    t,
  ]);

  const machineName = primaryBot
    ? machines.get(primaryBot.machineId)?.name?.trim() || primaryBot.machineId
    : null;
  const { committedAgentConfig, summaryLabel: modelSummary } = useBotRunConfigSummary({
    bot: primaryBot,
    machineId: primaryBot?.machineId,
    agentConfigId: primaryBot?.agentConfigId,
  });
  const agentName = committedAgentConfig?.name ?? null;

  const handleCreateMemory = async (repoName: string) => {
    if (!primaryBot || !runtime || !workspaceId || runtime.workspaceId !== workspaceId) {
      throw new Error(t('bot.memory.runtimeUnavailable', 'Workspace runtime is unavailable.'));
    }
    const { binding } = await createBotMemoryRepo({
      runtime,
      workspaceId,
      machineId: primaryBot.machineId,
      name: repoName,
      soul: !soulLoading && !soulDisabled ? initialSoul || defaultSoul : defaultSoul,
      visibility: 'private',
    });
    setSelectedMemory(binding);
  };

  const handleSave = async ({
    name,
    soul,
    avatarUrl,
  }: {
    name: string;
    soul: string;
    avatarUrl: string | null;
  }) => {
    if (!primaryBot || saving) return;
    setSaving(true);
    try {
      let finalMemory = selectedMemory;
      if (!finalMemory) {
        if (!runtime || !workspaceId || runtime.workspaceId !== workspaceId) {
          throw new Error(t('bot.memory.runtimeUnavailable', 'Workspace runtime is unavailable.'));
        }
        const createdMemory = await createBotMemoryRepo({
          runtime,
          workspaceId,
          machineId: primaryBot.machineId,
          name,
          soul,
          visibility: 'private',
        });
        finalMemory = createdMemory.binding;
        setSelectedMemory(createdMemory.binding);
        loadedMemoryKeyRef.current = isLodyMemoryBinding(createdMemory.binding)
          ? `${primaryBot.id}:${createdMemory.binding.memoryId}`
          : null;
        setInitialSoul(soul);
      } else if (
        isLodyMemoryBinding(finalMemory) &&
        !soulLoading &&
        !soulDisabled &&
        soul !== initialSoul
      ) {
        if (!memoryTargetMachineId || memoryTargetMachineOffline) {
          throw new Error(
            t(
              'bot.memory.soulUnavailable',
              'SOUL.md is unavailable while the host machine is offline or unreachable.'
            )
          );
        }
        const res = await writeFile(memoryTargetMachineId, {
          memoryId: finalMemory.memoryId,
          path: MEMORY_SOUL_FILE,
          content: soul,
        });
        if (!res.ok) {
          throw new Error(res.error || t('bot.memory.soulSaveFailed', 'Could not save SOUL.md.'));
        }
        setInitialSoul(soul);
      }

      const nextAvatarRev = runtime
        ? await syncBotAvatarMutation({
            runtime,
            botId: primaryBot.id,
            currentAvatarRev: primaryBot.avatarRev,
            currentAvatarUrl: primaryBotAvatarUrl,
            nextAvatarUrl: avatarUrl,
          })
        : primaryBot.avatarRev;

      await saveBotProfileAndTitle({
        bot: primaryBot,
        patch: {
          name,
          avatarRev: nextAvatarRev,
          memory: finalMemory,
        },
        upsertBot,
        updateSessionMetadata,
      });
      toast.success(t('settings.bot.saved', 'Assistant settings saved'));
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t('settings.bot.saveFailed', 'Could not save assistant settings.')
      );
    } finally {
      setSaving(false);
    }
  };

  const navigateToBot = (botId: string) => {
    if (!workspaceSlug) return;
    setSettingsOpen(false);
    void router.navigate({
      to: '/$workspaceName/bots/$botId',
      params: { workspaceName: workspaceSlug, botId },
    });
  };

  const handleOpenBot = () => {
    if (!primaryBot) return;
    navigateToBot(primaryBot.id);
  };

  const handleStartOnboarding = () => {
    if (!workspaceSlug) return;
    setSettingsOpen(false);
    void router.navigate({
      to: '/$workspaceName/bots/new',
      params: { workspaceName: workspaceSlug },
    });
  };

  const handleNewConversation = () => {
    if (!primaryBot || !workspaceSlug) return;
    void resetBotConversation(primaryBot, {
      onCreated: (botId) => navigateToBot(botId),
    });
  };

  const handleChildPermissionPolicyChange = (policy: BotChildPermissionPolicy) => {
    if (!primaryBot) return;
    void upsertBot({
      ...primaryBot,
      childPermissionPolicy: policy,
      updatedAt: Date.now(),
      revision: primaryBot.revision + 1,
    }).catch((error: unknown) => {
      toast.error(
        error instanceof Error
          ? error.message
          : t('settings.bot.saveFailed', 'Could not save assistant settings.')
      );
    });
  };

  return (
    <>
      <BotSettingView
        hasBot={Boolean(primaryBot)}
        initialName={primaryBot?.name ?? DEFAULT_BOT_NAME}
        initialSoul={initialSoul}
        soulLoading={soulLoading}
        soulDisabled={soulDisabled}
        soulHelperNote={soulHelperNote}
        initialAvatarUrl={primaryBotAvatarUrl}
        initialMemoryBinding={primaryBot?.memory ?? null}
        memoryBinding={selectedMemory ?? null}
        onMemoryBindingChange={setSelectedMemory}
        onCreateMemory={primaryBot ? handleCreateMemory : undefined}
        targetMachineId={primaryBotMachineId}
        machineName={machineName}
        agentName={agentName}
        modelSummary={modelSummary}
        childPermissionPolicy={resolveBotChildPermissionPolicy(primaryBot)}
        onChildPermissionPolicyChange={primaryBot ? handleChildPermissionPolicyChange : undefined}
        saving={saving}
        creatingNewConversation={creatingNewConversation}
        onSave={handleSave}
        onNewConversation={primaryBot ? handleNewConversation : undefined}
        onSwitchMachine={primaryBot ? () => setSwitchMachineOpen(true) : undefined}
        onOpenBot={primaryBot ? handleOpenBot : undefined}
        onStartOnboarding={handleStartOnboarding}
      />
      {primaryBot ? (
        <SwitchBotMachineDialog
          open={switchMachineOpen}
          onOpenChange={setSwitchMachineOpen}
          bot={primaryBot}
          onSwitched={(nextBot) => navigateToBot(nextBot.id)}
        />
      ) : null}
    </>
  );
}
