import * as stylex from '@stylexjs/stylex';
import {
  createSessionBotConfigDoc,
  createSessionCoordinatorMarker,
  createSpecialistBotId,
  DEFAULT_BOT_TONE,
  getBotAgentProviderLabel,
  isSupportedBotAgentConfig,
  readSessionBotProfile,
  stripArchivedBotCoordinatorMarker,
  type AgentConfigMeta,
  type MachineId,
  type McpServerId,
  type SessionBotVisibility,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Dialog } from '@lody/ui/dialog';
import { Input } from '@lody/ui/input';
import { Switch } from '@lody/ui/switch';
import { Textarea } from '@lody/ui/textarea';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useAtomValue } from 'jotai';
import {
  Archive,
  Camera,
  Check,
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
import { useSessionDoc } from '@/hooks/use-session-doc';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useWorkspaceCatalog } from '@/hooks/use-workspace-catalog';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { toast } from '@/lib/toast';
import coordinatorIdleAvatarUrl from '../../assets/coordinator-avatar/idle.png';
import { readLocalBotAvatarDataUrl } from './lody-bot-icon';

const ACCENT_SOFT = `color-mix(in oklab, transparent, ${colors.accent} 12%)`;
const ACCENT_BORDER = `color-mix(in oklab, transparent, ${colors.accent} 42%)`;
const SUBTLE_FILL = `color-mix(in oklab, transparent, ${colors.label} 4.5%)`;
const SUBTLE_HOVER = `color-mix(in oklab, transparent, ${colors.label} 8%)`;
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
    gap: space[4],
    padding: space[4],
    overflowY: 'auto',
    flex: 1,
    minHeight: 0,
  },
  sectionCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    padding: 14,
    borderRadius: radius.large,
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
    gap: space[3],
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
    width: 56,
    height: 56,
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
    width: 54,
    height: 54,
    borderRadius: radius.full,
    objectFit: 'cover',
  },
  avatarDefaultImg: {
    display: 'block',
    width: 40,
    height: 40,
    objectFit: 'contain',
  },
  avatarCameraBadge: {
    position: 'absolute',
    right: -2,
    bottom: -2,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 20,
    height: 20,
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
  inlineRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    paddingBlock: 10,
    paddingInline: space[3],
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.background,
  },
  inlineTitle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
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
    height: 30,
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

export interface SpecialistBotDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (next: boolean) => void;
  readonly mode: 'create' | 'edit';
  readonly editSession?: SessionMeta | null;
  readonly preferredMachineId?: MachineId | null;
  readonly onCreated?: (sessionId: SessionId) => void;
  readonly onArchived?: (sessionId: SessionId) => void;
}

