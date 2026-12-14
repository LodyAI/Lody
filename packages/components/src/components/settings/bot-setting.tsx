import * as stylex from '@stylexjs/stylex';
import {
  createSessionBotConfigDoc,
  createSessionCoordinatorMarker,
  DEFAULT_BOT_NAME,
  DEFAULT_BOT_TONE,
  readSessionBotProfile,
  type SessionId,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Spinner } from '@lody/ui/spinner';
import { Textarea } from '@lody/ui/textarea';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue, useSetAtom } from 'jotai';
import { ArrowUpRight, Camera, Laptop, RotateCcw, Sparkles, SquarePen } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { currentWorkspaceSlugAtom, getAllAgentConfigAtom, settingsDialogOpenAtom } from '@/atoms';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useSessionDoc } from '@/hooks/use-session-doc';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useMySessionScope, useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import { toast } from '@/lib/toast';
import coordinatorIdleAvatarUrl from '../../assets/coordinator-avatar/idle.png';
import { useResetBotConversation } from '@/components/project-mode/bot-onboarding';
import { LodyBotMascot, readLocalBotAvatarDataUrl } from '@/components/project-mode/lody-bot-icon';
import { findWorkspaceBotSession } from '@/components/project-mode/project-board-model';
import { settingContainerClass } from '.';
import { CompactRow, CompactSection } from './compact-layout';
import { SettingsPageActions, SettingsPageLead } from './settings-page-header';

const styles = stylex.create({
  avatarRowControls: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    flexWrap: 'wrap',
  },
  avatarButton: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 60,
    height: 60,
    padding: 0,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.full,
    backgroundColor: colors.wellBackground,
    cursor: 'pointer',
    flexShrink: 0,
    overflow: 'visible',
  },
  avatarImg: {
    display: 'block',
    width: 58,
    height: 58,
    borderRadius: radius.full,
    objectFit: 'cover',
    userSelect: 'none',
  },
  avatarDefaultImg: {
    display: 'block',
    width: 44,
    height: 44,
    objectFit: 'contain',
    userSelect: 'none',
  },
  avatarBadge: {
    position: 'absolute',
    right: -2,
    bottom: -2,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 22,
    height: 22,
    borderRadius: radius.full,
    borderWidth: 2,
    borderStyle: 'solid',
    borderColor: colors.elevatedBackground,
    backgroundColor: {
      default: colors.raisedBackground,
      [stylex.when.ancestor(':hover')]: colors.accent,
    },
    color: {
      default: colors.secondaryLabel,
      [stylex.when.ancestor(':hover')]: colors.background,
    },
    boxShadow: shadow.card,
  },
  avatarActions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexWrap: 'wrap',
  },
  hiddenInput: {
    display: 'none',
  },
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
  resetFieldBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    paddingBlock: 2,
    paddingInline: 6,
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: { default: colors.tertiaryLabel, ':hover': colors.label },
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    cursor: 'pointer',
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

