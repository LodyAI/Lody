import * as stylex from '@stylexjs/stylex';
import {
  createSessionBotMarker,
  createSpecialistBotId,
  DEFAULT_BOT_TONE,
  getBotAgentProviderLabel,
  isSupportedBotAgentConfig,
  type AgentConfigMeta,
  type BotId,
  type BotVisibility,
  type MachineId,
  type McpServerId,
  type WorkspaceBot,
} from '@lody/shared';
import { useWorkspaceBotActions } from '@/hooks/use-workspace-bots-catalog';
import { Button } from '@lody/ui/button';
import { Dialog } from '@lody/ui/dialog';
import { Input } from '@lody/ui/input';
import { Spinner } from '@lody/ui/spinner';
import { Textarea } from '@lody/ui/textarea';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useAtomValue } from 'jotai';
import {
  Archive,
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Globe,
  Laptop,
  Lock,
  Plus,
  RotateCcw,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { v4 as uuid } from 'uuid';
import { currentWorkspaceIdAtom, getAllAgentConfigAtom } from '@/atoms';
import { useOnlineMachines } from '@/hooks/use-online-machines';
import { useProjectSkills } from '@/hooks/use-project-skills';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useWorkspaceCatalog } from '@/hooks/use-workspace-catalog';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { toast } from '@/lib/toast';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
import { LodyBotIcon, readLocalBotAvatarDataUrl } from './lody-bot-icon';

const ACCENT_SOFT = `color-mix(in oklab, transparent, ${colors.accent} 11%)`;
const ACCENT_BORDER = `color-mix(in oklab, transparent, ${colors.accent} 42%)`;
const SUBTLE_FILL = `color-mix(in oklab, transparent, ${colors.label} 4%)`;
const SUBTLE_HOVER = `color-mix(in oklab, transparent, ${colors.label} 7.5%)`;
const DANGER_SOFT = `color-mix(in oklab, transparent, ${colors.destructive} 12%)`;

