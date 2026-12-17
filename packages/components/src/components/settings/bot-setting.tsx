import * as stylex from '@stylexjs/stylex';
import { DEFAULT_BOT_NAME, DEFAULT_BOT_TONE } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue, useSetAtom } from 'jotai';
import { ArrowUpRight, Laptop, Sparkles, SquarePen } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { currentWorkspaceSlugAtom, getAllAgentConfigAtom, settingsDialogOpenAtom } from '@/atoms';
import { BotAvatarPicker, BotBehaviorFields } from '@/components/bot/bot-form-primitives';
import {
  saveBotProfileAndTitle,
  useResetBotConversation,
} from '@/components/bot/bot-session-lifecycle';
import { LodyBotMascot } from '@/components/bot/lody-bot-icon';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import {
  useWorkspaceBotActions,
  useWorkspaceBotsCatalog,
} from '@/hooks/use-workspace-bots-catalog';
import { toast } from '@/lib/toast';
import { settingContainerClass } from '.';
import { CompactRow, CompactSection } from './compact-layout';
import { SettingsPageActions, SettingsPageLead } from './settings-page-header';

const styles = stylex.create({
  nameInputWrap: {
    width: 'min(280px, 100%)',
  },
  promptWrap: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    width: 'min(360px, 100%)',
  },
  promptTextarea: {
    minHeight: 88,
    resize: 'vertical',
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
    color: colors.label,
  },
  emptyBody: {
    margin: 0,
    maxWidth: 380,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
});

const AVATAR_DATA_ATTRS = {
  input: 'data-bot-settings-avatar-input',
  button: 'data-bot-settings-avatar-btn',
  preview: 'data-bot-settings-avatar-preview',
  defaultImg: 'data-bot-settings-avatar-default',
  upload: 'data-bot-settings-upload-btn',
  reset: 'data-bot-settings-reset-avatar',
} as const;

const BEHAVIOR_DATA_ATTRS = {
  tone: 'data-bot-settings-tone-input',
  toneReset: 'data-bot-settings-tone-reset',
  instructions: 'data-bot-settings-instructions-input',
} as const;

interface BotSettingViewProps {
  readonly hasBot: boolean;
  readonly initialName: string;
  readonly initialTone: string;
  readonly initialInstructions: string;
  readonly initialAvatarUrl: string | null;
  readonly machineName?: string | null;
  readonly agentName?: string | null;
  readonly saving?: boolean;
  readonly creatingNewConversation?: boolean;
  readonly onSave: (next: {
    name: string;
    tone: string;
    instructions: string;
    avatarUrl: string | null;
  }) => Promise<void> | void;
  readonly onNewConversation?: () => void;
  readonly onOpenBot?: () => void;
  readonly onStartOnboarding?: () => void;
}

