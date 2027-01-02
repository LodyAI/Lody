import * as stylex from '@stylexjs/stylex';
import {
  getAcpCapabilityCacheKey,
  isLocalMemoryRepo,
  isLodyMemoryBinding,
  isSupportedBotAgentConfig,
  machineSupportsBotSessions,
  machineSupportsMemoryRepos,
  type WorkspaceBot,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Dialog } from '@lody/ui/dialog';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { AlertTriangle, Check, Cloud, HardDrive, Laptop, PlusCircle } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai';
import { getAllAgentConfigAtom } from '@/atoms';
import { workspaceCloudMachinesByIdAtom } from '@/atoms/cloud-machines';
import { useEffectiveOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { useMemoryRepoActions, useMemoryRepos } from '@/hooks/use-memory-catalog';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useAppCapability } from '@/lib/app-platform';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { runConfirmedAction } from '@/lib/run-confirmed-action';
import { toast } from '@/lib/toast';
import { withoutEncryptedSharedMachines } from '@/lib/visible-machine-index';
import {
  BotMachineAgentPicker,
  botFormStyles,
  useBotMachineAgentOptions,
  type BotMachineOption,
} from './bot-form-primitives';
import { useSwitchBotMachine, type BotMachineSwitchMemoryPlan } from './bot-session-lifecycle';

type MemoryOption = Exclude<BotMachineSwitchMemoryPlan, { kind: 'keep' }>;

const styles = stylex.create({
  shell: {
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    maxHeight: '80vh',
    overflow: 'hidden',
  },
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    paddingBlock: space[3],
    paddingInline: space[4],
    overflowY: 'auto',
  },
  warningBox: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[2],
    paddingBlock: space[2],
    paddingInline: space[3],
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.warning,
    backgroundColor: colors.wellBackground,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.label,
  },
  warningIcon: { flexShrink: 0, marginTop: 2, color: colors.warning },
  currentLabel: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
});

const SWITCH_PICKER_DATA_ATTRS = {
  machineList: 'data-bot-switch-machine-list',
  machineItem: 'data-bot-switch-machine-item',
  agentList: 'data-bot-switch-agent-list',
  agentItem: 'data-bot-switch-agent-item',
} as const;

export interface SwitchBotMachineDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly bot: WorkspaceBot;
  readonly onSwitched?: (nextBot: WorkspaceBot) => void;
}

