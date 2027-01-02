import * as stylex from '@stylexjs/stylex';
import {
  DEFAULT_BOT_SOUL_TONE,
  MEMORY_SOUL_FILE,
  buildDefaultSoulMarkdown,
  createSpecialistBotId,
  getAcpCapabilityCacheKey,
  getBotAgentProviderLabel,
  isLodyMemoryBinding,
  isSupportedBotAgentConfig,
  type BotId,
  type BotVisibility,
  type MachineId,
  type McpServerId,
  type MemoryBinding,
  type WorkspaceBot,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Dialog } from '@lody/ui/dialog';
import { Input } from '@lody/ui/input';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useAtomValue } from 'jotai';
import {
  Archive,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Globe,
  Laptop,
  Lock,
  Plus,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { v4 as uuid } from 'uuid';
import { currentWorkspaceIdAtom, getAllAgentConfigAtom } from '@/atoms';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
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
import { useOnlineMachines } from '@/hooks/use-online-machines';
import { useProjectSkills } from '@/hooks/use-project-skills';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useWorkspaceCatalogSelector } from '@/hooks/use-workspace-catalog';
import {
  resolveBotAvatarUrl,
  useWorkspaceBotActions,
  useWorkspaceBotsCatalog,
} from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { runConfirmedAction } from '@/lib/run-confirmed-action';
import { toast } from '@/lib/toast';
import { deleteWorkspaceBotAvatar, writeWorkspaceBotAvatar } from '@/lib/workspace-catalog-write';
import {
  BotAvatarPicker,
  BotMachineAgentPicker,
  BotPreviewBanner,
  BotSoulField,
  BotWizardProgress,
  botFormStyles,
  buildBotMachineOptions,
  useBotMachineAgentOptions,
} from './bot-form-primitives';
import {
  createBotSession,
  saveBotProfileAndTitle,
  syncBotAvatarMutation,
} from './bot-session-lifecycle';
import { useBotRunConfigSummary } from './bot-run-config';
import { SwitchBotMachineDialog } from './switch-bot-machine-dialog';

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
    backgroundColor: colors.elevatedBackground,
    flexShrink: 0,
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
    fontSize: text.footnoteSize,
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
    fontSize: text.captionSize,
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
    fontSize: text.captionSize,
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
    fontSize: text.captionSize,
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
    fontSize: text.captionSize,
    fontWeight: 600,
    color: colors.tertiaryLabel,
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
    fontSize: text.footnoteSize,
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
    fontSize: text.footnoteSize,
    lineHeight: '1.45',
    color: colors.secondaryLabel,
  },
  soulTextarea: {
    minHeight: 140,
    maxHeight: 280,
    resize: 'vertical',
  },
  identityRow: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: 14,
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
  fieldLabel: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
    color: colors.label,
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
    fontSize: text.footnoteSize,
    cursor: 'pointer',
  },
  choiceChipActive: {
    borderColor: ACCENT_BORDER,
    backgroundColor: { default: ACCENT_SOFT, ':hover': ACCENT_SOFT },
    color: colors.accent,
    fontWeight: 500,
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
    fontSize: text.footnoteSize,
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
  machineReadonlyRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    flexWrap: 'wrap',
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

const SPECIALIST_SOUL_DATA_ATTRS = {
  input: 'data-specialist-soul-input',
  reset: 'data-specialist-soul-reset',
} as const;

const SPECIALIST_PICKER_DATA_ATTRS = {
  machineItem: 'data-specialist-machine-id',
  agentList: 'data-specialist-agents',
  agentItem: 'data-specialist-agent-id',
} as const;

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

interface SpecialistBotDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (next: boolean) => void;
  readonly mode: 'create' | 'edit';
  readonly editBot?: WorkspaceBot | null;
  readonly preferredMachineId?: MachineId | null;
  /** Who a new Bot starts out visible to. */
  readonly initialVisibility?: WorkspaceBot['visibility'];
  readonly onCreated?: (botId: BotId) => void;
  readonly onArchived?: (botId: BotId) => void;
}