const styles = stylex.create({
  shell: {
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    maxHeight: 'min(760px, 86vh)',
    backgroundColor: colors.background,
    color: colors.label,
    overflow: 'hidden',
  },
  topBar: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    paddingTop: space[4],
    paddingBottom: space[3],
    paddingLeft: space[4],
    paddingRight: 48,
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    flexShrink: 0,
  },
  stepBarRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  stepPills: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
  },
  stepDot: {
    width: 24,
    height: 4,
    borderRadius: radius.full,
    backgroundColor: colors.separator,
    transitionProperty: 'background-color, width',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  stepDotDone: {
    backgroundColor: ACCENT_BORDER,
  },
  stepDotActive: {
    width: 34,
    backgroundColor: colors.accent,
  },
  stepCounter: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  stepNavRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    flexWrap: 'wrap',
  },
  stepNavBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 26,
    paddingInline: 9,
    borderRadius: radius.full,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: 'transparent',
    backgroundColor: { default: SUBTLE_FILL, ':hover': SUBTLE_HOVER },
    color: colors.secondaryLabel,
    fontSize: 12,
    fontWeight: 500,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  },
  stepNavBtnActive: {
    borderColor: ACCENT_BORDER,
    backgroundColor: { default: ACCENT_SOFT, ':hover': ACCENT_SOFT },
    color: colors.accent,
    fontWeight: 600,
  },
  stepNavBtnDisabled: {
    opacity: 0.45,
    cursor: 'default',
  },
  stepNumCircle: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 15,
    height: 15,
    borderRadius: radius.full,
    backgroundColor: SUBTLE_HOVER,
    fontSize: 10,
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
  },
  stepNumCircleActive: {
    backgroundColor: colors.accent,
    color: colors.background,
  },
  titleStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    minWidth: 0,
  },
  titleMain: {
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    fontWeight: 600,
    color: colors.label,
  },
  titleSub: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  tabStrip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    padding: 3,
    borderRadius: radius.medium,
    backgroundColor: SUBTLE_FILL,
    alignSelf: 'flex-start',
  },
  tabBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    height: 28,
    paddingInline: 10,
    borderRadius: radius.small,
    borderWidth: 0,
    backgroundColor: { default: 'transparent', ':hover': SUBTLE_HOVER },
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    fontWeight: 500,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  },
  tabBtnActive: {
    backgroundColor: { default: colors.background, ':hover': colors.background },
    color: colors.label,
    boxShadow: shadow.card,
  },
  tabBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 16,
    height: 16,
    paddingInline: 4,
    borderRadius: radius.full,
    backgroundColor: ACCENT_SOFT,
    color: colors.accent,
    fontSize: 10,
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
  },

  bodyScroll: {
    display: 'flex',
    flexDirection: 'column',
    gap: 14,
    padding: space[4],
    overflowY: 'auto',
    flex: 1,
    minHeight: 0,
  },
  previewBanner: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    paddingBlock: 9,
    paddingInline: 12,
    borderRadius: radius.large,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: SUBTLE_FILL,
  },
  previewAvatar: {
    width: 32,
    height: 32,
    borderRadius: radius.full,
    objectFit: 'cover',
    flexShrink: 0,
  },
  previewAvatarDefault: {
    width: 28,
    height: 28,
    objectFit: 'contain',
    flexShrink: 0,
  },
  previewTextCol: {
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    flex: 1,
  },
  previewTitleRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
  },
  previewName: {
    fontSize: text.subheadlineSize,
    fontWeight: 600,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  previewDesc: {
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  visibilityTag: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    height: 20,
    paddingInline: 7,
    borderRadius: radius.full,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    color: colors.secondaryLabel,
    fontSize: 11,
    fontWeight: 500,
    flexShrink: 0,
  },
  visibilityTagShared: {
    borderColor: ACCENT_BORDER,
    backgroundColor: ACCENT_SOFT,
    color: colors.accent,
  },

  presetBar: {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
  },
  presetLabel: {
    fontSize: 11,
    fontWeight: 600,
    color: colors.tertiaryLabel,
    textTransform: 'uppercase',
    letterSpacing: '0.03em',
  },
  presetChipRow: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 6,
  },
  presetChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 28,
    paddingInline: 10,
    borderRadius: radius.full,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: { default: colors.elevatedBackground, ':hover': SUBTLE_HOVER },
    color: colors.secondaryLabel,
    fontSize: 12,
    fontWeight: 500,
    cursor: 'pointer',
  },
  presetChipActive: {
    borderColor: ACCENT_BORDER,
    backgroundColor: { default: ACCENT_SOFT, ':hover': ACCENT_SOFT },
    color: colors.accent,
  },

  sectionCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    padding: 14,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
  },
  sectionHeader: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
  },
  sectionTitle: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
    color: colors.label,
  },
  sectionHint: {
    fontSize: 12,
    lineHeight: '1.45',
    color: colors.secondaryLabel,
  },
  identityRow: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: 14,
  },
  avatarCol: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  avatarBtn: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 68,
    height: 68,
    padding: 0,
    borderRadius: radius.full,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.wellBackground,
    cursor: 'pointer',
    overflow: 'visible',
  },
  avatarImg: {
    display: 'block',
    width: 66,
    height: 66,
    borderRadius: radius.full,
    objectFit: 'cover',
  },
  avatarDefaultImg: {
    display: 'block',
    width: 46,
    height: 46,
    objectFit: 'contain',
  },
  avatarCameraBadge: {
    position: 'absolute',
    right: -1,
    bottom: -1,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 22,
    height: 22,
    borderRadius: radius.full,
    borderWidth: 2,
    borderStyle: 'solid',
    borderColor: colors.elevatedBackground,
    backgroundColor: colors.raisedBackground,
    color: colors.secondaryLabel,
  },
  resetAvatarBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 3,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.tertiaryLabel,
    fontSize: 11,
    cursor: 'pointer',
  },
  hiddenInput: {
    display: 'none',
  },
  fieldsCol: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    flex: 1,
    minWidth: 0,
  },
  fieldBlock: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
  },
  fieldLabelRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  fieldLabel: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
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
    backgroundColor: { default: 'transparent', ':hover': SUBTLE_HOVER },
    color: { default: colors.tertiaryLabel, ':hover': colors.label },
    fontSize: 11,
    cursor: 'pointer',
  },

  visibilityGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
    gap: space[2],
  },
  visibilityCard: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 6,
    padding: 12,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: { default: colors.background, ':hover': SUBTLE_FILL },
    textAlign: 'left',
    cursor: 'pointer',
    transitionProperty: 'border-color, background-color',
    transitionDuration: duration.fast,
  },
  visibilityCardActive: {
    borderColor: ACCENT_BORDER,
    backgroundColor: { default: ACCENT_SOFT, ':hover': ACCENT_SOFT },
  },
  visibilityCardHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    width: '100%',
    gap: 6,
  },
  visibilityCardTitle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    fontSize: text.footnoteSize,
    fontWeight: 600,
    color: colors.label,
  },
  visibilityCardDesc: {
    fontSize: 11.5,
    lineHeight: '1.45',
    color: colors.secondaryLabel,
  },

  choiceList: {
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
    paddingBlock: 9,
    paddingInline: 12,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    backgroundColor: { default: colors.background, ':hover': SUBTLE_FILL },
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
    fontSize: text.footnoteSize,
    fontWeight: 600,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  choiceMeta: {
    fontSize: 11.5,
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

  collapsibleToggle: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    width: '100%',
    paddingBlock: 10,
    paddingInline: 12,
    borderRadius: radius.large,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: { default: colors.elevatedBackground, ':hover': SUBTLE_FILL },
    color: colors.label,
    cursor: 'pointer',
    textAlign: 'left',
  },
  collapsibleLeft: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 8,
    fontSize: text.footnoteSize,
    fontWeight: 600,
    color: colors.label,
  },

  chipRow: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 6,
  },
  choiceChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    height: 28,
    paddingInline: 10,
    borderRadius: radius.full,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: { default: colors.background, ':hover': SUBTLE_HOVER },
    color: colors.secondaryLabel,
    fontSize: 12,
    cursor: 'pointer',
  },
  choiceChipActive: {
    borderColor: ACCENT_BORDER,
    backgroundColor: { default: ACCENT_SOFT, ':hover': ACCENT_SOFT },
    color: colors.accent,
    fontWeight: 500,
  },
  optionList: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
  },
  optionRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    paddingBlock: 8,
    paddingInline: 10,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: { default: colors.background, ':hover': SUBTLE_FILL },
    textAlign: 'left',
    cursor: 'pointer',
  },
  optionRowActive: {
    borderColor: ACCENT_BORDER,
    backgroundColor: { default: ACCENT_SOFT, ':hover': ACCENT_SOFT },
  },
  optionText: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    minWidth: 0,
    flex: 1,
  },
  optionName: {
    fontSize: text.footnoteSize,
    fontWeight: 600,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  optionDesc: {
    fontSize: 11,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  addSkillRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
  },
  removableChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 26,
    paddingLeft: 10,
    paddingRight: 6,
    borderRadius: radius.full,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: ACCENT_BORDER,
    backgroundColor: ACCENT_SOFT,
    color: colors.accent,
    fontSize: 12,
    fontWeight: 500,
  },
  chipRemoveBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 16,
    height: 16,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.full,
    backgroundColor: 'transparent',
    color: 'currentColor',
    cursor: 'pointer',
  },
  emptyHint: {
    fontSize: text.footnoteSize,
    color: colors.tertiaryLabel,
  },
  machineReadonly: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
  },
  footerBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingBlock: space[3],
    paddingInline: space[4],
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    flexShrink: 0,
  },
  footerRight: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    marginLeft: 'auto',
  },
  archiveBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    height: 30,
    paddingInline: 10,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: { default: 'transparent', ':hover': DANGER_SOFT },
    color: { default: colors.secondaryLabel, ':hover': colors.destructive },
    fontSize: text.footnoteSize,
    cursor: 'pointer',
  },
});

type SpecialistBotTab = 'general' | 'tools';
type CreateWizardStep = 1 | 2 | 3;

interface SpecialistBotPreset {
  readonly id: string;
  readonly labelKey: string;
  readonly defaultLabel: string;
  readonly nameKey: string;
  readonly defaultName: string;
  readonly descKey: string;
  readonly defaultDesc: string;
  readonly instructionsKey: string;
  readonly defaultInstructions: string;
}