export function SwitchBotMachineDialog({
  open,
  onOpenChange,
  bot,
  onSwitched,
}: SwitchBotMachineDialogProps) {
  const { t } = useTranslation();
  const currentUserId = useWorkspaceLocalAccountId();
  const allExecutorConfigs = useAtomValue(getAllAgentConfigAtom);
  const cloudMachinesById = useAtomValue(workspaceCloudMachinesByIdAtom);
  const cloudMemoryCapability = useAppCapability('cloudMemory');
  const visibleMachineIndex = useVisibleMachineMetas({ includeMachineFlock: false });
  const onlineMachineIds = useEffectiveOnlineMachineIds();
  const { repos: memoryRepos, loaded: memoryReposLoaded } = useMemoryRepos();
  const memoryActions = useMemoryRepoActions();
  const { switchBotMachine, switching } = useSwitchBotMachine();

  const { eligibleMachines, eligibleAgentConfigs } = useMemo(() => {
    const rpcMachines = withoutEncryptedSharedMachines(
      visibleMachineIndex.machines,
      visibleMachineIndex
    );
    const botAgents = allExecutorConfigs.filter((c) =>
      isSupportedBotAgentConfig(c, {
        capability: rpcMachines.get(c.machineId)?.acpCapabilities?.[getAcpCapabilityCacheKey(c.id)],
      })
    );
    const eligibleIds = new Set<string>();
    const options: BotMachineOption[] = [];
    for (const [id, meta] of rpcMachines) {
      if (
        id === bot.machineId ||
        !onlineMachineIds.has(id) ||
        !machineSupportsMemoryRepos(meta) ||
        (meta.protocolCapabilities !== undefined && !machineSupportsBotSessions(meta))
      ) {
        continue;
      }
      eligibleIds.add(id);
      options.push({
        id,
        name: meta.name?.trim() || id,
        isOnline: true,
        protocolCapabilities: meta.protocolCapabilities,
        acpCapabilities: meta.acpCapabilities,
      });
    }
    return {
      eligibleMachines: options,
      eligibleAgentConfigs: botAgents.filter((c) => eligibleIds.has(c.machineId)),
    };
  }, [allExecutorConfigs, bot.machineId, onlineMachineIds, visibleMachineIndex]);

  const {
    sortedMachines: machineCandidates,
    agentsByMachine,
    selectedMachineId,
    setSelectedMachineId,
    selectedMachineAgents,
    selectedAgentId,
    setSelectedAgentId,
    selectedAgentConfig,
  } = useBotMachineAgentOptions({
    machines: eligibleMachines,
    agentConfigs: eligibleAgentConfigs,
    requireAgents: true,
    autoSelect: open,
  });

  const botMemoryId = isLodyMemoryBinding(bot.memory) ? bot.memory.memoryId : null;
  const memoryReady = !botMemoryId || memoryReposLoaded;
  const memoryRepo = botMemoryId ? (memoryRepos.find((r) => r.id === botMemoryId) ?? null) : null;
  const localSourceRepo = memoryRepo && isLocalMemoryRepo(memoryRepo) ? memoryRepo : null;
  const needsLocalDecision = Boolean(
    localSourceRepo && selectedMachineId && localSourceRepo.storage.machineId !== selectedMachineId
  );
  const sourceOnline = Boolean(
    localSourceRepo && onlineMachineIds.has(localSourceRepo.storage.machineId)
  );
  const probeMachineId = memoryActions.canUseDirectCloud
    ? null
    : sourceOnline
      ? (localSourceRepo?.storage.machineId ?? null)
      : selectedMachineId;
  const canProbeCloud =
    open &&
    needsLocalDecision &&
    cloudMemoryCapability &&
    memoryActions.cloudAdmission === 'allowed' &&
    (memoryActions.canUseDirectCloud || Boolean(probeMachineId));

  const [cloudAvailable, setCloudAvailable] = useState(false);
  useEffect(() => {
    if (!canProbeCloud) {
      setCloudAvailable(false);
      return undefined;
    }
    let cancelled = false;
    void memoryActions
      .getCloudStatus(probeMachineId)
      .then((res) => {
        if (!cancelled) setCloudAvailable(Boolean(res.ok && res.cloudStatus?.available));
      })
      .catch(() => {
        if (!cancelled) setCloudAvailable(false);
      });
    return () => {
      cancelled = true;
    };
  }, [canProbeCloud, memoryActions, probeMachineId]);

  const memoryOptions = useMemo<MemoryOption[]>(() => {
    if (!needsLocalDecision || !localSourceRepo) return [];
    const options: MemoryOption[] = [];
    if (
      sourceOnline &&
      currentUserId &&
      localSourceRepo.ownerUserId === currentUserId &&
      cloudAvailable
    ) {
      options.push({ kind: 'upgrade_to_cloud', sourceRepo: localSourceRepo });
    }
    if (sourceOnline) {
      options.push({ kind: 'copy_local', sourceRepo: localSourceRepo });
    }
    const targetIsCloud = Boolean(selectedMachineId && cloudMachinesById.has(selectedMachineId));
    options.push({
      kind: 'create_fresh',
      storageKind: targetIsCloud && cloudAvailable ? 'cloud' : 'local',
    });
    return options;
  }, [
    cloudAvailable,
    cloudMachinesById,
    currentUserId,
    localSourceRepo,
    needsLocalDecision,
    selectedMachineId,
    sourceOnline,
  ]);

  const [pickedKind, setPickedKind] = useState<MemoryOption['kind'] | null>(null);
  useEffect(() => {
    if (open) setPickedKind(null);
  }, [open, bot.id]);

  const resolvedMemoryPlan: BotMachineSwitchMemoryPlan =
    memoryOptions.length === 0
      ? { kind: 'keep' }
      : (memoryOptions.find((o) => o.kind === pickedKind) ?? memoryOptions[0]!);

  const currentMachineName =
    visibleMachineIndex.machines.get(bot.machineId)?.name?.trim() || bot.machineId;

  const optionCopy = (kind: MemoryOption['kind']) => {
    if (kind === 'upgrade_to_cloud') {
      return {
        icon: <Cloud size={15} aria-hidden="true" />,
        title: t('bot.switchMachine.upgradeCloudTitle', 'Upgrade to Cloud Memory'),
        meta: t('bot.switchMachine.upgradeCloudMeta', 'Sync across all devices automatically'),
      };
    }
    if (kind === 'copy_local') {
      return {
        icon: <HardDrive size={15} aria-hidden="true" />,
        title: t('bot.switchMachine.moveLocalTitle', 'Copy local memory to new machine'),
        meta: t(
          'bot.switchMachine.moveLocalMeta',
          'Copy all Markdown files directly to the new machine'
        ),
      };
    }
    return {
      icon: <PlusCircle size={15} aria-hidden="true" />,
      title: t('bot.switchMachine.createFreshTitle', 'Create new memory'),
      meta: t(
        'bot.switchMachine.createFreshMeta',
        'Start fresh on the new machine; files on the old machine stay untouched'
      ),
    };
  };

  const handleConfirm = () => {
    if (!selectedAgentConfig || !memoryReady || switching) return;
    const targetAgentConfig = selectedAgentConfig;
    const memoryPlan = resolvedMemoryPlan;
    const nextMachineName =
      visibleMachineIndex.machines.get(targetAgentConfig.machineId)?.name?.trim() ||
      targetAgentConfig.machineId;
    onOpenChange(false);
    void runConfirmedAction(
      t,
      async () => {
        const nextBot = await switchBotMachine({ bot, targetAgentConfig, memoryPlan });
        toast.success(
          t('bot.switchMachine.successToast', 'Switched “{{name}}” to {{machine}}', {
            name: bot.name,
            machine: nextMachineName,
          })
        );
        onSwitched?.(nextBot);
      },
      {
        pendingTitle: t('bot.switchMachine.switching', 'Switching...'),
        failureTitle: t('bot.switchMachine.failedToast', 'Could not switch machine.'),
      }
    );
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content width={480} data-bot-switch-machine-dialog="">
        <div {...stylex.props(styles.shell)}>
          <Dialog.Header>
            <Dialog.Title>{t('bot.switchMachine.title', 'Switch machine')}</Dialog.Title>
            <Dialog.Description>
              <span {...stylex.props(styles.currentLabel)}>
                <Laptop size={13} aria-hidden="true" />
                {t('bot.switchMachine.currentMachine', 'Current: {{name}}', {
                  name: currentMachineName,
                })}
              </span>
            </Dialog.Description>
          </Dialog.Header>

          <div {...stylex.props(styles.body)}>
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
              dataAttrs={SWITCH_PICKER_DATA_ATTRS}
              emptyMachinesContent={
                <div {...stylex.props(botFormStyles.emptyBox)}>
                  <p {...stylex.props(botFormStyles.emptyText)}>
                    {t(
                      'bot.switchMachine.noTargets',
                      'No other online machine with a Bot-compatible agent and Memory support is available.'
                    )}
                  </p>
                </div>
              }
            />

            {memoryOptions.length > 0 ? (
              <div {...stylex.props(botFormStyles.fieldSection)}>
                <span {...stylex.props(botFormStyles.fieldLabel, botFormStyles.fieldLabelCompact)}>
                  {t('bot.switchMachine.memoryLabel', 'Memory')}
                </span>
                <div {...stylex.props(botFormStyles.choiceList)}>
                  {memoryOptions.map((option) => {
                    const selected = resolvedMemoryPlan.kind === option.kind;
                    const { icon, title, meta } = optionCopy(option.kind);
                    return (
                      <button
                        key={option.kind}
                        type="button"
                        data-bot-switch-memory={option.kind}
                        onClick={() => setPickedKind(option.kind)}
                        {...stylex.props(
                          botFormStyles.choiceRow,
                          botFormStyles.choiceRowCompact,
                          selected && botFormStyles.choiceRowSelected
                        )}
                      >
                        <span {...stylex.props(botFormStyles.choiceMain)}>
                          {icon}
                          <span {...stylex.props(botFormStyles.choiceTextCol)}>
                            <span
                              {...stylex.props(
                                botFormStyles.choiceTitle,
                                botFormStyles.choiceTitleCompact
                              )}
                            >
                              {title}
                            </span>
                            <span
                              {...stylex.props(
                                botFormStyles.choiceMeta,
                                botFormStyles.choiceMetaCompact
                              )}
                            >
                              {meta}
                            </span>
                          </span>
                        </span>
                        {selected ? (
                          <Check
                            size={15}
                            {...stylex.props(botFormStyles.checkMark)}
                            aria-hidden="true"
                          />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {needsLocalDecision && !sourceOnline ? (
              <div {...stylex.props(styles.warningBox)}>
                <AlertTriangle size={15} {...stylex.props(styles.warningIcon)} aria-hidden="true" />
                <span>
                  {t(
                    'bot.switchMachine.sourceOfflineWarning',
                    'The current host machine is offline, so local memory cannot be transferred right now.'
                  )}
                </span>
              </div>
            ) : null}
          </div>

          <Dialog.Footer>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={!selectedAgentConfig || !memoryReady || switching}
              data-bot-switch-confirm=""
              onClick={handleConfirm}
            >
              {t('bot.switchMachine.confirm', 'Switch machine')}
            </Button>
          </Dialog.Footer>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