export function SpecialistBotDialog({
  open,
  onOpenChange,
  mode,
  editBot,
  preferredMachineId,
  initialVisibility = 'private',
  onCreated,
  onArchived,
}: SpecialistBotDialogProps) {
  const { t } = useTranslation();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const effectiveOnlineMachineIds = useEffectiveOnlineMachineIds();
  const userId = useWorkspaceLocalAccountId();
  const allExecutorConfigs = useAtomValue(getAllAgentConfigAtom);
  const { machines } = useVisibleMachineMetas({ includeMachineFlock: false });
  const onlineMachines = useOnlineMachines();
  const workspaceMcpServers = useWorkspaceCatalogSelector((snapshot) => snapshot.servers);
  const { avatarsByBotId } = useWorkspaceBotsCatalog();
  const { repos: memoryRepos } = useMemoryRepos();
  const { readFile, writeFile } = useMemoryRepoActions();
  const { createSession, updateSessionMetadata, archiveSession } = useSessionActions();
  const { upsert: upsertBot } = useWorkspaceBotActions();
  const defaultSoulTone = t('bot.soul.defaultTone', DEFAULT_BOT_SOUL_TONE);
  const defaultSoul = useMemo(
    () => buildDefaultSoulMarkdown({ name: '', tone: defaultSoulTone }),
    [defaultSoulTone]
  );

  const supportedBotAgentConfigs = useMemo(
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
  const machineOptions = useMemo(
    () => buildBotMachineOptions(machines, onlineMachines, supportedBotAgentConfigs),
    [machines, onlineMachines, supportedBotAgentConfigs]
  );
  const {
    sortedMachines: machineCandidates,
    agentsByMachine,
    selectedMachineId,
    setSelectedMachineId,
    selectedMachineAgents,
    selectedAgentId,
    setSelectedAgentId,
  } = useBotMachineAgentOptions({
    machines: machineOptions,
    agentConfigs: supportedBotAgentConfigs,
    requireAgents: true,
    autoSelect: open && mode === 'create',
    preferredMachineId,
  });

  const [activeTab, setActiveTab] = useState<SpecialistBotTab>('general');
  const [createStep, setCreateStep] = useState<CreateWizardStep>(1);
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [showCreateTools, setShowCreateTools] = useState(false);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [soul, setSoul] = useState(defaultSoul);
  const [initialLoadedSoul, setInitialLoadedSoul] = useState<string | null>(null);
  const [soulLoading, setSoulLoading] = useState(false);
  const [soulLoaded, setSoulLoaded] = useState(false);
  const [soulUnavailable, setSoulUnavailable] = useState(false);
  const [memoryBinding, setMemoryBinding] = useState<MemoryBinding | undefined>(undefined);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [avatarTouched, setAvatarTouched] = useState(false);
  const [visibility, setVisibility] = useState<BotVisibility>('private');
  const [mcpServerIds, setMcpServerIds] = useState<McpServerId[]>([]);
  const [skillNames, setSkillNames] = useState<string[]>([]);
  const [customSkillInput, setCustomSkillInput] = useState('');
  const [switchMachineOpen, setSwitchMachineOpen] = useState(false);
  const initializedKeyRef = useRef<string | null>(null);
  const soulLoadGenRef = useRef(0);
  const loadedMemoryIdRef = useRef<string | null>(null);

  const preferredBotMachineId =
    mode === 'edit'
      ? (editBot?.machineId ?? selectedMachineId)
      : (selectedMachineId ?? machineCandidates[0]?.id ?? null);
  const selectedMemoryId = isLodyMemoryBinding(memoryBinding) ? memoryBinding.memoryId : null;
  const hasExternalMemoryBinding = memoryBinding != null && selectedMemoryId === null;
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
        preferredMachineId: preferredBotMachineId,
        onlineMachineIds: effectiveOnlineMachineIds,
      });
    }
    return preferredBotMachineId;
  }, [
    effectiveOnlineMachineIds,
    localMachineId,
    preferredBotMachineId,
    selectedMemoryId,
    selectedMemoryRepo,
  ]);
  const memoryTargetMachineStatus = useMachineOnlineStatus(memoryTargetMachineId);
  const memoryTargetMachineOffline =
    memoryTargetMachineId !== null &&
    memoryTargetMachineId !== localMachineId &&
    memoryTargetMachineStatus === 'offline';

  const editDefaultSoul = useMemo(
    () =>
      mode === 'edit' && editBot
        ? buildDefaultSoulMarkdown({
            name: editBot.name,
            role: editBot.description,
            tone: defaultSoulTone,
          })
        : defaultSoul,
    [defaultSoul, defaultSoulTone, editBot, mode]
  );

  useEffect(() => {
    if (!open) {
      initializedKeyRef.current = null;
      soulLoadGenRef.current += 1;
      loadedMemoryIdRef.current = null;
      return;
    }
    const initKey = `${mode}:${editBot?.id ?? 'new'}`;
    if (initializedKeyRef.current === initKey) return;
    initializedKeyRef.current = initKey;
    soulLoadGenRef.current += 1;
    loadedMemoryIdRef.current = null;

    setActiveTab('general');
    setCreateStep(1);
    setSelectedPresetId(null);
    setShowCreateTools(false);
    setCustomSkillInput('');
    setAvatarTouched(false);
    if (mode === 'edit' && editBot) {
      setName(editBot.name);
      setDescription(editBot.description ?? '');
      setMemoryBinding(editBot.memory);
      setInitialLoadedSoul(null);
      setSoulLoaded(false);
      if (isLodyMemoryBinding(editBot.memory)) {
        setSoul('');
        setSoulLoading(true);
        setSoulUnavailable(false);
      } else if (editBot.memory) {
        setSoul('');
        setSoulLoading(false);
        setSoulUnavailable(true);
      } else {
        setSoul(
          buildDefaultSoulMarkdown({
            name: editBot.name,
            role: editBot.description,
            tone: defaultSoulTone,
          })
        );
        setSoulLoading(false);
        setSoulUnavailable(false);
      }
      setAvatarUrl(resolveBotAvatarUrl(editBot, avatarsByBotId));
      setVisibility(editBot.visibility);
      setSelectedMachineId(editBot.machineId ?? null);
      setSelectedAgentId(editBot.agentConfigId ?? null);
      setMcpServerIds(editBot.mcpServerIds ? [...editBot.mcpServerIds] : []);
      setSkillNames(editBot.skillNames ? [...editBot.skillNames] : []);
    } else {
      setName('');
      setDescription('');
      setMemoryBinding(undefined);
      setSoul(defaultSoul);
      setInitialLoadedSoul(null);
      setSoulLoading(false);
      setSoulLoaded(false);
      setSoulUnavailable(false);
      setAvatarUrl(null);
      setVisibility(initialVisibility);
      const defaultMachineCandidate =
        (preferredMachineId && machineCandidates.find((m) => m.id === preferredMachineId)) ||
        machineCandidates[0] ||
        null;
      setSelectedMachineId(defaultMachineCandidate?.id ?? null);
      setSelectedAgentId(
        defaultMachineCandidate
          ? (agentsByMachine.get(defaultMachineCandidate.id)?.[0]?.id ?? null)
          : null
      );
      setMcpServerIds([]);
      setSkillNames([]);
    }
  }, [
    agentsByMachine,
    defaultSoul,
    defaultSoulTone,
    editBot,
    initialVisibility,
    machineCandidates,
    mode,
    open,
    preferredMachineId,
    setSelectedAgentId,
    setSelectedMachineId,
  ]);

  useEffect(() => {
    if (!open || mode !== 'edit') return;
    if (!selectedMemoryId) {
      soulLoadGenRef.current += 1;
      loadedMemoryIdRef.current = null;
      setSoulLoading(false);
      setSoulLoaded(false);
      setInitialLoadedSoul(null);
      if (hasExternalMemoryBinding) {
        setSoul('');
        setSoulUnavailable(true);
      } else {
        setSoulUnavailable(false);
      }
      return;
    }
    if (loadedMemoryIdRef.current === selectedMemoryId) {
      return;
    }
    if (!memoryTargetMachineId || memoryTargetMachineOffline) {
      soulLoadGenRef.current += 1;
      setSoul('');
      setInitialLoadedSoul(null);
      setSoulLoading(false);
      setSoulLoaded(false);
      setSoulUnavailable(true);
      return;
    }
    let cancelled = false;
    const gen = ++soulLoadGenRef.current;
    setSoul('');
    setInitialLoadedSoul(null);
    setSoulLoading(true);
    setSoulLoaded(false);
    setSoulUnavailable(false);
    void readFile(memoryTargetMachineId, { memoryId: selectedMemoryId, path: MEMORY_SOUL_FILE })
      .then((response) => {
        if (cancelled || soulLoadGenRef.current !== gen) return;
        setSoulLoading(false);
        if (response.ok && response.file) {
          loadedMemoryIdRef.current = selectedMemoryId;
          setSoul(response.file.content);
          setInitialLoadedSoul(response.file.content);
          setSoulLoaded(true);
          setSoulUnavailable(false);
        } else if (!response.ok && response.errorCode === 'not_found') {
          loadedMemoryIdRef.current = selectedMemoryId;
          setSoul('');
          setInitialLoadedSoul('');
          setSoulLoaded(true);
          setSoulUnavailable(false);
        } else {
          setSoul('');
          setInitialLoadedSoul(null);
          setSoulLoaded(false);
          setSoulUnavailable(true);
        }
      })
      .catch(() => {
        if (cancelled || soulLoadGenRef.current !== gen) return;
        setSoulLoading(false);
        setSoul('');
        setInitialLoadedSoul(null);
        setSoulLoaded(false);
        setSoulUnavailable(true);
      });
    return () => {
      cancelled = true;
    };
  }, [
    hasExternalMemoryBinding,
    memoryTargetMachineId,
    memoryTargetMachineOffline,
    mode,
    open,
    readFile,
    selectedMemoryId,
  ]);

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

  const applyPreset = (preset: SpecialistBotPreset) => {
    const presetName = t(preset.nameKey, preset.defaultName);
    const presetDesc = t(preset.descKey, preset.defaultDesc);
    const presetInstructions = t(preset.instructionsKey, preset.defaultInstructions);
    setSelectedPresetId(preset.id);
    setName(presetName);
    setDescription(presetDesc);
    setSoul(
      buildDefaultSoulMarkdown({
        name: presetName,
        role: presetDesc,
        tone: defaultSoulTone,
        instructions: presetInstructions,
      })
    );
  };

  const handleCreateMemory = async (repoName: string) => {
    if (!runtime || !workspaceId || runtime.workspaceId !== workspaceId) {
      throw new Error(t('bot.memory.runtimeUnavailable', 'Workspace runtime is unavailable.'));
    }
    if (!preferredBotMachineId) {
      throw new Error(
        t(
          'bot.specialist.noLodyAgent',
          'No machine with a Bot-compatible agent available. Configure an agent in Settings first.'
        )
      );
    }
    const { binding } = await createBotMemoryRepo({
      runtime,
      workspaceId,
      machineId: preferredBotMachineId,
      name: repoName,
      soul: mode === 'create' || (!soulLoading && !soulUnavailable) ? soul : undefined,
      visibility,
    });
    setMemoryBinding(binding);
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

  /** The person may have gone elsewhere while the write ran; only the same page follows it. */
  const followIfStillHere = (follow: () => void) => {
    const from = window.location.href;
    return () => {
      if (window.location.href === from) follow();
    };
  };

  const handleSubmit = () => {
    const cleanName = name.trim();
    if (!cleanName) {
      toast.error(t('bot.specialist.nameRequired', 'Enter a name for this specialist Bot.'));
      if (mode === 'create') setCreateStep(1);
      else setActiveTab('general');
      return;
    }
    if (!userId) return;
    // Kept across a retry, so it never creates the same memory or chat twice.
    let finalMemoryBinding = memoryBinding;

    if (mode === 'edit' && editBot) {
      onOpenChange(false);
      void runConfirmedAction(
        t,
        async () => {
          if (!finalMemoryBinding) {
            if (!runtime || !workspaceId || runtime.workspaceId !== workspaceId) {
              throw new Error(
                t('bot.memory.runtimeUnavailable', 'Workspace runtime is unavailable.')
              );
            }
            const createdMemory = await createBotMemoryRepo({
              runtime,
              workspaceId,
              machineId: editBot.machineId,
              name: cleanName,
              description: description.trim() || undefined,
              soul,
              visibility,
            });
            finalMemoryBinding = createdMemory.binding;
          } else if (
            soulLoaded &&
            initialLoadedSoul !== null &&
            soul !== initialLoadedSoul &&
            isLodyMemoryBinding(finalMemoryBinding) &&
            memoryTargetMachineId &&
            !memoryTargetMachineOffline
          ) {
            const writeRes = await writeFile(memoryTargetMachineId, {
              memoryId: finalMemoryBinding.memoryId,
              path: MEMORY_SOUL_FILE,
              content: soul,
            });
            if (!writeRes.ok) {
              throw new Error(
                writeRes.error || t('bot.memory.soulSaveFailed', 'Could not save SOUL.md.')
              );
            }
          }

          const nextAvatarRev =
            avatarTouched && runtime
              ? await syncBotAvatarMutation({
                  runtime,
                  botId: editBot.id,
                  currentAvatarRev: editBot.avatarRev,
                  currentAvatarUrl: resolvedEditAvatarUrl,
                  nextAvatarUrl: avatarUrl,
                })
              : editBot.avatarRev;

          await saveBotProfileAndTitle({
            bot: editBot,
            patch: {
              name: cleanName,
              description: description.trim() || undefined,
              avatarRev: nextAvatarRev,
              visibility,
              memory: finalMemoryBinding,
              mcpServerIds: mcpServerIds.length > 0 ? mcpServerIds : undefined,
              skillNames: skillNames.length > 0 ? skillNames : undefined,
            },
            upsertBot,
            updateSessionMetadata,
          });
          toast.success(
            t('bot.specialist.savedToast', 'Specialist Bot “{{name}}” updated', { name: cleanName })
          );
        },
        {
          pendingTitle: t('common.saving'),
          failureTitle: t('common.saveNamedFailed', { name: cleanName }),
        }
      );
      return;
    }

    const candidate =
      (selectedMachineId && machineCandidates.find((m) => m.id === selectedMachineId)) ||
      machineCandidates[0];
    const candidateAgents = candidate ? (agentsByMachine.get(candidate.id) ?? []) : [];
    const selectedAgent =
      (selectedAgentId && candidateAgents.find((a) => a.id === selectedAgentId)) ||
      candidateAgents[0];
    if (!candidate || !selectedAgent) {
      toast.error(
        t(
          'bot.specialist.noLodyAgent',
          'No machine with a Bot-compatible agent available. Configure an agent in Settings first.'
        )
      );
      return;
    }

    const botId = createSpecialistBotId(userId, uuid());
    let created: Awaited<ReturnType<typeof createBotSession>> | undefined;
    const openCreated = followIfStillHere(() => onCreated?.(botId));
    onOpenChange(false);
    void runConfirmedAction(
      t,
      async () => {
        if (!finalMemoryBinding) {
          if (!runtime || !workspaceId || runtime.workspaceId !== workspaceId) {
            throw new Error(
              t('bot.memory.runtimeUnavailable', 'Workspace runtime is unavailable.')
            );
          }
          const createdMemory = await createBotMemoryRepo({
            runtime,
            workspaceId,
            machineId: candidate.id,
            name: cleanName,
            description: description.trim() || undefined,
            soul,
            visibility,
          });
          finalMemoryBinding = createdMemory.binding;
        }

        created ??= await createBotSession(createSession, {
          userId,
          machineId: candidate.id,
          botId,
          title: cleanName,
          agentConfig: selectedAgent,
        });

        const avatarRev =
          avatarUrl && runtime
            ? await writeWorkspaceBotAvatar(runtime, botId, avatarUrl)
            : undefined;
        const now = Date.now();
        await upsertBot({
          v: 1,
          id: botId,
          kind: 'specialist',
          ownerUserId: userId,
          visibility,
          name: cleanName,
          ...(description.trim() ? { description: description.trim() } : {}),
          ...(avatarRev ? { avatarRev } : {}),
          activeSessionId: created.sessionId,
          machineId: candidate.id,
          agentConfigId: selectedAgent.id,
          memory: finalMemoryBinding,
          ...(mcpServerIds.length > 0 ? { mcpServerIds } : {}),
          ...(skillNames.length > 0 ? { skillNames } : {}),
          createdAt: now,
          updatedAt: now,
          revision: 1,
        });

        toast.success(
          t('bot.specialist.createdToast', 'Specialist Bot “{{name}}” created', { name: cleanName })
        );
        openCreated();
      },
      {
        pendingTitle: t('common.saving'),
        failureTitle: t('common.saveNamedFailed', { name: cleanName }),
      }
    );
  };

  const handleArchive = () => {
    if (mode !== 'edit' || !editBot) return;
    const leaveArchived = followIfStillHere(() => onArchived?.(editBot.id));
    onOpenChange(false);
    void runConfirmedAction(
      t,
      async () => {
        if (editBot.avatarRev && runtime) {
          await deleteWorkspaceBotAvatar(runtime, editBot.id).catch(() => {});
        }
        await upsertBot({
          ...editBot,
          avatarRev: undefined,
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
        leaveArchived();
      },
      { failureTitle: t('common.removeNamedFailed', { name: editBot.name }) }
    );
  };

  const resolvedEditAvatarUrl =
    mode === 'edit' ? resolveBotAvatarUrl(editBot, avatarsByBotId) : null;
  useEffect(() => {
    if (open && mode === 'edit' && !avatarTouched) {
      setAvatarUrl(resolvedEditAvatarUrl);
    }
  }, [avatarTouched, mode, open, resolvedEditAvatarUrl]);

  const handleAvatarChange = (next: string | null) => {
    setAvatarTouched(true);
    setAvatarUrl(next);
  };

  const toolsCount = mcpServerIds.length + skillNames.length;
  const editMachineName = editBot?.machineId
    ? machines.get(editBot.machineId)?.name?.trim() || editBot.machineId
    : null;
  const { committedAgentConfig: editAgentConfig, summaryLabel: editModelSummary } =
    useBotRunConfigSummary({
      bot: editBot ?? null,
      machineId: editBot?.machineId,
      agentConfigId: editBot?.agentConfigId,
      enabled: open && mode === 'edit' && Boolean(editBot),
    });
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
              <Check size={14} {...stylex.props(botFormStyles.checkMark)} aria-hidden="true" />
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
              <Check size={14} {...stylex.props(botFormStyles.checkMark)} aria-hidden="true" />
            ) : null}
          </div>
          <span {...stylex.props(styles.visibilityCardDesc)}>
            {t(
              'bot.specialist.visibilityWorkspaceHint',
              'Visible under Team Bots for teammates. Everyone shares the same conversation thread.'
            )}
          </span>
        </button>
      </div>
    </div>
  );

  const renderIdentityCard = () => (
    <div {...stylex.props(styles.sectionCard)}>
      <div {...stylex.props(styles.identityRow)}>
        <BotAvatarPicker
          avatarUrl={avatarUrl}
          alt=""
          onChange={handleAvatarChange}
          size="medium"
          defaultVariant="idle"
        />

        <div {...stylex.props(styles.fieldsCol)}>
          <div {...stylex.props(styles.fieldBlock)}>
            <span {...stylex.props(styles.fieldLabel)}>
              {t('bot.specialist.nameLabel', 'Bot Name')}
            </span>
            <Input
              value={name}
              maxLength={40}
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

  const usingExistingMemoryInCreate = mode === 'create' && memoryBinding != null;
  const soulDisabled = usingExistingMemoryInCreate || (mode === 'edit' && soulUnavailable);

  const renderBehaviorFields = () => (
    <>
      <div {...stylex.props(styles.sectionCard)}>
        <BotSoulField
          id="specialist-bot-soul"
          value={soul}
          onChange={setSoul}
          defaultSoul={editDefaultSoul}
          density="compact"
          rows={mode === 'create' ? 7 : 6}
          disabled={soulDisabled}
          loading={mode === 'edit' && soulLoading}
          textareaXstyle={styles.soulTextarea}
          dataAttrs={SPECIALIST_SOUL_DATA_ATTRS}
        />
        {usingExistingMemoryInCreate ? (
          <span {...stylex.props(styles.sectionHint)}>
            {t(
              'bot.memory.sharedSoulCreateHint',
              'This Bot will use the selected repository’s existing SOUL.md. You can edit it after creating the Bot.'
            )}
          </span>
        ) : mode === 'edit' && soulUnavailable ? (
          <span {...stylex.props(styles.sectionHint)}>
            {t(
              'bot.memory.soulUnavailable',
              'SOUL.md is unavailable while the host machine is offline or unreachable.'
            )}
          </span>
        ) : null}
      </div>

      <div {...stylex.props(styles.sectionCard)}>
        <div {...stylex.props(styles.sectionHeader)}>
          <span {...stylex.props(styles.sectionTitle)}>
            {t('bot.memory.sectionTitle', 'Memory')}
          </span>
          <span {...stylex.props(styles.sectionHint)}>
            {mode === 'create'
              ? t(
                  'bot.memory.createHint',
                  'Leave unselected to create a dedicated Lody Memory repository with this SOUL.md, or pick an existing one to share.'
                )
              : t('bot.memory.editHint', 'Choose the Lody Memory repository mounted to this Bot.')}
          </span>
        </div>
        <MemoryBindingPicker
          value={memoryBinding}
          onChange={setMemoryBinding}
          allowClear
          machineId={preferredBotMachineId}
          onCreateNew={handleCreateMemory}
        />
      </div>
    </>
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
          <div {...stylex.props(botFormStyles.choiceList)}>
            {workspaceMcpServers.map((server) => {
              const selected = mcpServerIds.includes(server.id);
              return (
                <button
                  key={server.id}
                  type="button"
                  onClick={() => toggleMcp(server.id)}
                  {...stylex.props(
                    botFormStyles.choiceRow,
                    botFormStyles.choiceRowCompact,
                    selected && botFormStyles.choiceRowSelected
                  )}
                >
                  <div {...stylex.props(botFormStyles.choiceTextCol)}>
                    <span
                      {...stylex.props(botFormStyles.choiceTitle, botFormStyles.choiceTitleCompact)}
                    >
                      {server.name}
                    </span>
                    {server.description ? (
                      <span
                        {...stylex.props(botFormStyles.choiceMeta, botFormStyles.choiceMetaCompact)}
                      >
                        {server.description}
                      </span>
                    ) : null}
                  </div>
                  {selected ? <Check size={14} {...stylex.props(botFormStyles.checkMark)} /> : null}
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
    <BotPreviewBanner
      avatarUrl={avatarUrl}
      title={name.trim() || t('bot.specialist.createTitle', 'New Specialist Bot')}
      subtitle={description.trim() || undefined}
      bordered
      badge={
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
      }
    />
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
    <>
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
                  <BotWizardProgress
                    currentStep={createStep}
                    totalSteps={3}
                    counterDataAttr="data-specialist-step-counter"
                  />

                  <div {...stylex.props(styles.titleStack)}>
                    <Dialog.Title xstyle={styles.titleMain}>
                      {t('bot.specialist.createTitle', 'New Specialist Bot')}
                    </Dialog.Title>
                    <Dialog.Description xstyle={styles.titleSub}>
                      {wizardSubtitle}
                    </Dialog.Description>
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
                        'settings.bot.description',
                        'Customize your Bot’s avatar, name, tone, and working instructions.'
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
                      {...stylex.props(
                        styles.tabBtn,
                        activeTab === 'general' && styles.tabBtnActive
                      )}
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
                        {t(
                          'bot.specialist.wizard.presetsLabel',
                          'Quick-start templates (optional)'
                        )}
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
                            'Specialist Bots run on any agent supporting ACP system prompts and inherit isolated Connectors in their right panel.'
                          )}
                        </span>
                      </div>

                      <BotMachineAgentPicker
                        machines={machineCandidates}
                        agentsByMachine={agentsByMachine}
                        selectedMachineId={selectedMachineId}
                        onSelectMachine={setSelectedMachineId}
                        selectedMachineAgents={selectedMachineAgents}
                        selectedAgentId={selectedAgentId}
                        onSelectAgent={setSelectedAgentId}
                        density="compact"
                        hideEmptyAgents
                        dataAttrs={SPECIALIST_PICKER_DATA_ATTRS}
                        emptyMachinesContent={
                          <span {...stylex.props(styles.emptyHint)}>
                            {t(
                              'bot.specialist.noLodyAgent',
                              'No machine with a Bot-compatible agent available. Configure an agent in Settings first.'
                            )}
                          </span>
                        }
                      />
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
                          'Specialist Bots run on any agent supporting ACP system prompts and inherit isolated Connectors in their right panel.'
                        )}
                      </span>
                    </div>
                    <div {...stylex.props(styles.machineReadonlyRow)}>
                      <span {...stylex.props(styles.machineReadonly)}>
                        <Laptop size={14} />
                        {editMachineName ?? t('common.unknown', 'Unknown')}
                        {editAgentLabel ? ` · ${editAgentLabel}` : ''}
                        {editModelSummary ? ` · ${editModelSummary}` : ''}
                      </span>
                      {editBot ? (
                        <Button
                          type="button"
                          variant="secondary"
                          size="small"
                          data-specialist-switch-machine-btn=""
                          onClick={() => setSwitchMachineOpen(true)}
                        >
                          {t('bot.switchMachine.action', 'Change machine')}
                        </Button>
                      ) : null}
                    </div>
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
                  onClick={handleArchive}
                  data-specialist-archive-btn=""
                  {...stylex.props(styles.archiveBtn)}
                >
                  <Archive size={13} />
                  {t('bot.specialist.archiveBtn', 'Archive Bot')}
                </button>
              ) : mode === 'create' && createStep > 1 ? (
                <Button
                  variant="ghost"
                  data-specialist-wizard-back=""
                  onClick={() => setCreateStep((prev) => (prev === 3 ? 2 : 1))}
                >
                  <ArrowLeft size={14} aria-hidden="true" />
                  {t('bot.onboarding.back', 'Back')}
                </Button>
              ) : null}

              <div {...stylex.props(styles.footerRight)}>
                <Button variant="ghost" onClick={() => onOpenChange(false)}>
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
                    disabled={mode === 'create' && machineCandidates.length === 0}
                    onClick={handleSubmit}
                    data-specialist-submit-btn=""
                  >
                    {mode === 'create' ? <Sparkles size={14} aria-hidden="true" /> : null}
                    {mode === 'edit'
                      ? t('common.save', 'Save')
                      : t('bot.specialist.createBtn', 'Create Bot')}
                  </Button>
                )}
              </div>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Root>
      {mode === 'edit' && editBot ? (
        <SwitchBotMachineDialog
          open={switchMachineOpen}
          onOpenChange={setSwitchMachineOpen}
          bot={editBot}
          onSwitched={() => {
            onOpenChange(false);
          }}
        />
      ) : null}
    </>
  );
}
