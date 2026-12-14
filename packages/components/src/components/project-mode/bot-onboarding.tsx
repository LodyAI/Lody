import * as stylex from '@stylexjs/stylex';
import {
  createSessionCoordinatorMarker,
  DEFAULT_BOT_NAME,
  DEFAULT_BOT_TONE,
  derivePrimaryBotId,
  getBotAgentProviderLabel,
  getServerNow,
  isSupportedBotAgentConfig,
  type AgentConfigMeta,
  type BotId,
  type MachineId,
  type SessionId,
  type WorkspaceBot,
} from '@lody/shared';
import { v4 as uuid } from 'uuid';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useSchedules } from '@/hooks/use-schedules';
import { useWorkspaceBotActions } from '@/hooks/use-workspace-bots-catalog';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useNavigate } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  Laptop,
  Pencil,
  RotateCcw,
  Settings,
  Sparkles,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { currentWorkspaceIdAtom, getAllAgentConfigAtom } from '@/atoms';
import { useOnlineMachines } from '@/hooks/use-online-machines';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { toast } from '@/lib/toast';
import coordinatorIdleAvatarUrl from '../../assets/coordinator-avatar/idle.png';
import { LodyBotIcon, LodyBotMascot, readLocalBotAvatarDataUrl } from './lody-bot-icon';

const ACCENT_SOFT = `color-mix(in oklab, transparent, ${colors.accent} 10%)`;
const ACCENT_BORDER = `color-mix(in oklab, transparent, ${colors.accent} 42%)`;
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
  stepBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  stepDots: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
  },
  stepDot: {
    width: 22,
    height: 4,
    borderRadius: radius.full,
    backgroundColor: colors.separator,
    transitionProperty: 'background-color, width',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  stepDotActive: {
    width: 32,
    backgroundColor: colors.accent,
  },
  stepLabel: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },

  heroRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[4],
    minWidth: 0,
  },
  avatarPickerCol: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  avatarPickerBtn: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 94,
    height: 94,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.full,
    backgroundColor: 'transparent',
    cursor: 'pointer',
    outlineColor: colors.accent,
  },
  avatarPreviewImg: {
    display: 'block',
    width: 94,
    height: 94,
    borderRadius: radius.full,
    objectFit: 'cover',
    borderWidth: 2,
    borderStyle: 'solid',
    borderColor: colors.separator,
    userSelect: 'none',
  },
  avatarCameraBadge: {
    position: 'absolute',
    right: 2,
    bottom: 2,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 26,
    height: 26,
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
    transitionProperty: 'background-color, color',
    transitionDuration: duration.fast,
  },
  avatarResetBtn: {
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
  hiddenFileInput: {
    display: 'none',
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
    gap: 8,
    alignSelf: 'flex-start',
    maxWidth: '100%',
    paddingBlock: 4,
    paddingInline: 8,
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
    boxSizing: 'border-box',
    width: '100%',
    height: 38,
    paddingInline: 10,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: ACCENT_BORDER,
    borderRadius: radius.medium,
    backgroundColor: colors.background,
    color: colors.label,
    fontSize: '20px',
    lineHeight: '26px',
    fontWeight: 600,
    fontFamily: 'inherit',
    outline: 'none',
  },
  identityHint: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.tertiaryLabel,
  },

  fieldSection: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    minWidth: 0,
  },
  fieldLabelRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  fieldLabel: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    color: colors.label,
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
  promptTextarea: {
    boxSizing: 'border-box',
    width: '100%',
    minHeight: 84,
    maxHeight: 200,
    resize: 'vertical',
    paddingBlock: 10,
    paddingInline: 12,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: { default: colors.separator, ':focus': ACCENT_BORDER },
    borderRadius: radius.large,
    backgroundColor: colors.background,
    color: colors.label,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontFamily: 'inherit',
    outline: 'none',
    transitionProperty: 'border-color',
    transitionDuration: duration.fast,
    '::placeholder': {
      color: colors.tertiaryLabel,
    },
  },
  fieldHint: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },

  step2Header: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    paddingBlock: 8,
    paddingInline: 12,
    borderRadius: radius.large,
    backgroundColor: SUBTLE_BG,
  },
  miniAvatar: {
    width: 28,
    height: 28,
    objectFit: 'contain',
    flexShrink: 0,
  },
  miniAvatarCircle: {
    borderRadius: radius.full,
    objectFit: 'cover',
  },
  step2HeaderText: {
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    flex: 1,
  },
  step2Title: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 600,
    color: colors.label,
  },
  step2Subtitle: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },

  optionList: {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    minWidth: 0,
  },
  choiceRow: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    width: '100%',
    paddingBlock: 10,
    paddingInline: 12,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: { default: colors.background, ':hover': colors.hoverFill },
    color: colors.label,
    textAlign: 'left',
    cursor: 'pointer',
    transitionProperty: 'border-color, background-color',
    transitionDuration: duration.fast,
  },
  choiceRowSelected: {
    borderColor: ACCENT_BORDER,
    backgroundColor: { default: ACCENT_SOFT, ':hover': ACCENT_SOFT },
  },
  choiceMain: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    flex: 1,
  },
  choiceTextCol: {
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    flex: 1,
  },
  choiceTitle: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  choiceMeta: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  statusDotOnline: {
    width: 7,
    height: 7,
    borderRadius: radius.full,
    backgroundColor: colors.success,
    flexShrink: 0,
  },
  statusDotOffline: {
    width: 7,
    height: 7,
    borderRadius: radius.full,
    backgroundColor: colors.tertiaryLabel,
    flexShrink: 0,
  },
  checkMark: {
    color: colors.accent,
    flexShrink: 0,
  },

  emptyBox: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: space[2],
    padding: space[3],
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.separator,
    borderRadius: radius.large,
    backgroundColor: SUBTLE_BG,
  },
  emptyText: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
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

