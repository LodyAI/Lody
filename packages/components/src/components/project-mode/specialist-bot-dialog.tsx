import * as stylex from '@stylexjs/stylex';
import {
  createSessionCoordinatorMarker,
  createSpecialistBotId,
  isLodyAgentConfig,
  readSessionBotProfile,
  type AgentConfigMeta,
  type AgentRoleId,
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
  Users,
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
import { useWorkspaceAgentRoles } from '@/hooks/use-workspace-agent-roles';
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
  fieldLabel: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
    color: colors.label,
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

type SpecialistBotTab = 'general' | 'tools' | 'workers';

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
  const { roles: workspaceRoles } = useWorkspaceAgentRoles();
  const { createSession, addSessionHistory, updateSessionMetadata, archiveSession } =
    useSessionActions();

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const editProfile = useMemo(
    () => (mode === 'edit' && editSession ? readSessionBotProfile(editSession) : null),
    [editSession, mode]
  );

  const lodyAgentConfigs = useMemo(
    () => allExecutorConfigs.filter((config) => isLodyAgentConfig(config)),
    [allExecutorConfigs]
  );
  const onlineIdSet = useMemo(() => new Set(onlineMachines.map((m) => m.id)), [onlineMachines]);
  const machineCandidates = useMemo(() => {
    const byMachine = new Map<
      MachineId,
      { id: MachineId; name: string; isOnline: boolean; agent: AgentConfigMeta }
    >();
    for (const cfg of lodyAgentConfigs) {
      if (byMachine.has(cfg.machineId)) continue;
      const meta = machines.get(cfg.machineId);
      byMachine.set(cfg.machineId, {
        id: cfg.machineId,
        name: meta?.name?.trim() || cfg.machineId,
        isOnline: onlineIdSet.has(cfg.machineId),
        agent: cfg,
      });
    }
    return Array.from(byMachine.values()).sort((a, b) => Number(b.isOnline) - Number(a.isOnline));
  }, [lodyAgentConfigs, machines, onlineIdSet]);

  const [activeTab, setActiveTab] = useState<SpecialistBotTab>('general');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [customPrompt, setCustomPrompt] = useState('');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [visibility, setVisibility] = useState<SessionBotVisibility>('private');
  const [selectedMachineId, setSelectedMachineId] = useState<MachineId | null>(null);
  const [mcpServerIds, setMcpServerIds] = useState<McpServerId[]>([]);
  const [skillNames, setSkillNames] = useState<string[]>([]);
  const [customSkillInput, setCustomSkillInput] = useState('');
  const [defaultWorkerRoleIds, setDefaultWorkerRoleIds] = useState<AgentRoleId[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setActiveTab('general');
    setCustomSkillInput('');
    if (mode === 'edit' && editSession && editProfile) {
      setName(editProfile.name);
      setDescription(editProfile.description ?? '');
      setCustomPrompt(editProfile.customPrompt ?? '');
      setAvatarUrl(editProfile.avatarUrl ?? null);
      setVisibility(editProfile.visibility);
      setSelectedMachineId(editSession.machineId ?? null);
      setMcpServerIds(editProfile.mcpServerIds ? [...editProfile.mcpServerIds] : []);
      setSkillNames(editProfile.skillNames ? [...editProfile.skillNames] : []);
      setDefaultWorkerRoleIds(
        editProfile.defaultWorkerRoleIds ? [...editProfile.defaultWorkerRoleIds] : []
      );
    } else {
      setName('');
      setDescription('');
      setCustomPrompt('');
      setAvatarUrl(null);
      setVisibility('private');
      const defaultMachine =
        (preferredMachineId && machineCandidates.find((m) => m.id === preferredMachineId)?.id) ||
        machineCandidates[0]?.id ||
        null;
      setSelectedMachineId(defaultMachine);
      setMcpServerIds([]);
      setSkillNames([]);
      setDefaultWorkerRoleIds([]);
    }
  }, [editProfile, editSession, machineCandidates, mode, open, preferredMachineId]);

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

  const toggleWorkerRole = (roleId: AgentRoleId) => {
    setDefaultWorkerRoleIds((prev) =>
      prev.includes(roleId) ? prev.filter((id) => id !== roleId) : [...prev, roleId]
    );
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
          customPrompt,
          avatarUrl,
          visibility,
          mcpServerIds,
          skillNames,
          defaultWorkerRoleIds,
        });
        await updateSessionMetadata(editSession.id, {
          title: cleanName,
          coordinator: nextMarker,
        });
        toast.success(
          t('bot.specialist.savedToast', 'Specialist Bot “{{name}}” updated', { name: cleanName })
        );
        onOpenChange(false);
        return;
      }

      const candidate =
        (selectedMachineId && machineCandidates.find((m) => m.id === selectedMachineId)) ||
        machineCandidates[0];
      if (!candidate) {
        toast.error(
          t(
            'bot.specialist.noLodyAgent',
            'No machine with Lody Agent available. Configure Lody Agent in Settings first.'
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
        customPrompt,
        avatarUrl,
        visibility,
        mcpServerIds,
        skillNames,
        defaultWorkerRoleIds,
      });
      const created = await createSession({
        userId,
        machineId: candidate.id,
        agentConfigId: candidate.agent.id,
        cliType: candidate.agent.cliType,
        agentType: candidate.agent.agentType,
        ...(candidate.agent.customAcp ? { customAcp: candidate.agent.customAcp } : {}),
        ...(candidate.agent.runtimeOverrides
          ? { runtimeOverrides: candidate.agent.runtimeOverrides }
          : {}),
        ...(candidate.agent.env ? { env: candidate.agent.env } : {}),
        title: cleanName,
        coordinator,
      });

      const welcomeBody = description.trim()
        ? t(
            'bot.specialist.welcomeWithDesc',
            'Hi! I am {{name}}, your specialist Bot for: {{description}}. Tell me what to handle or mount connectors in the right panel.',
            { name: cleanName, description: description.trim() }
          )
        : t(
            'bot.specialist.welcomeMessage',
            'Hi! I am {{name}}, your dedicated specialist Bot. Tell me what to handle or mount connectors in the right panel.',
            { name: cleanName }
          );
      await addSessionHistory(
        created.sessionId,
        {
          role: 'assistant',
          timestamp: new Date().toISOString(),
          finished: true,
          read: true,
          fileDiff: [],
          items: [
            {
              type: 'coordinator_message',
              id: 'bot-welcome',
              body: welcomeBody,
              createdAt: Date.now(),
            },
          ],
        },
        { dispatch: false }
      );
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
  const workersCount = defaultWorkerRoleIds.length;
  const editMachineName = editSession?.machineId
    ? machines.get(editSession.machineId)?.name?.trim() || editSession.machineId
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
                  'Create a dedicated Bot with isolated context for a specific role. You can configure MCP, Skills, and preferred Workers anytime.'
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
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'workers'}
                data-specialist-tab="workers"
                onClick={() => setActiveTab('workers')}
                {...stylex.props(styles.tabBtn, activeTab === 'workers' && styles.tabBtnActive)}
              >
                <Users size={13} />
                {t('bot.specialist.tabs.workers', 'Workers')}
                {workersCount > 0 ? (
                  <span {...stylex.props(styles.tabBadge)}>{workersCount}</span>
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
                    <span {...stylex.props(styles.fieldLabel)}>
                      {t('bot.specialist.promptLabel', 'Instructions (Optional)')}
                    </span>
                    <Textarea
                      rows={3}
                      value={customPrompt}
                      onChange={(event) => setCustomPrompt(event.target.value)}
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
                      {t('bot.specialist.runtimeTitle', 'Execution Machine')}
                    </span>
                    <span {...stylex.props(styles.sectionHint)}>
                      {t(
                        'bot.specialist.runtimeHint',
                        'Specialist Bots run on Lody Agent and inherit isolated Connectors in their right panel.'
                      )}
                    </span>
                  </div>

                  {mode === 'edit' ? (
                    <span {...stylex.props(styles.machineReadonly)}>
                      <Laptop size={14} />
                      {editMachineName ?? t('common.unknown', 'Unknown')}
                    </span>
                  ) : machineCandidates.length === 0 ? (
                    <span {...stylex.props(styles.emptyHint)}>
                      {t(
                        'bot.specialist.noLodyAgent',
                        'No machine with Lody Agent available. Configure Lody Agent in Settings first.'
                      )}
                    </span>
                  ) : (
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
            ) : (
              <div {...stylex.props(styles.sectionCard)}>
                <div {...stylex.props(styles.sectionHeader)}>
                  <span {...stylex.props(styles.sectionTitle)}>
                    {t('bot.specialist.workersSectionTitle', 'Preferred Worker Agent Roles')}
                  </span>
                  <span {...stylex.props(styles.sectionHint)}>
                    {t(
                      'bot.specialist.workersSectionHint',
                      'Agent Roles remain reusable execution workers. Select the roles this specialist Bot should prefer when delegating tasks.'
                    )}
                  </span>
                </div>
                {workspaceRoles.length === 0 ? (
                  <span {...stylex.props(styles.emptyHint)}>
                    {t(
                      'bot.specialist.workersEmpty',
                      'No Agent Roles configured yet. You can add Agent Roles in Settings.'
                    )}
                  </span>
                ) : (
                  <div {...stylex.props(styles.optionList)}>
                    {workspaceRoles.map((role) => {
                      const selected = defaultWorkerRoleIds.includes(role.id);
                      return (
                        <button
                          key={role.id}
                          type="button"
                          onClick={() => toggleWorkerRole(role.id)}
                          {...stylex.props(styles.optionRow, selected && styles.optionRowActive)}
                        >
                          <div {...stylex.props(styles.optionText)}>
                            <span {...stylex.props(styles.optionName)}>{role.name}</span>
                            {role.description ? (
                              <span {...stylex.props(styles.optionDesc)}>{role.description}</span>
                            ) : null}
                          </div>
                          {selected ? <Check size={14} /> : null}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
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