export interface BotSettingViewProps {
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
  const fileInputRef = useRef<HTMLInputElement | null>(null);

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

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    void readLocalBotAvatarDataUrl(file)
      .then((dataUrl) => {
        setAvatarUrl(dataUrl);
      })
      .catch(() => {
        toast.error(t('bot.onboarding.avatarLoadFailed', 'Could not load that image.'));
      });
  };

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
          <div {...stylex.props(styles.avatarRowControls)}>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              data-bot-settings-avatar-input=""
              onChange={handleFileChange}
              {...stylex.props(styles.hiddenInput)}
            />
            <button
              type="button"
              data-bot-settings-avatar-btn=""
              onClick={() => fileInputRef.current?.click()}
              aria-label={t('bot.onboarding.uploadAvatar', 'Click to upload avatar')}
              title={t('bot.onboarding.uploadAvatar', 'Click to upload avatar')}
              {...stylex.props(stylex.defaultMarker(), styles.avatarButton)}
            >
              {normalizedAvatar ? (
                <img
                  src={normalizedAvatar}
                  alt={normalizedName}
                  draggable={false}
                  data-bot-settings-avatar-preview=""
                  {...stylex.props(styles.avatarImg)}
                />
              ) : (
                <img
                  src={coordinatorIdleAvatarUrl}
                  alt={normalizedName}
                  draggable={false}
                  data-bot-settings-avatar-default=""
                  {...stylex.props(styles.avatarDefaultImg)}
                />
              )}
              <span {...stylex.props(styles.avatarBadge)} aria-hidden="true">
                <Camera size={11} />
              </span>
            </button>
            <div {...stylex.props(styles.avatarActions)}>
              <Button
                variant="secondary"
                size="small"
                onClick={() => fileInputRef.current?.click()}
                data-bot-settings-upload-btn=""
              >
                {t('settings.bot.changeAvatar', 'Change avatar')}
              </Button>
              {normalizedAvatar ? (
                <Button
                  variant="ghost"
                  size="small"
                  onClick={() => setAvatarUrl(null)}
                  data-bot-settings-reset-avatar=""
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  {t('bot.onboarding.resetAvatar', 'Default')}
                </Button>
              ) : null}
            </div>
          </div>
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

        <CompactRow
          alignTop
          label={t('bot.tone.label', 'Tone & Voice')}
          helper={t(
            'bot.tone.hint',
            'Controls how your Bot talks to you. Pre-filled with a natural default—edit or replace freely.'
          )}
        >
          <div {...stylex.props(styles.promptWrap)}>
            <Textarea
              value={tone}
              aria-label={t('bot.tone.label', 'Tone & Voice')}
              data-bot-settings-tone-input=""
              xstyle={styles.promptTextarea}
              onChange={(event) => setTone(event.target.value)}
            />
            {tone.trim() !== defaultToneText.trim() ? (
              <div {...stylex.props(styles.resetFieldRow)}>
                <button
                  type="button"
                  data-bot-settings-tone-reset=""
                  onClick={() => setTone(defaultToneText)}
                  {...stylex.props(styles.resetFieldBtn)}
                >
                  <RotateCcw size={11} aria-hidden="true" />
                  {t('bot.tone.resetDefault', 'Reset to default')}
                </button>
              </div>
            ) : null}
          </div>
        </CompactRow>

        <CompactRow
          alignTop
          label={t('bot.instructions.label', 'Working instructions (optional)')}
          helper={t(
            'bot.instructions.hint',
            'Optional working rules and preferences your Bot follows across tasks.'
          )}
        >
          <div {...stylex.props(styles.promptWrap)}>
            <Textarea
              value={instructions}
              placeholder={t(
                'bot.instructions.placeholder',
                'Guide how your Bot handles tasks—for example: keep updates concise, highlight decisions that need my input, or always run tests before reporting done.'
              )}
              aria-label={t('bot.instructions.label', 'Working instructions (optional)')}
              data-bot-settings-instructions-input=""
              xstyle={styles.promptTextarea}
              onChange={(event) => setInstructions(event.target.value)}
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
            <CompactRow label={t('bot.onboarding.agentLabel', 'Lody Agent configuration')}>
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
  const { allActiveSessions } = useVisibleSessionMetas();
  const { currentUserId } = useMySessionScope();
  const { machines } = useVisibleMachineMetas({ includeMachineFlock: false });
  const allAgentConfigs = useAtomValue(getAllAgentConfigAtom);
  const { updateSessionMetadata, updateSessionBotConfig } = useSessionActions();
  const { resetBotConversation, creating: creatingNewConversation } = useResetBotConversation();
  const [saving, setSaving] = useState(false);

  const botSession = useMemo(
    () => findWorkspaceBotSession(allActiveSessions, currentUserId),
    [allActiveSessions, currentUserId]
  );
  const { doc: botSessionDoc } = useSessionDoc(botSession?.id ?? ('' as SessionId), {
    enabled: Boolean(botSession),
    syncEnabled: false,
  });
  const profile = useMemo(
    () => readSessionBotProfile(botSession, botSessionDoc.botConfig),
    [botSession, botSessionDoc.botConfig]
  );

  const machineName = botSession
    ? machines.get(botSession.machineId)?.name?.trim() || botSession.machineId
    : null;
  const agentName = useMemo(() => {
    if (!botSession?.agentConfigId) return null;
    return allAgentConfigs.find((cfg) => cfg.id === botSession.agentConfigId)?.name ?? null;
  }, [allAgentConfigs, botSession?.agentConfigId]);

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
    if (!botSession || saving) return;
    setSaving(true);
    try {
      const nextMarker = createSessionCoordinatorMarker({
        botId: profile?.botId,
        botKind: profile?.botKind,
        name,
        description: profile?.description,
        avatarUrl,
        visibility: profile?.visibility,
      });
      await Promise.all([
        updateSessionMetadata(botSession.id, {
          title: name,
          coordinator: nextMarker,
        }),
        updateSessionBotConfig(
          botSession.id,
          createSessionBotConfigDoc({
            tone,
            instructions,
            mcpServerIds: profile?.mcpServerIds,
            skillNames: profile?.skillNames,
          })
        ),
      ]);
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
    if (!workspaceSlug || !botSession) return;
    setSettingsOpen(false);
    void router.navigate({
      to: '/$workspaceName/sessions/$sessionId',
      params: { workspaceName: workspaceSlug, sessionId: botSession.id },
    });
  };

  const handleStartOnboarding = () => {
    if (!workspaceSlug) return;
    setSettingsOpen(false);
    void router.navigate({
      to: '/$workspaceName/chat',
      params: { workspaceName: workspaceSlug },
      search: { context: 'chat', coordinator: true },
    });
  };

  const handleNewConversation = () => {
    if (!botSession || !workspaceSlug) return;
    void resetBotConversation(botSession, {
      onCreated: (sessionId) => {
        setSettingsOpen(false);
        void router.navigate({
          to: '/$workspaceName/sessions/$sessionId',
          params: { workspaceName: workspaceSlug, sessionId },
        });
      },
    });
  };

  return (
    <BotSettingView
      hasBot={Boolean(botSession)}
      initialName={profile?.name ?? DEFAULT_BOT_NAME}
      initialTone={profile?.tone ?? ''}
      initialInstructions={profile?.instructions ?? profile?.customPrompt ?? ''}
      initialAvatarUrl={profile?.avatarUrl ?? null}
      machineName={machineName}
      agentName={agentName}
      saving={saving}
      creatingNewConversation={creatingNewConversation}
      onSave={handleSave}
      onNewConversation={botSession ? handleNewConversation : undefined}
      onOpenBot={botSession ? handleOpenBot : undefined}
      onStartOnboarding={handleStartOnboarding}
    />
  );
}