export function SpecialistBotDialog({
  open,
  onOpenChange,
  mode,
  editSession,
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
  const { createSession, updateSessionMetadata, updateSessionBotConfig, archiveSession } =
    useSessionActions();
  const defaultToneText = t('bot.tone.defaultText', DEFAULT_BOT_TONE);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { doc: editSessionDoc } = useSessionDoc(
    open && mode === 'edit' && editSession ? editSession.id : ('' as SessionId),
    {
      enabled: open && mode === 'edit' && Boolean(editSession),
      syncEnabled: false,
    }
  );
  const editProfile = useMemo(
    () =>
      mode === 'edit' && editSession
        ? readSessionBotProfile(editSession, editSessionDoc.botConfig)
        : null,
    [editSession, editSessionDoc.botConfig, mode]
  );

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
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [tone, setTone] = useState(defaultToneText);
  const [instructions, setInstructions] = useState('');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [visibility, setVisibility] = useState<SessionBotVisibility>('private');
  const [selectedMachineId, setSelectedMachineId] = useState<MachineId | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [mcpServerIds, setMcpServerIds] = useState<McpServerId[]>([]);
  const [skillNames, setSkillNames] = useState<string[]>([]);
  const [customSkillInput, setCustomSkillInput] = useState('');
  const [saving, setSaving] = useState(false);
  const initializedKeyRef = useRef<string | null>(null);
  const hydratedBotConfigKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) {
      initializedKeyRef.current = null;
      hydratedBotConfigKeyRef.current = null;
      return;
    }
    const initKey = `${mode}:${editSession?.id ?? 'new'}`;
    if (initializedKeyRef.current === initKey) return;
    initializedKeyRef.current = initKey;
    hydratedBotConfigKeyRef.current = null;

    setActiveTab('general');
    setCustomSkillInput('');
    if (mode === 'edit' && editSession && editProfile) {
      setName(editProfile.name);
      setDescription(editProfile.description ?? '');
      setTone(editProfile.tone?.trim() || defaultToneText);
      setInstructions(editProfile.instructions ?? editProfile.customPrompt ?? '');
      setAvatarUrl(editProfile.avatarUrl ?? null);
      setVisibility(editProfile.visibility);
      setSelectedMachineId(editSession.machineId ?? null);
      setSelectedAgentId(editSession.agentConfigId ?? null);
      setMcpServerIds(editProfile.mcpServerIds ? [...editProfile.mcpServerIds] : []);
      setSkillNames(editProfile.skillNames ? [...editProfile.skillNames] : []);
      if (editSessionDoc.botConfig !== undefined) {
        hydratedBotConfigKeyRef.current = editSession.id;
      }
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
  }, [
    defaultToneText,
    editProfile,
    editSession,
    editSessionDoc.botConfig,
    machineCandidates,
    mode,
    open,
    preferredMachineId,
  ]);

  useEffect(() => {
    if (!open || mode !== 'edit' || !editSession) return;
    if (editSessionDoc.botConfig === undefined) return;
    if (hydratedBotConfigKeyRef.current === editSession.id) return;
    hydratedBotConfigKeyRef.current = editSession.id;
    const merged = readSessionBotProfile(editSession, editSessionDoc.botConfig);
    if (!merged) return;
    setTone(merged.tone?.trim() || defaultToneText);
    setInstructions(merged.instructions ?? merged.customPrompt ?? '');
    setMcpServerIds(merged.mcpServerIds ? [...merged.mcpServerIds] : []);
    setSkillNames(merged.skillNames ? [...merged.skillNames] : []);
  }, [defaultToneText, editSession, editSessionDoc.botConfig, mode, open]);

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

  const handleSubmit = async () => {
    const cleanName = name.trim();
    if (!cleanName) {
      toast.error(t('bot.specialist.nameRequired', 'Enter a name for this specialist Bot.'));
      setActiveTab('general');
      return;
    }
    if (!userId || saving) return;

    setSaving(true);
    try {
      if (mode === 'edit' && editSession) {
        const nextMarker = createSessionCoordinatorMarker({
          botId: editProfile?.botId ?? createSpecialistBotId(userId, uuid()),
          botKind: 'specialist',
          name: cleanName,
          description,
          avatarUrl,
          visibility,
        });
        await Promise.all([
          updateSessionMetadata(editSession.id, {
            title: cleanName,
            coordinator: nextMarker,
          }),
          updateSessionBotConfig(
            editSession.id,
            createSessionBotConfigDoc({
              tone,
              instructions,
              mcpServerIds,
              skillNames,
            })
          ),
        ]);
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
      const coordinator = createSessionCoordinatorMarker({
        botId,
        botKind: 'specialist',
        name: cleanName,
        description,
        avatarUrl,
        visibility,
      });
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
        coordinator,
      });

      const botConfigDoc = createSessionBotConfigDoc({
        tone,
        instructions,
        mcpServerIds,
        skillNames,
      });
      if (
        botConfigDoc.tone ||
        botConfigDoc.instructions ||
        botConfigDoc.mcpServerIds?.length ||
        botConfigDoc.skillNames?.length
      ) {
        await updateSessionBotConfig(created.sessionId, botConfigDoc);
      }

      toast.success(
        t('bot.specialist.createdToast', 'Specialist Bot “{{name}}” created', { name: cleanName })
      );
      onOpenChange(false);
      onCreated?.(created.sessionId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const handleArchive = async () => {
    if (mode !== 'edit' || !editSession || saving) return;
    setSaving(true);
    try {
      const strippedMarker = stripArchivedBotCoordinatorMarker(editSession);
      if (strippedMarker) {
        await updateSessionMetadata(editSession.id, { coordinator: strippedMarker }).catch(
          () => {}
        );
      }
      await archiveSession(editSession.id);
      toast.success(
        t('bot.specialist.archivedToast', 'Specialist Bot “{{name}}” archived', {
          name: editProfile?.name ?? editSession.title ?? '',
        })
      );
      onOpenChange(false);
      onArchived?.(editSession.id);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const toolsCount = mcpServerIds.length + skillNames.length;
  const editMachineName = editSession?.machineId
    ? machines.get(editSession.machineId)?.name?.trim() || editSession.machineId
    : null;
  const editAgentLabel = editSession
    ? (allExecutorConfigs.find((cfg) => cfg.id === editSession.agentConfigId)?.name ??
      getBotAgentProviderLabel(editSession))
    : null;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content
        width="min(600px, 94vw)"
        padding="none"
        gap="none"
        data-testid="specialist-bot-dialog"
      >
        <div {...stylex.props(styles.shell)}>
          <div {...stylex.props(styles.topBar)}>
            <div {...stylex.props(styles.titleStack)}>
              <Dialog.Title xstyle={styles.titleMain}>
                {mode === 'edit'
                  ? t('bot.specialist.editTitle', 'Specialist Bot Settings')
                  : t('bot.specialist.createTitle', 'New Specialist Bot')}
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
          </div>

          <div {...stylex.props(styles.bodyScroll)}>
            {activeTab === 'general' ? (
              <>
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
                          <Camera size={11} />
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

                <div {...stylex.props(styles.sectionCard)}>
                  <div {...stylex.props(styles.fieldBlock)}>
                    <div {...stylex.props(styles.fieldLabelRow)}>
                      <span {...stylex.props(styles.fieldLabel)}>
                        {t('bot.tone.label', 'Tone & Voice')}
                      </span>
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
                      rows={2}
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
                      rows={3}
                      value={instructions}
                      data-specialist-instructions-input=""
                      onChange={(event) => setInstructions(event.target.value)}
                      placeholder={t(
                        'bot.specialist.promptPlaceholder',
                        'Describe workflow rules, reporting style, or guardrails for this Bot…'
                      )}
                    />
                  </div>

                  <div {...stylex.props(styles.inlineRow)}>
                    <div {...stylex.props(styles.titleStack)}>
                      <span {...stylex.props(styles.inlineTitle)}>
                        {visibility === 'workspace' ? <Globe size={13} /> : <Lock size={13} />}
                        {t('bot.specialist.visibilityLabel', 'Publish to Workspace Directory')}
                      </span>
                      <span {...stylex.props(styles.sectionHint)}>
                        {visibility === 'workspace'
                          ? t(
                              'bot.specialist.visibilityWorkspaceHint',
                              'Visible in workspace directory so teammates can discover this specialist Bot.'
                            )
                          : t(
                              'bot.specialist.visibilityPrivateHint',
                              'Private by default. Only you and your primary Bot can dispatch work here.'
                            )}
                      </span>
                    </div>
                    <Switch
                      checked={visibility === 'workspace'}
                      onCheckedChange={(checked) =>
                        setVisibility(checked ? 'workspace' : 'private')
                      }
                      aria-label={t(
                        'bot.specialist.visibilityLabel',
                        'Publish to Workspace Directory'
                      )}
                    />
                  </div>
                </div>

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

                  {mode === 'edit' ? (
                    <span {...stylex.props(styles.machineReadonly)}>
                      <Laptop size={14} />
                      {editMachineName ?? t('common.unknown', 'Unknown')}
                      {editAgentLabel ? ` · ${editAgentLabel}` : ''}
                    </span>
                  ) : machineCandidates.length === 0 ? (
                    <span {...stylex.props(styles.emptyHint)}>
                      {t(
                        'bot.specialist.noLodyAgent',
                        'No machine with Lody Agent or Pi available. Configure Lody Agent or Pi in Settings first.'
                      )}
                    </span>
                  ) : (
                    <>
                      <div {...stylex.props(styles.chipRow)}>
                        {machineCandidates.map((candidate) => {
                          const selected = selectedMachineId === candidate.id;
                          return (
                            <button
                              key={candidate.id}
                              type="button"
                              onClick={() => setSelectedMachineId(candidate.id)}
                              {...stylex.props(
                                styles.choiceChip,
                                selected && styles.choiceChipActive
                              )}
                            >
                              <Laptop size={13} />
                              {candidate.name}
                              {selected ? <Check size={12} /> : null}
                            </button>
                          );
                        })}
                      </div>

                      {selectedMachineAgents.length > 0 ? (
                        <div {...stylex.props(styles.chipRow)} data-specialist-agents="">
                          {selectedMachineAgents.map((agent) => {
                            const selected = selectedAgentId === agent.id;
                            const providerLabel = getBotAgentProviderLabel(agent);
                            const label =
                              agent.name.toLowerCase() === providerLabel.toLowerCase()
                                ? agent.name
                                : `${agent.name} (${providerLabel})`;
                            return (
                              <button
                                key={agent.id}
                                type="button"
                                data-specialist-agent-id={agent.id}
                                onClick={() => setSelectedAgentId(agent.id)}
                                {...stylex.props(
                                  styles.choiceChip,
                                  selected && styles.choiceChipActive
                                )}
                              >
                                <Sparkles size={12} />
                                {label}
                                {selected ? <Check size={12} /> : null}
                              </button>
                            );
                          })}
                        </div>
                      ) : null}
                    </>
                  )}
                </div>
              </>
            ) : activeTab === 'tools' ? (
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
                      {t(
                        'bot.specialist.mcpEmpty',
                        'No MCP servers configured in this workspace yet.'
                      )}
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
                                <span {...stylex.props(styles.optionDesc)}>
                                  {server.description}
                                </span>
                              ) : null}
                            </div>
                            {selected ? <Check size={14} /> : null}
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
                            {...stylex.props(
                              styles.choiceChip,
                              selected && styles.choiceChipActive
                            )}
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
            ) : null}
          </div>

          <div {...stylex.props(styles.footerBar)}>
            {mode === 'edit' && editSession ? (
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
            ) : null}
            <div {...stylex.props(styles.footerRight)}>
              <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={saving}>
                {t('common.cancel', 'Cancel')}
              </Button>
              <Button
                variant="primary"
                disabled={saving}
                onClick={() => void handleSubmit()}
                data-specialist-submit-btn=""
              >
                {saving
                  ? t('common.saving', 'Saving…')
                  : mode === 'edit'
                    ? t('common.save', 'Save')
                    : t('bot.specialist.createBtn', 'Create Bot')}
              </Button>
            </div>
          </div>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