/** Pure Bot settings editor for avatar, name, tone, working instructions, and runtime summary. */
export function BotSettingView({
  hasBot,
  initialName,
  initialTone,
  initialInstructions,
  initialAvatarUrl,
  machineName,
  agentName,
  saving = false,
  creatingNewConversation = false,
  onSave,
  onNewConversation,
  onOpenBot,
  onStartOnboarding,
}: BotSettingViewProps) {
  const { t } = useTranslation();
  const defaultToneText = t('bot.tone.defaultText', DEFAULT_BOT_TONE);
  const resolvedInitialTone = initialTone.trim() || defaultToneText;
  const [name, setName] = useState(initialName);
  const [tone, setTone] = useState(resolvedInitialTone);
  const [instructions, setInstructions] = useState(initialInstructions);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(initialAvatarUrl);

  useEffect(() => {
    setName(initialName);
    setTone(resolvedInitialTone);
    setInstructions(initialInstructions);
    setAvatarUrl(initialAvatarUrl);
  }, [initialAvatarUrl, initialInstructions, initialName, resolvedInitialTone]);

  const normalizedName = name.trim() || DEFAULT_BOT_NAME;
  const normalizedTone = tone.trim();
  const normalizedInstructions = instructions.trim();
  const normalizedAvatar = avatarUrl?.trim() || null;

  const isDirty =
    normalizedName !== (initialName.trim() || DEFAULT_BOT_NAME) ||
    normalizedTone !== resolvedInitialTone.trim() ||
    normalizedInstructions !== initialInstructions.trim() ||
    normalizedAvatar !== (initialAvatarUrl?.trim() || null);

  const handleSubmit = () => {
    if (saving || !isDirty) return;
    void onSave({
      name: normalizedName,
      tone: normalizedTone,
      instructions: normalizedInstructions,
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

        <BotBehaviorFields
          tone={tone}
          onToneChange={setTone}
          instructions={instructions}
          onInstructionsChange={setInstructions}
          defaultToneText={defaultToneText}
          textareaXstyle={styles.promptTextarea}
          dataAttrs={BEHAVIOR_DATA_ATTRS}
          renderField={({ key, label, hint, resetButton, control }) => (
            <CompactRow key={key} alignTop label={label} helper={hint}>
              <div {...stylex.props(styles.promptWrap)}>
                {control}
                {resetButton ? (
                  <div {...stylex.props(styles.resetFieldRow)}>{resetButton}</div>
                ) : null}
              </div>
            </CompactRow>
          )}
        />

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

      {machineName || agentName || onNewConversation ? (
        <CompactSection title={t('settings.bot.runtimeSection', 'Runtime')}>
          {machineName ? (
            <CompactRow label={t('bot.onboarding.machineLabel', 'Machine')}>
              <span {...stylex.props(styles.metaValue)}>
                <Laptop size={13} aria-hidden="true" />
                {machineName}
              </span>
            </CompactRow>
          ) : null}
          {agentName ? (
            <CompactRow label={t('bot.onboarding.agentLabel', 'Agent (Lody Agent / Pi)')}>
              <span {...stylex.props(styles.metaValue)}>{agentName}</span>
            </CompactRow>
          ) : null}
          {onNewConversation ? (
            <CompactRow
              label={t('bot.newConversation', 'New chat')}
              helper={t(
                'settings.bot.newConversationHelper',
                'Create a fresh underlying conversation while keeping your assistant’s name, avatar, prompt, and agent configuration.'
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
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const setSettingsOpen = useSetAtom(settingsDialogOpenAtom);
  const { primaryBot } = useWorkspaceBotsCatalog();
  const { upsert: upsertBot } = useWorkspaceBotActions();
  const { machines } = useVisibleMachineMetas({ includeMachineFlock: false });
  const allAgentConfigs = useAtomValue(getAllAgentConfigAtom);
  const { updateSessionMetadata } = useSessionActions();
  const { resetBotConversation, creating: creatingNewConversation } = useResetBotConversation();
  const [saving, setSaving] = useState(false);

  const machineName = primaryBot
    ? machines.get(primaryBot.machineId)?.name?.trim() || primaryBot.machineId
    : null;
  const agentName = useMemo(() => {
    if (!primaryBot?.agentConfigId) return null;
    return allAgentConfigs.find((cfg) => cfg.id === primaryBot.agentConfigId)?.name ?? null;
  }, [allAgentConfigs, primaryBot?.agentConfigId]);

  const handleSave = async ({
    name,
    tone,
    instructions,
    avatarUrl,
  }: {
    name: string;
    tone: string;
    instructions: string;
    avatarUrl: string | null;
  }) => {
    if (!primaryBot || saving) return;
    setSaving(true);
    try {
      await saveBotProfileAndTitle({
        bot: primaryBot,
        patch: {
          name,
          avatarUrl: avatarUrl ?? undefined,
          tone: tone.trim() || undefined,
          instructions: instructions.trim() || undefined,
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

  const handleOpenBot = () => {
    if (!workspaceSlug || !primaryBot) return;
    setSettingsOpen(false);
    void router.navigate({
      to: '/$workspaceName/bots/$botId',
      params: { workspaceName: workspaceSlug, botId: primaryBot.id },
    });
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
      onCreated: (botId) => {
        setSettingsOpen(false);
        void router.navigate({
          to: '/$workspaceName/bots/$botId',
          params: { workspaceName: workspaceSlug, botId },
        });
      },
    });
  };

  return (
    <BotSettingView
      hasBot={Boolean(primaryBot)}
      initialName={primaryBot?.name ?? DEFAULT_BOT_NAME}
      initialTone={primaryBot?.tone ?? ''}
      initialInstructions={primaryBot?.instructions ?? ''}
      initialAvatarUrl={primaryBot?.avatarUrl ?? null}
      machineName={machineName}
      agentName={agentName}
      saving={saving}
      creatingNewConversation={creatingNewConversation}
      onSave={handleSave}
      onNewConversation={primaryBot ? handleNewConversation : undefined}
      onOpenBot={primaryBot ? handleOpenBot : undefined}
      onStartOnboarding={handleStartOnboarding}
    />
  );
}
