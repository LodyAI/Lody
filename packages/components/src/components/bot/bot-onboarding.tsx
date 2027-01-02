import * as stylex from '@stylexjs/stylex';
import {
  DEFAULT_BOT_NAME,
  DEFAULT_BOT_SOUL_TONE,
  buildDefaultSoulMarkdown,
  derivePrimaryBotId,
  getAcpCapabilityCacheKey,
  isSupportedBotAgentConfig,
  type AgentConfigMeta,
  type BotId,
  type MachineId,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Spinner } from '@lody/ui/spinner';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useNavigate } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { ArrowLeft, ArrowRight, Pencil, Sparkles } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { currentWorkspaceIdAtom, getAllAgentConfigAtom } from '@/atoms';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { createBotMemoryRepo } from '@/hooks/use-memory-catalog';
import { useOnlineMachines } from '@/hooks/use-online-machines';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useWorkspaceBotActions } from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { toast } from '@/lib/toast';
import { writeWorkspaceBotAvatar } from '@/lib/workspace-catalog-write';
import {
  BotAvatarPicker,
  BotMachineAgentPicker,
  BotPreviewBanner,
  BotSoulField,
  BotWizardProgress,
  buildBotMachineOptions,
  useBotMachineAgentOptions,
  type BotMachineOption,
} from './bot-form-primitives';
import { createBotSession } from './bot-session-lifecycle';

const SUBTLE_BG = `color-mix(in oklab, transparent, ${colors.label} 3.5%)`;

const styles = stylex.create({
  page: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: '100%',
    width: '100%',
    paddingTop: 56,
    paddingBottom: space[6],
    paddingInline: space[4],
    overflowY: 'auto',
    backgroundColor: colors.background,
    color: colors.label,
  },
  card: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    width: '100%',
    maxWidth: 520,
    padding: 28,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: 22,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
  },
  heroRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[4],
    minWidth: 0,
  },
  identityCol: {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  identityEyebrow: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  nameDisplayBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    alignSelf: 'flex-start',
    maxWidth: '100%',
    paddingBlock: space[1],
    paddingInline: space[2],
    marginInlineStart: -8,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: { default: 'transparent', ':hover': colors.separator },
    borderRadius: radius.medium,
    backgroundColor: { default: 'transparent', ':hover': SUBTLE_BG },
    color: colors.label,
    fontSize: '22px',
    lineHeight: '28px',
    fontWeight: 600,
    cursor: 'pointer',
    textAlign: 'left',
  },
  nameDisplayText: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  nameEditIcon: {
    color: colors.tertiaryLabel,
    flexShrink: 0,
  },
  nameInput: {
    width: '100%',
    fontSize: '20px',
    lineHeight: '26px',
    fontWeight: 600,
  },
  identityHint: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.tertiaryLabel,
  },
  promptTextarea: {
    minHeight: 140,
    maxHeight: 260,
  },
  footer: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingTop: space[1],
  },
  footerSpacer: {
    flex: 1,
  },
  spinner: {
    width: 14,
    height: 14,
  },
});

const AVATAR_DATA_ATTRS = {
  input: 'data-bot-onboarding-avatar-input',
  button: 'data-bot-onboarding-avatar-btn',
  preview: 'data-bot-onboarding-avatar-preview',
  reset: 'data-bot-onboarding-avatar-reset',
} as const;

const SOUL_DATA_ATTRS = {
  input: 'data-bot-onboarding-soul',
  reset: 'data-bot-onboarding-soul-reset',
} as const;

const PICKER_DATA_ATTRS = {
  machineList: 'data-bot-onboarding-machines',
  machineItem: 'data-bot-machine-id',
  agentList: 'data-bot-onboarding-agents',
  agentItem: 'data-bot-agent-id',
} as const;

/**
 * Pure presentation + interaction surface for the 2-step Bot onboarding flow.
 * Step 1 configures the Bot's name (default "Lody") and `SOUL.md`.
 * Step 2 picks the host machine and an agent configuration.
 */