export type BotOnboardingMachineOption = {
  readonly id: MachineId;
  readonly name: string;
  readonly isOnline: boolean;
};

/**
 * Pure presentation + interaction surface for the 2-step Bot onboarding flow.
 * Step 1 configures the Bot's name (default "Lody"), speaking tone, and optional working instructions.
 * Step 2 picks the host machine and a supported Bot agent config (Lody Agent or Pi).
 */
export function BotOnboardingView({
  machines,
  lodyAgentConfigs,
  submitting = false,
  onOpenLodyAgentSettings,
  onComplete,
}: {
  machines: readonly BotOnboardingMachineOption[];
  lodyAgentConfigs: readonly AgentConfigMeta[];
  submitting?: boolean;
  onOpenLodyAgentSettings?: () => void;
  onComplete: (params: {
    name: string;
    tone: string;
    instructions: string;
    avatarUrl?: string;
    machineId: MachineId;
    agentConfig: AgentConfigMeta;
  }) => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const defaultToneText = t('bot.tone.defaultText', DEFAULT_BOT_TONE);
  const [step, setStep] = useState<1 | 2>(1);
  const [botName, setBotName] = useState(DEFAULT_BOT_NAME);
  const [editingName, setEditingName] = useState(false);
  const [tone, setTone] = useState(defaultToneText);
  const [instructions, setInstructions] = useState('');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);

  const lodyConfigsByMachine = useMemo(() => {
    const map = new Map<MachineId, AgentConfigMeta[]>();
    for (const config of lodyAgentConfigs) {
      if (!isSupportedBotAgentConfig(config)) continue;
      const list = map.get(config.machineId);
      if (list) list.push(config);
      else map.set(config.machineId, [config]);
    }
    for (const list of map.values()) {
      list.sort((a, b) => {
        const aRank = a.agentType === 'sorbet' ? 0 : 1;
        const bRank = b.agentType === 'sorbet' ? 0 : 1;
        if (aRank !== bRank) return aRank - bRank;
        return a.name.localeCompare(b.name);
      });
    }
    return map;
  }, [lodyAgentConfigs]);

  const sortedMachines = useMemo(
    () =>
      [...machines].sort((a, b) => {
        const aHasAgent = (lodyConfigsByMachine.get(a.id)?.length ?? 0) > 0;
        const bHasAgent = (lodyConfigsByMachine.get(b.id)?.length ?? 0) > 0;
        if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
        if (aHasAgent !== bHasAgent) return aHasAgent ? -1 : 1;
        return a.name.localeCompare(b.name);
      }),
    [lodyConfigsByMachine, machines]
  );

  const [selectedMachineId, setSelectedMachineId] = useState<MachineId | null>(
    () => sortedMachines[0]?.id ?? null
  );

  useEffect(() => {
    if (sortedMachines.length === 0) {
      if (selectedMachineId !== null) setSelectedMachineId(null);
      return;
    }
    if (!selectedMachineId || !sortedMachines.some((m) => m.id === selectedMachineId)) {
      setSelectedMachineId(sortedMachines[0]!.id);
    }
  }, [selectedMachineId, sortedMachines]);

  const machineLodyAgents = useMemo(
    () => (selectedMachineId ? (lodyConfigsByMachine.get(selectedMachineId) ?? []) : []),
    [lodyConfigsByMachine, selectedMachineId]
  );

  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(
    () => machineLodyAgents[0]?.id ?? null
  );

  useEffect(() => {
    if (machineLodyAgents.length === 0) {
      if (selectedAgentId !== null) setSelectedAgentId(null);
      return;
    }
    if (!selectedAgentId || !machineLodyAgents.some((c) => c.id === selectedAgentId)) {
      setSelectedAgentId(machineLodyAgents[0]!.id);
    }
  }, [machineLodyAgents, selectedAgentId]);

  useEffect(() => {
    if (editingName) {
      nameInputRef.current?.focus();
      nameInputRef.current?.select();
    }
  }, [editingName]);

  const effectiveName = botName.trim() || DEFAULT_BOT_NAME;
  const selectedAgentConfig =
    machineLodyAgents.find((config) => config.id === selectedAgentId) ?? null;

  const commitNameEdit = () => {
    setBotName((prev) => prev.trim() || DEFAULT_BOT_NAME);
    setEditingName(false);
  };

  const handleAvatarFileChange = (event: ChangeEvent<HTMLInputElement>) => {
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

  return (
    <div {...stylex.props(styles.page)} data-testid="bot-onboarding">
      <div {...stylex.props(styles.card)}>
        <div {...stylex.props(styles.stepBar)}>
          <div {...stylex.props(styles.stepDots)} aria-hidden="true">
            <span {...stylex.props(styles.stepDot, step === 1 && styles.stepDotActive)} />
            <span {...stylex.props(styles.stepDot, step === 2 && styles.stepDotActive)} />
          </div>
          <span {...stylex.props(styles.stepLabel)}>{step} / 2</span>
        </div>

        {step === 1 ? (
          <>
            <div {...stylex.props(styles.heroRow)}>
              <div {...stylex.props(styles.avatarPickerCol)}>
                <input
                  ref={avatarInputRef}
                  type="file"
                  accept="image/*"
                  data-bot-onboarding-avatar-input=""
                  onChange={handleAvatarFileChange}
                  {...stylex.props(styles.hiddenFileInput)}
                />
                <button
                  type="button"
                  data-bot-onboarding-avatar-btn=""
                  onClick={() => avatarInputRef.current?.click()}
                  aria-label={t('bot.onboarding.uploadAvatar', 'Click to upload avatar')}
                  title={t('bot.onboarding.uploadAvatar', 'Click to upload avatar')}
                  {...stylex.props(stylex.defaultMarker(), styles.avatarPickerBtn)}
                >
                  {avatarUrl ? (
                    <img
                      src={avatarUrl}
                      alt={effectiveName}
                      draggable={false}
                      data-bot-onboarding-avatar-preview=""
                      {...stylex.props(styles.avatarPreviewImg)}
                    />
                  ) : (
                    <LodyBotMascot size={74} />
                  )}
                  <span {...stylex.props(styles.avatarCameraBadge)} aria-hidden="true">
                    <Camera size={13} />
                  </span>
                </button>
                {avatarUrl ? (
                  <button
                    type="button"
                    data-bot-onboarding-avatar-reset=""
                    onClick={() => setAvatarUrl(null)}
                    {...stylex.props(styles.avatarResetBtn)}
                  >
                    <RotateCcw size={11} aria-hidden="true" />
                    {t('bot.onboarding.resetAvatar', 'Default')}
                  </button>
                ) : null}
              </div>
              <div {...stylex.props(styles.identityCol)}>
                <span {...stylex.props(styles.identityEyebrow)}>
                  {t('bot.onboarding.step1Eyebrow', 'Your Bot in Lody')}
                </span>
                {editingName ? (
                  <input
                    ref={nameInputRef}
                    type="text"
                    value={botName}
                    maxLength={40}
                    aria-label={t('bot.onboarding.nameLabel', 'Bot name')}
                    data-bot-onboarding-name-input=""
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
                    {...stylex.props(styles.nameInput)}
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

            <div {...stylex.props(styles.fieldSection)}>
              <div {...stylex.props(styles.fieldLabelRow)}>
                <label htmlFor="bot-onboarding-tone" {...stylex.props(styles.fieldLabel)}>
                  {t('bot.tone.label', 'Tone & Voice')}
                </label>
                {tone.trim() !== defaultToneText.trim() ? (
                  <button
                    type="button"
                    data-bot-onboarding-tone-reset=""
                    onClick={() => setTone(defaultToneText)}
                    {...stylex.props(styles.resetFieldBtn)}
                  >
                    <RotateCcw size={11} aria-hidden="true" />
                    {t('bot.tone.resetDefault', 'Reset to default')}
                  </button>
                ) : null}
              </div>
              <textarea
                id="bot-onboarding-tone"
                value={tone}
                onChange={(event) => setTone(event.target.value)}
                data-bot-onboarding-tone=""
                {...stylex.props(styles.promptTextarea)}
              />
              <p {...stylex.props(styles.fieldHint)}>
                {t(
                  'bot.tone.hint',
                  'Controls how your Bot talks to you. Pre-filled with a natural default—edit or replace freely.'
                )}
              </p>
            </div>

            <div {...stylex.props(styles.fieldSection)}>
              <label htmlFor="bot-onboarding-instructions" {...stylex.props(styles.fieldLabel)}>
                {t('bot.instructions.label', 'Working instructions (optional)')}
              </label>
              <textarea
                id="bot-onboarding-instructions"
                value={instructions}
                onChange={(event) => setInstructions(event.target.value)}
                placeholder={t(
                  'bot.instructions.placeholder',
                  'Guide how your Bot handles tasks—for example: keep updates concise, highlight decisions that need my input, or always run tests before reporting done.'
                )}
                data-bot-onboarding-instructions=""
                {...stylex.props(styles.promptTextarea)}
              />
              <p {...stylex.props(styles.fieldHint)}>
                {t(
                  'bot.instructions.hint',
                  'Optional working rules and preferences your Bot follows across tasks.'
                )}
              </p>
            </div>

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
            <div {...stylex.props(styles.step2Header)}>
              <img
                src={avatarUrl ?? coordinatorIdleAvatarUrl}
                alt=""
                draggable={false}
                {...stylex.props(styles.miniAvatar, Boolean(avatarUrl) && styles.miniAvatarCircle)}
              />
              <div {...stylex.props(styles.step2HeaderText)}>
                <h2 {...stylex.props(styles.step2Title)}>
                  {t('bot.onboarding.step2Title', 'Choose machine & Lody Agent')}
                </h2>
                <p {...stylex.props(styles.step2Subtitle)}>
                  {t(
                    'bot.onboarding.step2Subtitle',
                    '{{name}} runs on Lody Agent or Pi and can dispatch tasks to any of your connected machines and projects.',
                    { name: effectiveName }
                  )}
                </p>
              </div>
            </div>

            <div {...stylex.props(styles.fieldSection)}>
              <span {...stylex.props(styles.fieldLabel)}>
                {t('bot.onboarding.machineLabel', 'Machine')}
              </span>
              {sortedMachines.length === 0 ? (
                <div {...stylex.props(styles.emptyBox)}>
                  <p {...stylex.props(styles.emptyText)}>
                    {t(
                      'bot.onboarding.noMachines',
                      'No connected machines yet. Start Lody on a computer to host your Bot.'
                    )}
                  </p>
                </div>
              ) : (
                <div {...stylex.props(styles.optionList)} data-bot-onboarding-machines="">
                  {sortedMachines.map((machine) => {
                    const selected = machine.id === selectedMachineId;
                    const count = lodyConfigsByMachine.get(machine.id)?.length ?? 0;
                    return (
                      <button
                        key={machine.id}
                        type="button"
                        data-bot-machine-id={machine.id}
                        onClick={() => setSelectedMachineId(machine.id)}
                        {...stylex.props(styles.choiceRow, selected && styles.choiceRowSelected)}
                      >
                        <span {...stylex.props(styles.choiceMain)}>
                          <Laptop size={15} aria-hidden="true" />
                          <span {...stylex.props(styles.choiceTextCol)}>
                            <span {...stylex.props(styles.choiceTitle)}>{machine.name}</span>
                            <span {...stylex.props(styles.choiceMeta)}>
                              {machine.isOnline
                                ? t('bot.onboarding.machineOnline', 'Online')
                                : t('bot.onboarding.machineOffline', 'Offline')}
                              {' · '}
                              {t('bot.onboarding.lodyAgentCount', '{{count}} Agent', {
                                count,
                              })}
                            </span>
                          </span>
                        </span>
                        <span
                          {...stylex.props(
                            machine.isOnline ? styles.statusDotOnline : styles.statusDotOffline
                          )}
                          aria-hidden="true"
                        />
                        {selected ? (
                          <Check size={15} {...stylex.props(styles.checkMark)} aria-hidden="true" />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div {...stylex.props(styles.fieldSection)}>
              <span {...stylex.props(styles.fieldLabel)}>
                {t('bot.onboarding.agentLabel', 'Agent (Lody Agent / Pi)')}
              </span>
              {machineLodyAgents.length === 0 ? (
                <div {...stylex.props(styles.emptyBox)}>
                  <p {...stylex.props(styles.emptyText)}>
                    {t(
                      'bot.onboarding.noLodyAgent',
                      'Bot mode requires a Lody Agent or Pi configuration on the selected machine.'
                    )}
                  </p>
                  {onOpenLodyAgentSettings ? (
                    <Button size="mini" variant="secondary" onClick={onOpenLodyAgentSettings}>
                      <Settings size={13} aria-hidden="true" />
                      {t('bot.onboarding.configureLodyAgent', 'Configure Agent')}
                    </Button>
                  ) : null}
                </div>
              ) : (
                <div {...stylex.props(styles.optionList)} data-bot-onboarding-agents="">
                  {machineLodyAgents.map((config) => {
                    const selected = config.id === selectedAgentId;
                    const defaultModel = config.sessionDefaults?.modelId?.trim();
                    const providerLabel = getBotAgentProviderLabel(config);
                    return (
                      <button
                        key={config.id}
                        type="button"
                        data-bot-agent-id={config.id}
                        onClick={() => setSelectedAgentId(config.id)}
                        {...stylex.props(styles.choiceRow, selected && styles.choiceRowSelected)}
                      >
                        <span {...stylex.props(styles.choiceMain)}>
                          <LodyBotIcon size={16} />
                          <span {...stylex.props(styles.choiceTextCol)}>
                            <span {...stylex.props(styles.choiceTitle)}>{config.name}</span>
                            <span {...stylex.props(styles.choiceMeta)}>
                              {defaultModel ? `${providerLabel} · ${defaultModel}` : providerLabel}
                            </span>
                          </span>
                        </span>
                        {selected ? (
                          <Check size={15} {...stylex.props(styles.checkMark)} aria-hidden="true" />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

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
                    tone: tone.trim(),
                    instructions: instructions.trim(),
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
 * Creates a fresh underlying conversation for an existing `WorkspaceBot`, updates
 * `bot.activeSessionId` in Workspace Flock (keeping the Bot's identity, persona,
 * and permanent `/bots/$botId` URL intact), and archives the previous shell.
 */
export function useResetBotConversation() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const userId = useWorkspaceLocalAccountId();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const allExecutorConfigs = useAtomValue(getAllAgentConfigAtom);
  const schedules = useSchedules();
  const { createSession, archiveSession } = useSessionActions();
  const { upsert: upsertBot } = useWorkspaceBotActions();
  const [creating, setCreating] = useState(false);

  const resetBotConversation = useCallback(
    async (
      bot: WorkspaceBot,
      options?: { workspaceSlug?: string | null; onCreated?: (botId: BotId) => void }
    ): Promise<SessionId | null> => {
      if (creating || !userId) return null;
      setCreating(true);
      try {
        const previousSessionId = bot.activeSessionId;
        const matchedConfig =
          (bot.agentConfigId
            ? allExecutorConfigs.find((cfg) => cfg.id === bot.agentConfigId)
            : undefined) ??
          allExecutorConfigs.find(
            (cfg) => cfg.machineId === bot.machineId && isSupportedBotAgentConfig(cfg)
          );
        const created = await createSession({
          userId,
          machineId: bot.machineId,
          agentConfigId: matchedConfig?.id ?? bot.agentConfigId,
          cliType: matchedConfig?.cliType ?? 'builtin',
          agentType: matchedConfig?.agentType ?? 'sorbet',
          ...(matchedConfig?.customAcp ? { customAcp: matchedConfig.customAcp } : {}),
          ...(matchedConfig?.runtimeOverrides
            ? { runtimeOverrides: matchedConfig.runtimeOverrides }
            : {}),
          ...(matchedConfig?.env ? { env: matchedConfig.env } : {}),
          title: bot.name,
          coordinator: createSessionCoordinatorMarker({ botId: bot.id }),
        });

        await upsertBot({
          ...bot,
          activeSessionId: created.sessionId,
          agentConfigId: matchedConfig?.id ?? bot.agentConfigId,
          updatedAt: Date.now(),
          revision: bot.revision + 1,
        });

        // Retarget any standing Schedules owned by this user that pointed at the
        // Bot's previous conversation so scheduled triggers follow the new session.
        if (runtime) {
          const attachedSchedules = schedules.rows.filter(
            (row) =>
              row.ownerId === userId &&
              !row.scheduledMessage &&
              row.destination.kind === 'existing_session' &&
              row.destination.sessionId === previousSessionId
          );
          if (attachedSchedules.length > 0) {
            void (async () => {
              try {
                const { ScheduleRepository } = await import('@lody/shared/schedule-repository');
                const repo = new ScheduleRepository(runtime.repo, runtime.workspaceId, {
                  protectedContent: runtime.contentMode === 'e2ee',
                  signDeclaration: runtime.signScheduleDeclaration,
                });
                const now = getServerNow();
                for (const row of attachedSchedules) {
                  await runtime
                    .withScheduleStore(row.scheduleId, async () => {
                      const doc = await repo.owned(row.scheduleId, userId);
                      const def = doc.definition;
                      await repo.save({
                        scheduleId: row.scheduleId,
                        actorId: userId,
                        now,
                        activationId: uuid(),
                        activityId: `bot-reset-${row.scheduleId}`,
                        draft: {
                          title: def.title,
                          prompt: doc.prompt,
                          trigger: def.trigger,
                          machineId: def.machineId,
                          agent: def.agent,
                          ...(def.project ? { project: def.project } : {}),
                          ...(def.mcpServerIds !== undefined
                            ? { mcpServerIds: def.mcpServerIds }
                            : {}),
                          destination: { kind: 'existing_session', sessionId: created.sessionId },
                          misfirePolicy: def.misfirePolicy,
                          overlapPolicy: def.overlapPolicy,
                          retryPolicy: def.retryPolicy,
                        },
                      });
                    })
                    .catch(() => {});
                }
              } catch {
                // Best-effort retargeting; never block Bot conversation reset.
              }
            })();
          }
        }

        void archiveSession(previousSessionId, { includeOpenedSessions: false }).catch(() => {});

        if (options?.onCreated) {
          options.onCreated(bot.id);
        } else if (options?.workspaceSlug) {
          void navigate({
            to: '/$workspaceName/bots/$botId',
            params: { workspaceName: options.workspaceSlug, botId: bot.id },
          });
        }
        return created.sessionId;
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : t('bot.onboarding.createFailed', 'Could not start your Bot. Please try again.')
        );
        return null;
      } finally {
        setCreating(false);
      }
    },
    [
      allExecutorConfigs,
      archiveSession,
      createSession,
      creating,
      navigate,
      runtime,
      schedules.rows,
      t,
      upsertBot,
      userId,
    ]
  );

  return { resetBotConversation, creating };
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
  const allExecutorConfigs = useAtomValue(getAllAgentConfigAtom);
  const { machines } = useVisibleMachineMetas({ includeMachineFlock: false });
  const onlineMachines = useOnlineMachines();
  const { createSession } = useSessionActions();
  const { upsert: upsertBot } = useWorkspaceBotActions();
  const [submitting, setSubmitting] = useState(false);

  const onlineIdSet = useMemo(() => new Set(onlineMachines.map((m) => m.id)), [onlineMachines]);

  const machineOptions = useMemo<BotOnboardingMachineOption[]>(
    () =>
      Array.from(machines.entries()).map(([id, meta]) => ({
        id,
        name: meta.name?.trim() || id,
        isOnline: onlineIdSet.has(id),
      })),
    [machines, onlineIdSet]
  );

  const lodyAgentConfigs = useMemo(
    () => allExecutorConfigs.filter((config) => isSupportedBotAgentConfig(config)),
    [allExecutorConfigs]
  );

  const handleComplete = async ({
    name,
    tone,
    instructions,
    avatarUrl,
    machineId,
    agentConfig,
  }: {
    name: string;
    tone: string;
    instructions: string;
    avatarUrl?: string;
    machineId: MachineId;
    agentConfig: AgentConfigMeta;
  }) => {
    if (submitting || !userId || !workspaceId) return;
    setSubmitting(true);
    try {
      const botId = derivePrimaryBotId(workspaceId, userId);
      const created = await createSession({
        userId,
        machineId,
        agentConfigId: agentConfig.id,
        cliType: agentConfig.cliType,
        agentType: agentConfig.agentType,
        customAcp: agentConfig.customAcp,
        runtimeOverrides: agentConfig.runtimeOverrides,
        env: agentConfig.env,
        title: name,
        coordinator: createSessionCoordinatorMarker({ botId }),
      });

      const now = Date.now();
      await upsertBot({
        v: 1,
        id: botId,
        kind: 'primary',
        ownerUserId: userId,
        visibility: 'workspace',
        name,
        ...(avatarUrl ? { avatarUrl } : {}),
        activeSessionId: created.sessionId,
        machineId,
        agentConfigId: agentConfig.id,
        ...(tone.trim() ? { tone: tone.trim() } : {}),
        ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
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
      onOpenLodyAgentSettings={() => openSettings('lody-agent')}
      onComplete={handleComplete}
    />
  );
}