const SPECIALIST_PRESETS: readonly SpecialistBotPreset[] = [
  {
    id: 'issue-triage',
    labelKey: 'bot.specialist.presets.issueTriage.label',
    defaultLabel: 'Issue Triage',
    nameKey: 'bot.specialist.presets.issueTriage.name',
    defaultName: 'Issue Triage',
    descKey: 'bot.specialist.presets.issueTriage.desc',
    defaultDesc:
      'Categorize incoming bugs, summarize repro steps, and highlight urgent regressions.',
    instructionsKey: 'bot.specialist.presets.issueTriage.instructions',
    defaultInstructions:
      'Summarize new issues with severity, affected surface, and clear repro steps. Ask for confirmation before opening implementation tasks.',
  },
  {
    id: 'release-bot',
    labelKey: 'bot.specialist.presets.release.label',
    defaultLabel: 'Release Assistant',
    nameKey: 'bot.specialist.presets.release.name',
    defaultName: 'Release Assistant',
    descKey: 'bot.specialist.presets.release.desc',
    defaultDesc: 'Coordinate release checklists, changelog summaries, and pre-release checks.',
    instructionsKey: 'bot.specialist.presets.release.instructions',
    defaultInstructions:
      'Track pending release blockers, draft concise user-facing release notes, and confirm version tags before triggering any publish step.',
  },
  {
    id: 'pr-review',
    labelKey: 'bot.specialist.presets.prReview.label',
    defaultLabel: 'PR Reviewer',
    nameKey: 'bot.specialist.presets.prReview.name',
    defaultName: 'PR Reviewer',
    descKey: 'bot.specialist.presets.prReview.desc',
    defaultDesc: 'Review pull requests for regressions, security risks, and missing test coverage.',
    instructionsKey: 'bot.specialist.presets.prReview.instructions',
    defaultInstructions:
      'Focus on correctness, security boundaries, and behavioral regressions first. Skip style nits and present actionable findings concisely.',
  },
  {
    id: 'alert-watch',
    labelKey: 'bot.specialist.presets.alertWatch.label',
    defaultLabel: 'Alert Watch',
    nameKey: 'bot.specialist.presets.alertWatch.name',
    defaultName: 'Alert Watch',
    descKey: 'bot.specialist.presets.alertWatch.desc',
    defaultDesc:
      'Monitor CI failures, webhooks, or production alerts and escalate what needs action.',
    instructionsKey: 'bot.specialist.presets.alertWatch.instructions',
    defaultInstructions:
      'Filter noisy alerts, group related failures into a single summary, and attach a decision card only when human intervention is needed.',
  },
];

export interface SpecialistBotDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (next: boolean) => void;
  readonly mode: 'create' | 'edit';
  readonly editBot?: WorkspaceBot | null;
  readonly preferredMachineId?: MachineId | null;
  readonly onCreated?: (botId: BotId) => void;
  readonly onArchived?: (botId: BotId) => void;
}