export function BotOnboardingView({
  machines,
  lodyAgentConfigs,
  submitting = false,
  onOpenLodyAgentSettings,
  onComplete,
}: {
  machines: readonly BotMachineOption[];
  lodyAgentConfigs: readonly AgentConfigMeta[];
  submitting?: boolean;
  onOpenLodyAgentSettings?: () => void;
  onComplete: (params: {
    name: string;
    soul: string;
    avatarUrl?: string;
    machineId: MachineId;
    agentConfig: AgentConfigMeta;
  }) => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const [step, setStep] = useState<1 | 2>(1);
  const [botName, setBotName] = useState(DEFAULT_BOT_NAME);
  const [editingName, setEditingName] = useState(false);
  const effectiveName = botName.trim() || DEFAULT_BOT_NAME;
  const defaultSoulTone = t('bot.soul.defaultTone', DEFAULT_BOT_SOUL_TONE);
  const defaultSoul = useMemo(
    () => buildDefaultSoulMarkdown({ name: effectiveName, tone: defaultSoulTone }),
    [effectiveName, defaultSoulTone]
  );
  const [soul, setSoul] = useState(defaultSoul);
  const [soulEdited, setSoulEdited] = useState(false);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  const {
    sortedMachines,
    agentsByMachine,
    selectedMachineId,
    setSelectedMachineId,
    selectedMachineAgents,
    selectedAgentId,
    setSelectedAgentId,
    selectedAgentConfig,
  } = useBotMachineAgentOptions({ machines, agentConfigs: lodyAgentConfigs });

  useEffect(() => {
    if (editingName) {
      nameInputRef.current?.focus();
      nameInputRef.current?.select();
    }
  }, [editingName]);

  useEffect(() => {
    if (!soulEdited) {
      setSoul(defaultSoul);
    }
  }, [defaultSoul, soulEdited]);

  const commitNameEdit = () => {
    setBotName((prev) => prev.trim() || DEFAULT_BOT_NAME);
    setEditingName(false);
  };

  return (
    <div {...stylex.props(styles.page)} data-testid="bot-onboarding">
      <div {...stylex.props(styles.card)}>
        <BotWizardProgress currentStep={step} totalSteps={2} />

        {step === 1 ? (
          <>
            <div {...stylex.props(styles.heroRow)}>
              <BotAvatarPicker
                avatarUrl={avatarUrl}
                alt={effectiveName}
                onChange={setAvatarUrl}
                size="large"
                defaultVariant="mascot"
                dataAttrs={AVATAR_DATA_ATTRS}
              />
              <div {...stylex.props(styles.identityCol)}>
                <span {...stylex.props(styles.identityEyebrow)}>
                  {t('bot.onboarding.step1Eyebrow', 'Your Bot in Lody')}
                </span>
                {editingName ? (
                  <Input
                    ref={nameInputRef}
                    type="text"
                    value={botName}
                    maxLength={40}
                    controlHeight={38}
                    aria-label={t('bot.onboarding.nameLabel', 'Bot name')}
                    data-bot-onboarding-name-input=""
                    xstyle={styles.nameInput}
                    onChange={(event) => setBotName(event.target.value)}
                    onBlur={commitNameEdit}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        commitNameEdit();
                      } else if (event.key === 'Escape') {
                        event.preventDefault();
                        setEditingName(false);
                      }
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => setEditingName(true)}
                    data-bot-onboarding-name-btn=""
                    title={t('bot.onboarding.clickToRename', 'Click to rename')}
                    {...stylex.props(styles.nameDisplayBtn)}
                  >
                    <span {...stylex.props(styles.nameDisplayText)}>{effectiveName}</span>
                    <Pencil size={14} {...stylex.props(styles.nameEditIcon)} aria-hidden="true" />
                  </button>
                )}
                <p {...stylex.props(styles.identityHint)}>
                  {t('bot.onboarding.clickToRename', 'Click to rename')}
                </p>
              </div>
            </div>

            <BotSoulField
              value={soul}
              onChange={(next) => {
                setSoul(next);
                setSoulEdited(next !== defaultSoul);
              }}
              defaultSoul={defaultSoul}
              id="bot-onboarding-soul"
              rows={6}
              textareaXstyle={styles.promptTextarea}
              dataAttrs={SOUL_DATA_ATTRS}
            />

            <div {...stylex.props(styles.footer)}>
              <span {...stylex.props(styles.footerSpacer)} />
              <Button
                variant="primary"
                data-bot-onboarding-next=""
                onClick={() => {
                  commitNameEdit();
                  setStep(2);
                }}
              >
                {t('bot.onboarding.next', 'Next')}
                <ArrowRight size={14} aria-hidden="true" />
              </Button>
            </div>
          </>
        ) : (
          <>
            <BotPreviewBanner
              avatarUrl={avatarUrl}
              title={t('bot.onboarding.step2Title', 'Choose machine & agent')}
              subtitle={t(
                'bot.onboarding.step2Subtitle',
                '{{name}} runs on your chosen agent and can dispatch tasks to any of your connected machines and projects.',
                { name: effectiveName }
              )}
              multiline
            />

            <BotMachineAgentPicker
              machines={sortedMachines}
              agentsByMachine={agentsByMachine}
              selectedMachineId={selectedMachineId}
              onSelectMachine={setSelectedMachineId}
              selectedMachineAgents={selectedMachineAgents}
              selectedAgentId={selectedAgentId}
              onSelectAgent={setSelectedAgentId}
              onOpenAgentSettings={onOpenLodyAgentSettings}
              dataAttrs={PICKER_DATA_ATTRS}
            />

            <div {...stylex.props(styles.footer)}>
              <Button
                variant="ghost"
                disabled={submitting}
                data-bot-onboarding-back=""
                onClick={() => setStep(1)}
              >
                <ArrowLeft size={14} aria-hidden="true" />
                {t('bot.onboarding.back', 'Back')}
              </Button>
              <Button
                variant="primary"
                disabled={!selectedMachineId || !selectedAgentConfig || submitting}
                data-bot-onboarding-start=""
                onClick={() => {
                  if (!selectedMachineId || !selectedAgentConfig) return;
                  void onComplete({
                    name: effectiveName,
                    soul,
                    ...(avatarUrl ? { avatarUrl } : {}),
                    machineId: selectedMachineId,
                    agentConfig: selectedAgentConfig,
                  });
                }}
              >
                {submitting ? (
                  <Spinner {...stylex.props(styles.spinner)} />
                ) : (
                  <Sparkles size={14} aria-hidden="true" />
                )}
                {t('bot.onboarding.start', 'Start chatting')}
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Connected workspace Bot onboarding host. Creates the Bot's initial underlying
 * session + first-class `WorkspaceBot` entity in Workspace Flock, and navigates
 * straight to `/$workspaceName/bots/$botId`.
 */
export function BotOnboarding({
  workspaceSlug,
  onCreated,
}: {
  workspaceSlug: string;
  onCreated?: (botId: BotId) => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { openSettings } = useOpenSettings();
  const userId = useWorkspaceLocalAccountId();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const allExecutorConfigs = useAtomValue(getAllAgentConfigAtom);
  const { machines } = useVisibleMachineMetas({ includeMachineFlock: false });
  const onlineMachines = useOnlineMachines();
  const { createSession } = useSessionActions();
  const { upsert: upsertBot } = useWorkspaceBotActions();
  const [submitting, setSubmitting] = useState(false);

  const machineOptions = useMemo(
    () => buildBotMachineOptions(machines, onlineMachines),
    [machines, onlineMachines]
  );

  const lodyAgentConfigs = useMemo(
    () =>
      allExecutorConfigs.filter((config) =>
        isSupportedBotAgentConfig(config, {
          capability: machines.get(config.machineId)?.acpCapabilities?.[
            getAcpCapabilityCacheKey(config.id)
          ],
        })
      ),
    [allExecutorConfigs, machines]
  );

  const handleComplete = async ({
    name,
    soul,
    avatarUrl,
    machineId,
    agentConfig,
  }: {
    name: string;
    soul: string;
    avatarUrl?: string;
    machineId: MachineId;
    agentConfig: AgentConfigMeta;
  }) => {
    if (submitting || !userId || !workspaceId) return;
    if (!runtime || runtime.workspaceId !== workspaceId) {
      toast.error(t('bot.memory.runtimeUnavailable', 'Workspace runtime is unavailable.'));
      return;
    }
    setSubmitting(true);
    try {
      const { binding } = await createBotMemoryRepo({
        runtime,
        workspaceId,
        machineId,
        name,
        soul,
        visibility: 'private',
      });
      const botId = derivePrimaryBotId(workspaceId, userId);
      const created = await createBotSession(createSession, {
        userId,
        machineId,
        botId,
        title: name,
        agentConfig,
      });

      const avatarRev = avatarUrl
        ? await writeWorkspaceBotAvatar(runtime, botId, avatarUrl)
        : undefined;
      const now = Date.now();
      await upsertBot({
        v: 1,
        id: botId,
        kind: 'primary',
        ownerUserId: userId,
        visibility: 'workspace',
        name,
        ...(avatarRev ? { avatarRev } : {}),
        activeSessionId: created.sessionId,
        machineId,
        agentConfigId: agentConfig.id,
        memory: binding,
        createdAt: now,
        updatedAt: now,
        revision: 1,
      });

      if (onCreated) {
        onCreated(botId);
      } else {
        void navigate({
          to: '/$workspaceName/bots/$botId',
          params: { workspaceName: workspaceSlug, botId },
        });
      }
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t('bot.onboarding.createFailed', 'Could not start your Bot. Please try again.')
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <BotOnboardingView
      machines={machineOptions}
      lodyAgentConfigs={lodyAgentConfigs}
      submitting={submitting}
      onOpenLodyAgentSettings={() => openSettings('agents')}
      onComplete={handleComplete}
    />
  );
}