export function SpecialistBotDialog({
  open,
  onOpenChange,
  mode,
  editBot,
  preferredMachineId,
  onCreated,
  onArchived,
}: SpecialistBotDialogProps) {
  const { t } = useTranslation();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const userId = useWorkspaceLocalAccountId();
  const allExecutorConfigs = useAtomValue(getAllAgentConfigAtom);
  const { machines } = useVisibleMachineMetas({ includeMachineFlock: false });
  const onlineMachines = useOnlineMachines();
  const { servers: workspaceMcpServers } = useWorkspaceCatalog();
  const { createSession, updateSessionMetadata, archiveSession } = useSessionActions();
  const { upsert: upsertBot } = useWorkspaceBotActions();
  const defaultToneText = t('bot.tone.defaultText', DEFAULT_BOT_TONE);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const supportedBotAgentConfigs = useMemo(
    () => allExecutorConfigs.filter((config) => isSupportedBotAgentConfig(config)),
    [allExecutorConfigs]
  );
  const onlineIdSet = useMemo(() => new Set(onlineMachines.map((m) => m.id)), [onlineMachines]);
  const machineCandidates = useMemo(() => {
    const byMachine = new Map<
      MachineId,
      { id: MachineId; name: string; isOnline: boolean; agents: AgentConfigMeta[] }
    >();
    for (const cfg of supportedBotAgentConfigs) {
      const existing = byMachine.get(cfg.machineId);
      if (existing) {
        existing.agents.push(cfg);
      } else {
        const meta = machines.get(cfg.machineId);
        byMachine.set(cfg.machineId, {
          id: cfg.machineId,
          name: meta?.name?.trim() || cfg.machineId,
          isOnline: onlineIdSet.has(cfg.machineId),
          agents: [cfg],
        });
      }
    }
    for (const entry of byMachine.values()) {
      entry.agents.sort((a, b) => {
        const aRank = a.agentType === 'sorbet' ? 0 : 1;
        const bRank = b.agentType === 'sorbet' ? 0 : 1;
        if (aRank !== bRank) return aRank - bRank;
        return a.name.localeCompare(b.name);
      });
    }
    return Array.from(byMachine.values()).sort((a, b) => Number(b.isOnline) - Number(a.isOnline));
  }, [machines, onlineIdSet, supportedBotAgentConfigs]);

  const [activeTab, setActiveTab] = useState<SpecialistBotTab>('general');
  const [createStep, setCreateStep] = useState<CreateWizardStep>(1);
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [showCreateTools, setShowCreateTools] = useState(false);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [tone, setTone] = useState(defaultToneText);
  const [instructions, setInstructions] = useState('');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [visibility, setVisibility] = useState<BotVisibility>('private');
  const [selectedMachineId, setSelectedMachineId] = useState<MachineId | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [mcpServerIds, setMcpServerIds] = useState<McpServerId[]>([]);
  const [skillNames, setSkillNames] = useState<string[]>([]);
  const [customSkillInput, setCustomSkillInput] = useState('');
  const [saving, setSaving] = useState(false);
  const initializedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) {
      initializedKeyRef.current = null;
      return;
    }
    const initKey = `${mode}:${editBot?.id ?? 'new'}`;
    if (initializedKeyRef.current === initKey) return;
    initializedKeyRef.current = initKey;

    setActiveTab('general');
    setCreateStep(1);
    setSelectedPresetId(null);
    setShowCreateTools(false);
    setCustomSkillInput('');
    if (mode === 'edit' && editBot) {
      setName(editBot.name);
      setDescription(editBot.description ?? '');
      setTone(editBot.tone?.trim() || defaultToneText);
      setInstructions(editBot.instructions ?? '');
      setAvatarUrl(editBot.avatarUrl ?? null);
      setVisibility(editBot.visibility);
      setSelectedMachineId(editBot.machineId ?? null);
      setSelectedAgentId(editBot.agentConfigId ?? null);
      setMcpServerIds(editBot.mcpServerIds ? [...editBot.mcpServerIds] : []);
      setSkillNames(editBot.skillNames ? [...editBot.skillNames] : []);
    } else {
      setName('');
      setDescription('');
      setTone(defaultToneText);
      setInstructions('');
      setAvatarUrl(null);
      setVisibility('private');
      const defaultMachineCandidate =
        (preferredMachineId && machineCandidates.find((m) => m.id === preferredMachineId)) ||
        machineCandidates[0] ||
        null;
      setSelectedMachineId(defaultMachineCandidate?.id ?? null);
      setSelectedAgentId(defaultMachineCandidate?.agents[0]?.id ?? null);
      setMcpServerIds([]);
      setSkillNames([]);
    }
  }, [defaultToneText, editBot, machineCandidates, mode, open, preferredMachineId]);

  const selectedMachineAgents = useMemo(
    () => machineCandidates.find((m) => m.id === selectedMachineId)?.agents ?? [],
    [machineCandidates, selectedMachineId]
  );

  useEffect(() => {
    if (mode !== 'create') return;
    if (selectedMachineAgents.length === 0) {
      if (selectedAgentId !== null) setSelectedAgentId(null);
      return;
    }
    if (!selectedAgentId || !selectedMachineAgents.some((a) => a.id === selectedAgentId)) {
      setSelectedAgentId(selectedMachineAgents[0]!.id);
    }
  }, [mode, selectedAgentId, selectedMachineAgents]);

  const skillsSource = useMemo(
    () =>
      open && workspaceId && selectedMachineId
        ? ({
            kind: 'global',
            workspaceId,
            machineId: selectedMachineId,
          } as const)
        : null,
    [open, selectedMachineId, workspaceId]
  );
  const machineSkills = useProjectSkills(skillsSource);
  const availableSkillOptions = useMemo(() => {
    const out: Array<{ name: string; description?: string }> = [];
    const seen = new Set<string>();
    for (const group of machineSkills.groups) {
      for (const skill of group.skills) {
        const trimmed = skill.name.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push({ name: trimmed, description: skill.description });
      }
    }
    return out;
  }, [machineSkills.groups]);

  const handleAvatarChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const encoded = await readLocalBotAvatarDataUrl(file);
      setAvatarUrl(encoded);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  };

  const applyPreset = (preset: SpecialistBotPreset) => {
    setSelectedPresetId(preset.id);
    setName(t(preset.nameKey, preset.defaultName));
    setDescription(t(preset.descKey, preset.defaultDesc));
    setInstructions(t(preset.instructionsKey, preset.defaultInstructions));
  };

  const toggleMcp = (serverId: McpServerId) => {
    setMcpServerIds((prev) =>
      prev.includes(serverId) ? prev.filter((id) => id !== serverId) : [...prev, serverId]
    );
  };

  const toggleSkill = (skillName: string) => {
    const trimmed = skillName.trim();
    if (!trimmed) return;
    setSkillNames((prev) =>
      prev.includes(trimmed) ? prev.filter((s) => s !== trimmed) : [...prev, trimmed]
    );
  };

  const handleAddCustomSkill = () => {
    const trimmed = customSkillInput.trim();
    if (!trimmed) return;
    setSkillNames((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
    setCustomSkillInput('');
  };

  const canProceedFromStep1 = name.trim().length > 0;

  const goToCreateStep = (nextStep: CreateWizardStep) => {
    if (nextStep > 1 && !canProceedFromStep1) {
      toast.error(t('bot.specialist.nameRequired', 'Enter a name for this specialist Bot.'));
      return;
    }
    setCreateStep(nextStep);
  };

  const handleSubmit = async () => {
    const cleanName = name.trim();
    if (!cleanName) {
      toast.error(t('bot.specialist.nameRequired', 'Enter a name for this specialist Bot.'));
      if (mode === 'create') setCreateStep(1);
      else setActiveTab('general');
      return;
    }
    if (!userId || saving) return;

    setSaving(true);
    try {
      if (mode === 'edit' && editBot) {
        await upsertBot({
          ...editBot,
          name: cleanName,
          description: description.trim() || undefined,
          avatarUrl: avatarUrl ?? undefined,
          visibility,
          tone: tone.trim() || undefined,
          instructions: instructions.trim() || undefined,
          mcpServerIds: mcpServerIds.length > 0 ? mcpServerIds : undefined,
          skillNames: skillNames.length > 0 ? skillNames : undefined,
          updatedAt: Date.now(),
          revision: editBot.revision + 1,
        });
        void updateSessionMetadata(editBot.activeSessionId, { title: cleanName }).catch(() => {});
        toast.success(
          t('bot.specialist.savedToast', 'Specialist Bot “{{name}}” updated', { name: cleanName })
        );
        onOpenChange(false);
        return;
      }

      const candidate =
        (selectedMachineId && machineCandidates.find((m) => m.id === selectedMachineId)) ||
        machineCandidates[0];
      const selectedAgent =
        (selectedAgentId && candidate?.agents.find((a) => a.id === selectedAgentId)) ||
        candidate?.agents[0];
      if (!candidate || !selectedAgent) {
        toast.error(
          t(
            'bot.specialist.noLodyAgent',
            'No machine with Lody Agent or Pi available. Configure Lody Agent or Pi in Settings first.'
          )
        );
        return;
      }

      const botId = createSpecialistBotId(userId, uuid());
      const created = await createSession({
        userId,
        machineId: candidate.id,
        agentConfigId: selectedAgent.id,
        cliType: selectedAgent.cliType,
        agentType: selectedAgent.agentType,
        ...(selectedAgent.customAcp ? { customAcp: selectedAgent.customAcp } : {}),
        ...(selectedAgent.runtimeOverrides
          ? { runtimeOverrides: selectedAgent.runtimeOverrides }
          : {}),
        ...(selectedAgent.env ? { env: selectedAgent.env } : {}),
        title: cleanName,
        bot: createSessionBotMarker({ botId }),
      });

      const now = Date.now();
      await upsertBot({
        v: 1,
        id: botId,
        kind: 'specialist',
        ownerUserId: userId,
        visibility,
        name: cleanName,
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(avatarUrl ? { avatarUrl } : {}),
        activeSessionId: created.sessionId,
        machineId: candidate.id,
        agentConfigId: selectedAgent.id,
        ...(tone.trim() ? { tone: tone.trim() } : {}),
        ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
        ...(mcpServerIds.length > 0 ? { mcpServerIds } : {}),
        ...(skillNames.length > 0 ? { skillNames } : {}),
        createdAt: now,
        updatedAt: now,
        revision: 1,
      });

      toast.success(
        t('bot.specialist.createdToast', 'Specialist Bot “{{name}}” created', { name: cleanName })
      );
      onOpenChange(false);
      onCreated?.(botId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const handleArchive = async () => {
    if (mode !== 'edit' || !editBot || saving) return;
    setSaving(true);
    try {
      await upsertBot({
        ...editBot,
        isArchived: true,
        updatedAt: Date.now(),
        revision: editBot.revision + 1,
      });
      await archiveSession(editBot.activeSessionId).catch(() => {});
      toast.success(
        t('bot.specialist.archivedToast', 'Specialist Bot “{{name}}” archived', {
          name: editBot.name,
        })
      );
      onOpenChange(false);
      onArchived?.(editBot.id);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const toolsCount = mcpServerIds.length + skillNames.length;
  const editMachineName = editBot?.machineId
    ? machines.get(editBot.machineId)?.name?.trim() || editBot.machineId
    : null;
  const editAgentConfig = editBot?.agentConfigId
    ? allExecutorConfigs.find((cfg) => cfg.id === editBot.agentConfigId)
    : undefined;
  const editAgentLabel = editBot
    ? (editAgentConfig?.name ?? getBotAgentProviderLabel(editAgentConfig))
    : null;

  const renderVisibilitySelector = () => (
    <div {...stylex.props(styles.fieldBlock)}>
      <span {...stylex.props(styles.fieldLabel)}>
        {t('bot.specialist.visibilitySectionLabel', 'Who can use this Bot')}
      </span>
      <div {...stylex.props(styles.visibilityGrid)}>
        <button
          type="button"
          data-specialist-visibility="private"
          onClick={() => setVisibility('private')}
          {...stylex.props(
            styles.visibilityCard,
            visibility === 'private' && styles.visibilityCardActive
          )}
        >
          <div {...stylex.props(styles.visibilityCardHeader)}>
            <span {...stylex.props(styles.visibilityCardTitle)}>
              <Lock size={13} aria-hidden="true" />
              {t('bot.specialist.visibilityPrivateTitle', 'Private')}
            </span>
            {visibility === 'private' ? (
              <Check size={14} {...stylex.props(styles.checkMark)} aria-hidden="true" />
            ) : null}
          </div>
          <span {...stylex.props(styles.visibilityCardDesc)}>
            {t(
              'bot.specialist.visibilityPrivateHint',
              'Private by default. Only you and your primary Bot can dispatch work here.'
            )}
          </span>
        </button>

        <button
          type="button"
          data-specialist-visibility="workspace"
          onClick={() => setVisibility('workspace')}
          {...stylex.props(
            styles.visibilityCard,
            visibility === 'workspace' && styles.visibilityCardActive
          )}
        >
          <div {...stylex.props(styles.visibilityCardHeader)}>
            <span {...stylex.props(styles.visibilityCardTitle)}>
              <Globe size={13} aria-hidden="true" />
              {t('bot.specialist.visibilityWorkspaceTitle', 'Team Shared')}
            </span>
            {visibility === 'workspace' ? (
              <Check size={14} {...stylex.props(styles.checkMark)} aria-hidden="true" />
            ) : null}
          </div>
          <span {...stylex.props(styles.visibilityCardDesc)}>
            {t(
              'bot.specialist.visibilityWorkspaceHint',
              'Visible under Team Bots for teammates. Each member gets their own private chat.'
            )}
          </span>
        </button>
      </div>
    </div>
  );

  const renderIdentityCard = () => (
    <div {...stylex.props(styles.sectionCard)}>
      <div {...stylex.props(styles.identityRow)}>
        <div {...stylex.props(styles.avatarCol)}>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            aria-label={t('bot.onboarding.uploadAvatar', 'Upload avatar')}
            {...stylex.props(styles.avatarBtn)}
          >
            <img
              src={avatarUrl || coordinatorIdleAvatarUrl}
              alt=""
              {...stylex.props(avatarUrl ? styles.avatarImg : styles.avatarDefaultImg)}
            />
            <span {...stylex.props(styles.avatarCameraBadge)}>
              <Camera size={12} />
            </span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            onChange={(e) => void handleAvatarChange(e)}
            {...stylex.props(styles.hiddenInput)}
          />
          {avatarUrl ? (
            <button
              type="button"
              onClick={() => setAvatarUrl(null)}
              {...stylex.props(styles.resetAvatarBtn)}
            >
              <RotateCcw size={10} />
              {t('bot.onboarding.resetAvatar', 'Default')}
            </button>
          ) : null}
        </div>

        <div {...stylex.props(styles.fieldsCol)}>
          <div {...stylex.props(styles.fieldBlock)}>
            <span {...stylex.props(styles.fieldLabel)}>
              {t('bot.specialist.nameLabel', 'Bot Name')}
            </span>
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t(
                'bot.specialist.namePlaceholder',
                'e.g. Release Bot, Issue Triage, Sentiment Watch'
              )}
              data-specialist-name-input=""
            />
          </div>

          <div {...stylex.props(styles.fieldBlock)}>
            <span {...stylex.props(styles.fieldLabel)}>
              {t('bot.specialist.descriptionLabel', 'Responsibility (Optional)')}
            </span>
            <Input
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder={t(
                'bot.specialist.descriptionPlaceholder',
                'One-line scope so your primary Bot knows when to dispatch tasks here'
              )}
              data-specialist-description-input=""
            />
          </div>
        </div>
      </div>
    </div>
  );

  const renderBehaviorFields = () => (
    <div {...stylex.props(styles.sectionCard)}>
      <div {...stylex.props(styles.fieldBlock)}>
        <div {...stylex.props(styles.fieldLabelRow)}>
          <span {...stylex.props(styles.fieldLabel)}>{t('bot.tone.label', 'Tone & Voice')}</span>
          {tone.trim() !== defaultToneText.trim() ? (
            <button
              type="button"
              onClick={() => setTone(defaultToneText)}
              {...stylex.props(styles.resetFieldBtn)}
            >
              <RotateCcw size={10} aria-hidden="true" />
              {t('bot.tone.resetDefault', 'Reset to default')}
            </button>
          ) : null}
        </div>
        <Textarea
          rows={mode === 'create' ? 3 : 2}
          value={tone}
          data-specialist-tone-input=""
          onChange={(event) => setTone(event.target.value)}
        />
        <span {...stylex.props(styles.sectionHint)}>
          {t(
            'bot.tone.hint',
            'Controls how your Bot talks to you. Pre-filled with a natural default—edit or replace freely.'
          )}
        </span>
      </div>

      <div {...stylex.props(styles.fieldBlock)}>
        <span {...stylex.props(styles.fieldLabel)}>
          {t('bot.instructions.label', 'Working instructions (optional)')}
        </span>
        <Textarea
          rows={mode === 'create' ? 5 : 3}
          value={instructions}
          data-specialist-instructions-input=""
          onChange={(event) => setInstructions(event.target.value)}
          placeholder={t(
            'bot.specialist.promptPlaceholder',
            'Describe workflow rules, reporting style, or guardrails for this Bot…'
          )}
        />
      </div>
    </div>
  );

  const renderToolsSections = () => (
    <>
      <div {...stylex.props(styles.sectionCard)}>
        <div {...stylex.props(styles.sectionHeader)}>
          <span {...stylex.props(styles.sectionTitle)}>
            {t('bot.specialist.mcpSectionTitle', 'Default MCP Servers')}
          </span>
          <span {...stylex.props(styles.sectionHint)}>
            {t(
              'bot.specialist.mcpSectionHint',
              'Preselected for turns in this Bot. Explicit project-level MCP disables ([]) are still respected.'
            )}
          </span>
        </div>
        {workspaceMcpServers.length === 0 ? (
          <span {...stylex.props(styles.emptyHint)}>
            {t('bot.specialist.mcpEmpty', 'No MCP servers configured in this workspace yet.')}
          </span>
        ) : (
          <div {...stylex.props(styles.optionList)}>
            {workspaceMcpServers.map((server) => {
              const selected = mcpServerIds.includes(server.id);
              return (
                <button
                  key={server.id}
                  type="button"
                  onClick={() => toggleMcp(server.id)}
                  {...stylex.props(styles.optionRow, selected && styles.optionRowActive)}
                >
                  <div {...stylex.props(styles.optionText)}>
                    <span {...stylex.props(styles.optionName)}>{server.name}</span>
                    {server.description ? (
                      <span {...stylex.props(styles.optionDesc)}>{server.description}</span>
                    ) : null}
                  </div>
                  {selected ? <Check size={14} {...stylex.props(styles.checkMark)} /> : null}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div {...stylex.props(styles.sectionCard)}>
        <div {...stylex.props(styles.sectionHeader)}>
          <span {...stylex.props(styles.sectionTitle)}>
            {t('bot.specialist.skillsSectionTitle', 'Bound Skills')}
          </span>
          <span {...stylex.props(styles.sectionHint)}>
            {t(
              'bot.specialist.skillsSectionHint',
              'Attach standard procedures (SOPs) so this specialist Bot applies them automatically.'
            )}
          </span>
        </div>

        {skillNames.length > 0 ? (
          <div {...stylex.props(styles.chipRow)}>
            {skillNames.map((skill) => (
              <span key={skill} {...stylex.props(styles.removableChip)}>
                {skill}
                <button
                  type="button"
                  onClick={() => toggleSkill(skill)}
                  aria-label={t('common.remove', 'Remove')}
                  {...stylex.props(styles.chipRemoveBtn)}
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        ) : null}

        <div {...stylex.props(styles.addSkillRow)}>
          <Input
            value={customSkillInput}
            onChange={(event) => setCustomSkillInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                handleAddCustomSkill();
              }
            }}
            placeholder={t(
              'bot.specialist.skillInputPlaceholder',
              'Type a skill name and press Enter…'
            )}
          />
          <Button variant="ghost" onClick={handleAddCustomSkill}>
            <Plus size={14} />
            {t('bot.specialist.addSkill', 'Add')}
          </Button>
        </div>

        {availableSkillOptions.length > 0 ? (
          <div {...stylex.props(styles.chipRow)}>
            {availableSkillOptions.map((skill) => {
              const selected = skillNames.includes(skill.name);
              return (
                <button
                  key={skill.name}
                  type="button"
                  onClick={() => toggleSkill(skill.name)}
                  title={skill.description}
                  {...stylex.props(styles.choiceChip, selected && styles.choiceChipActive)}
                >
                  {selected ? <Check size={12} /> : <Plus size={12} />}
                  {skill.name}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
    </>
  );

  const renderPreviewBanner = () => (
    <div {...stylex.props(styles.previewBanner)}>
      <img
        src={avatarUrl || coordinatorIdleAvatarUrl}
        alt=""
        draggable={false}
        {...stylex.props(avatarUrl ? styles.previewAvatar : styles.previewAvatarDefault)}
      />
      <div {...stylex.props(styles.previewTextCol)}>
        <div {...stylex.props(styles.previewTitleRow)}>
          <span {...stylex.props(styles.previewName)}>
            {name.trim() || t('bot.specialist.createTitle', 'New Specialist Bot')}
          </span>
          <span
            {...stylex.props(
              styles.visibilityTag,
              visibility === 'workspace' && styles.visibilityTagShared
            )}
          >
            {visibility === 'workspace' ? (
              <Globe size={10} aria-hidden="true" />
            ) : (
              <Lock size={10} aria-hidden="true" />
            )}
            {visibility === 'workspace'
              ? t('bot.specialist.visibilityWorkspaceTitle', 'Team Shared')
              : t('bot.specialist.visibilityPrivateTitle', 'Private')}
          </span>
        </div>
        {description.trim() ? (
          <span {...stylex.props(styles.previewDesc)}>{description.trim()}</span>
        ) : null}
      </div>
    </div>
  );

  const wizardSubtitle =
    createStep === 1
      ? t(
          'bot.specialist.wizard.step1Subtitle',
          'Give your specialist Bot a clear identity, role, and visibility.'
        )
      : createStep === 2
        ? t(
            'bot.specialist.wizard.step2Subtitle',
            'Shape how it speaks and what workflow rules it should follow.'
          )
        : t(
            'bot.specialist.wizard.step3Subtitle',
            'Choose where this Bot runs and optionally attach MCP servers or Skills.'
          );

  const wizardStepsMeta: ReadonlyArray<{ step: CreateWizardStep; label: string }> = [
    { step: 1, label: t('bot.specialist.wizard.step1Label', 'Identity') },
    { step: 2, label: t('bot.specialist.wizard.step2Label', 'Behavior') },
    { step: 3, label: t('bot.specialist.wizard.step3Label', 'Runtime & Tools') },
  ];

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content
        width="min(620px, 94vw)"
        padding="none"
        gap="none"
        data-testid="specialist-bot-dialog"
      >
        <div {...stylex.props(styles.shell)}>
          <div {...stylex.props(styles.topBar)}>
            {mode === 'create' ? (
              <>
                <div {...stylex.props(styles.stepBarRow)}>
                  <div {...stylex.props(styles.stepPills)} aria-hidden="true">
                    {([1, 2, 3] as const).map((stepNum) => (
                      <span
                        key={stepNum}
                        {...stylex.props(
                          styles.stepDot,
                          createStep > stepNum && styles.stepDotDone,
                          createStep === stepNum && styles.stepDotActive
                        )}
                      />
                    ))}
                  </div>
                  <span {...stylex.props(styles.stepCounter)} data-specialist-step-counter="">
                    {createStep} / 3
                  </span>
                </div>

                <div {...stylex.props(styles.titleStack)}>
                  <Dialog.Title xstyle={styles.titleMain}>
                    {t('bot.specialist.createTitle', 'New Specialist Bot')}
                  </Dialog.Title>
                  <Dialog.Description xstyle={styles.titleSub}>{wizardSubtitle}</Dialog.Description>
                </div>

                <div {...stylex.props(styles.stepNavRow)} role="tablist">
                  {wizardStepsMeta.map(({ step, label }) => {
                    const active = createStep === step;
                    const disabled = step > 1 && !canProceedFromStep1;
                    return (
                      <button
                        key={step}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        disabled={disabled}
                        data-specialist-wizard-step={step}
                        onClick={() => goToCreateStep(step)}
                        {...stylex.props(
                          styles.stepNavBtn,
                          active && styles.stepNavBtnActive,
                          disabled && styles.stepNavBtnDisabled
                        )}
                      >
                        <span
                          {...stylex.props(
                            styles.stepNumCircle,
                            active && styles.stepNumCircleActive
                          )}
                        >
                          {createStep > step ? <Check size={9} /> : step}
                        </span>
                        {label}
                      </button>
                    );
                  })}
                </div>
              </>
            ) : (
              <>
                <div {...stylex.props(styles.titleStack)}>
                  <Dialog.Title xstyle={styles.titleMain}>
                    {t('bot.specialist.editTitle', 'Specialist Bot Settings')}
                  </Dialog.Title>
                  <Dialog.Description xstyle={styles.titleSub}>
                    {t(
                      'bot.specialist.dialogSubtitle',
                      'Create a dedicated Bot with isolated context for a specific role. You can configure MCP and Skills anytime.'
                    )}
                  </Dialog.Description>
                </div>

                <div {...stylex.props(styles.tabStrip)} role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'general'}
                    data-specialist-tab="general"
                    onClick={() => setActiveTab('general')}
                    {...stylex.props(styles.tabBtn, activeTab === 'general' && styles.tabBtnActive)}
                  >
                    <Sparkles size={13} />
                    {t('bot.specialist.tabs.general', 'General')}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'tools'}
                    data-specialist-tab="tools"
                    onClick={() => setActiveTab('tools')}
                    {...stylex.props(styles.tabBtn, activeTab === 'tools' && styles.tabBtnActive)}
                  >
                    <Wrench size={13} />
                    {t('bot.specialist.tabs.tools', 'MCP & Skills')}
                    {toolsCount > 0 ? (
                      <span {...stylex.props(styles.tabBadge)}>{toolsCount}</span>
                    ) : null}
                  </button>
                </div>
              </>
            )}
          </div>

          <div {...stylex.props(styles.bodyScroll)}>
            {mode === 'create' ? (
              createStep === 1 ? (
                <>
                  <div {...stylex.props(styles.presetBar)}>
                    <span {...stylex.props(styles.presetLabel)}>
                      {t('bot.specialist.wizard.presetsLabel', 'Quick-start templates (optional)')}
                    </span>
                    <div {...stylex.props(styles.presetChipRow)}>
                      {SPECIALIST_PRESETS.map((preset) => (
                        <button
                          key={preset.id}
                          type="button"
                          data-specialist-preset={preset.id}
                          onClick={() => applyPreset(preset)}
                          {...stylex.props(
                            styles.presetChip,
                            selectedPresetId === preset.id && styles.presetChipActive
                          )}
                        >
                          <Sparkles size={11} aria-hidden="true" />
                          {t(preset.labelKey, preset.defaultLabel)}
                        </button>
                      ))}
                    </div>
                  </div>
                  {renderIdentityCard()}
                  <div {...stylex.props(styles.sectionCard)}>{renderVisibilitySelector()}</div>
                </>
              ) : createStep === 2 ? (
                <>
                  {renderPreviewBanner()}
                  {renderBehaviorFields()}
                </>
              ) : (
                <>
                  {renderPreviewBanner()}
                  <div {...stylex.props(styles.sectionCard)}>
                    <div {...stylex.props(styles.sectionHeader)}>
                      <span {...stylex.props(styles.sectionTitle)}>
                        {t('bot.specialist.runtimeTitle', 'Execution Machine & Agent')}
                      </span>
                      <span {...stylex.props(styles.sectionHint)}>
                        {t(
                          'bot.specialist.runtimeHint',
                          'Specialist Bots run on Lody Agent or Pi and inherit isolated Connectors in their right panel.'
                        )}
                      </span>
                    </div>

                    {machineCandidates.length === 0 ? (
                      <span {...stylex.props(styles.emptyHint)}>
                        {t(
                          'bot.specialist.noLodyAgent',
                          'No machine with Lody Agent or Pi available. Configure Lody Agent or Pi in Settings first.'
                        )}
                      </span>
                    ) : (
                      <>
                        <div {...stylex.props(styles.fieldBlock)}>
                          <span {...stylex.props(styles.fieldLabel)}>
                            {t('bot.onboarding.machineLabel', 'Machine')}
                          </span>
                          <div {...stylex.props(styles.choiceList)}>
                            {machineCandidates.map((candidate) => {
                              const selected = selectedMachineId === candidate.id;
                              return (
                                <button
                                  key={candidate.id}
                                  type="button"
                                  data-specialist-machine-id={candidate.id}
                                  onClick={() => setSelectedMachineId(candidate.id)}
                                  {...stylex.props(
                                    styles.choiceRow,
                                    selected && styles.choiceRowSelected
                                  )}
                                >
                                  <span {...stylex.props(styles.choiceMain)}>
                                    <Laptop size={15} aria-hidden="true" />
                                    <span {...stylex.props(styles.choiceTextCol)}>
                                      <span {...stylex.props(styles.choiceTitle)}>
                                        {candidate.name}
                                      </span>
                                      <span {...stylex.props(styles.choiceMeta)}>
                                        {candidate.isOnline
                                          ? t('bot.onboarding.machineOnline', 'Online')
                                          : t('bot.onboarding.machineOffline', 'Offline')}
                                        {' · '}
                                        {t('bot.onboarding.lodyAgentCount', '{{count}} Agent', {
                                          count: candidate.agents.length,
                                        })}
                                      </span>
                                    </span>
                                  </span>
                                  <span
                                    {...stylex.props(
                                      candidate.isOnline
                                        ? styles.statusDotOnline
                                        : styles.statusDotOffline
                                    )}
                                    aria-hidden="true"
                                  />
                                  {selected ? (
                                    <Check
                                      size={15}
                                      {...stylex.props(styles.checkMark)}
                                      aria-hidden="true"
                                    />
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        {selectedMachineAgents.length > 0 ? (
                          <div {...stylex.props(styles.fieldBlock)}>
                            <span {...stylex.props(styles.fieldLabel)}>
                              {t('bot.onboarding.agentLabel', 'Agent (Lody Agent / Pi)')}
                            </span>
                            <div {...stylex.props(styles.choiceList)} data-specialist-agents="">
                              {selectedMachineAgents.map((agent) => {
                                const selected = selectedAgentId === agent.id;
                                const providerLabel = getBotAgentProviderLabel(agent);
                                const defaultModel = agent.sessionDefaults?.modelId?.trim();
                                return (
                                  <button
                                    key={agent.id}
                                    type="button"
                                    data-specialist-agent-id={agent.id}
                                    onClick={() => setSelectedAgentId(agent.id)}
                                    {...stylex.props(
                                      styles.choiceRow,
                                      selected && styles.choiceRowSelected
                                    )}
                                  >
                                    <span {...stylex.props(styles.choiceMain)}>
                                      <LodyBotIcon size={15} />
                                      <span {...stylex.props(styles.choiceTextCol)}>
                                        <span {...stylex.props(styles.choiceTitle)}>
                                          {agent.name}
                                        </span>
                                        <span {...stylex.props(styles.choiceMeta)}>
                                          {defaultModel
                                            ? `${providerLabel} · ${defaultModel}`
                                            : providerLabel}
                                        </span>
                                      </span>
                                    </span>
                                    {selected ? (
                                      <Check
                                        size={15}
                                        {...stylex.props(styles.checkMark)}
                                        aria-hidden="true"
                                      />
                                    ) : null}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        ) : null}
                      </>
                    )}
                  </div>

                  <button
                    type="button"
                    data-specialist-toggle-tools=""
                    onClick={() => setShowCreateTools((prev) => !prev)}
                    {...stylex.props(styles.collapsibleToggle)}
                  >
                    <span {...stylex.props(styles.collapsibleLeft)}>
                      <Wrench size={14} aria-hidden="true" />
                      {t('bot.specialist.wizard.optionalToolsLabel', 'MCP & Skills (Optional)')}
                      {toolsCount > 0 ? (
                        <span {...stylex.props(styles.tabBadge)}>{toolsCount}</span>
                      ) : null}
                    </span>
                    {showCreateTools ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </button>

                  {showCreateTools ? renderToolsSections() : null}
                </>
              )
            ) : activeTab === 'general' ? (
              <>
                {renderIdentityCard()}
                {renderBehaviorFields()}
                <div {...stylex.props(styles.sectionCard)}>{renderVisibilitySelector()}</div>
                <div {...stylex.props(styles.sectionCard)}>
                  <div {...stylex.props(styles.sectionHeader)}>
                    <span {...stylex.props(styles.sectionTitle)}>
                      {t('bot.specialist.runtimeTitle', 'Execution Machine & Agent')}
                    </span>
                    <span {...stylex.props(styles.sectionHint)}>
                      {t(
                        'bot.specialist.runtimeHint',
                        'Specialist Bots run on Lody Agent or Pi and inherit isolated Connectors in their right panel.'
                      )}
                    </span>
                  </div>
                  <span {...stylex.props(styles.machineReadonly)}>
                    <Laptop size={14} />
                    {editMachineName ?? t('common.unknown', 'Unknown')}
                    {editAgentLabel ? ` · ${editAgentLabel}` : ''}
                  </span>
                </div>
              </>
            ) : (
              renderToolsSections()
            )}
          </div>

          <div {...stylex.props(styles.footerBar)}>
            {mode === 'edit' && editBot ? (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleArchive()}
                data-specialist-archive-btn=""
                {...stylex.props(styles.archiveBtn)}
              >
                <Archive size={13} />
                {t('bot.specialist.archiveBtn', 'Archive Bot')}
              </button>
            ) : mode === 'create' && createStep > 1 ? (
              <Button
                variant="ghost"
                disabled={saving}
                data-specialist-wizard-back=""
                onClick={() => setCreateStep((prev) => (prev === 3 ? 2 : 1))}
              >
                <ArrowLeft size={14} aria-hidden="true" />
                {t('bot.onboarding.back', 'Back')}
              </Button>
            ) : null}

            <div {...stylex.props(styles.footerRight)}>
              <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={saving}>
                {t('common.cancel', 'Cancel')}
              </Button>

              {mode === 'create' && createStep < 3 ? (
                <Button
                  variant="primary"
                  disabled={createStep === 1 && !canProceedFromStep1}
                  data-specialist-wizard-next=""
                  onClick={() => goToCreateStep(createStep === 1 ? 2 : 3)}
                >
                  {t('bot.onboarding.next', 'Next')}
                  <ArrowRight size={14} aria-hidden="true" />
                </Button>
              ) : (
                <Button
                  variant="primary"
                  disabled={saving || (mode === 'create' && machineCandidates.length === 0)}
                  onClick={() => void handleSubmit()}
                  data-specialist-submit-btn=""
                >
                  {saving ? (
                    <Spinner size="small" />
                  ) : mode === 'create' ? (
                    <Sparkles size={14} aria-hidden="true" />
                  ) : null}
                  {saving
                    ? t('common.saving', 'Saving…')
                    : mode === 'edit'
                      ? t('common.save', 'Save')
                      : t('bot.specialist.createBtn', 'Create Bot')}
                </Button>
              )}
            </div>
          </div>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
