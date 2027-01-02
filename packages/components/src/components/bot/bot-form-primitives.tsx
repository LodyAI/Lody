import * as stylex from '@stylexjs/stylex';
import {
  getAcpCapabilityCacheKey,
  getBotAgentProviderLabel,
  isSupportedBotAgentConfig,
  machineSupportsBotSessions,
  type AcpCapabilityCacheEntry,
  type AgentConfigMeta,
  type MachineId,
  type MachineMeta,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { Textarea } from '@lody/ui/textarea';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Camera, Check, Laptop, RotateCcw, Settings } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
import { LodyBotIcon } from './bot-icon-svg';
import { LodyBotMascot, readLocalBotAvatarDataUrl } from './lody-bot-icon';

const ACCENT_SOFT = `color-mix(in oklab, transparent, ${colors.accent} 10%)`;
const ACCENT_BORDER = `color-mix(in oklab, transparent, ${colors.accent} 42%)`;
const SUBTLE_BG = `color-mix(in oklab, transparent, ${colors.label} 4%)`;

const dataAttr = (name?: string): Record<string, string> | undefined =>
  name ? { [name]: '' } : undefined;

const dataAttrValue = (
  name: string | undefined,
  value: string
): Record<string, string> | undefined => (name ? { [name]: value } : undefined);

export const botFormStyles = stylex.create({
  hiddenFileInput: {
    display: 'none',
  },
  avatarCol: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  avatarRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    flexWrap: 'wrap',
  },
  avatarActions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexWrap: 'wrap',
  },
  avatarBtnBase: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 0,
    borderRadius: radius.full,
    cursor: 'pointer',
    flexShrink: 0,
    overflow: 'visible',
    outlineColor: colors.accent,
  },
  avatarBtnBordered: {
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.wellBackground,
  },
  avatarBtnBare: {
    borderWidth: 0,
    backgroundColor: 'transparent',
  },
  avatarBtnSmall: {
    width: 60,
    height: 60,
  },
  avatarBtnMedium: {
    width: 68,
    height: 68,
  },
  avatarBtnLarge: {
    width: 94,
    height: 94,
  },
  avatarImgBase: {
    display: 'block',
    borderRadius: radius.full,
    objectFit: 'cover',
    userSelect: 'none',
  },
  avatarImgSmall: {
    width: 58,
    height: 58,
  },
  avatarImgMedium: {
    width: 66,
    height: 66,
  },
  avatarImgLarge: {
    width: 94,
    height: 94,
    borderWidth: 2,
    borderStyle: 'solid',
    borderColor: colors.separator,
  },
  avatarDefaultIdleSmall: {
    display: 'block',
    width: 44,
    height: 44,
    objectFit: 'contain',
    userSelect: 'none',
  },
  avatarDefaultIdleMedium: {
    display: 'block',
    width: 46,
    height: 46,
    objectFit: 'contain',
    userSelect: 'none',
  },
  avatarDefaultIdleLarge: {
    display: 'block',
    width: 64,
    height: 64,
    objectFit: 'contain',
    userSelect: 'none',
  },
  avatarCameraBadge: {
    position: 'absolute',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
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
  avatarCameraBadgeCompact: {
    right: -2,
    bottom: -2,
    width: 22,
    height: 22,
  },
  avatarCameraBadgeLarge: {
    right: 2,
    bottom: 2,
    width: 26,
    height: 26,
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
  fieldLabelGroup: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
  },
  fieldLabel: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    color: colors.label,
  },
  fieldLabelCompact: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  fieldHint: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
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
  stepDotDone: {
    backgroundColor: ACCENT_BORDER,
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

  previewBanner: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    paddingBlock: space[2],
    paddingInline: space[3],
    borderRadius: radius.large,
    backgroundColor: SUBTLE_BG,
  },
  previewBannerBordered: {
    paddingBlock: 9,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
  },
  previewAvatarDefault: {
    width: 28,
    height: 28,
    objectFit: 'contain',
    flexShrink: 0,
  },
  previewAvatarCustom: {
    width: 32,
    height: 32,
    borderRadius: radius.full,
    objectFit: 'cover',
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
  previewTitle: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 600,
    color: colors.label,
  },
  previewTitleCompact: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
  },
  previewSubtitle: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  truncate: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },

  choiceList: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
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
    paddingInline: space[3],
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
  choiceRowCompact: {
    paddingBlock: space[2],
    paddingInline: 10,
    borderRadius: radius.medium,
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
  choiceTitleCompact: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
  },
  choiceMeta: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  choiceMetaCompact: {
    fontSize: text.captionSize,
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
});

export interface BotAvatarPickerProps {
  readonly avatarUrl: string | null;
  readonly alt: string;
  readonly onChange: (next: string | null) => void;
  readonly size?: 'small' | 'medium' | 'large';
  readonly layout?: 'column' | 'row';
  readonly defaultVariant?: 'mascot' | 'idle';
  readonly allowReset?: boolean;
  readonly dataAttrs?: {
    readonly input?: string;
    readonly button?: string;
    readonly preview?: string;
    readonly defaultImg?: string;
    readonly upload?: string;
    readonly reset?: string;
  };
}

export function BotAvatarPicker({
  avatarUrl,
  alt,
  onChange,
  size = 'medium',
  layout = 'column',
  defaultVariant = 'idle',
  allowReset = true,
  dataAttrs,
}: BotAvatarPickerProps) {
  const { t } = useTranslation();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadLabel = t('bot.onboarding.uploadAvatar', 'Click to upload avatar');
  const isLarge = size === 'large';

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    void readLocalBotAvatarDataUrl(file)
      .then((encoded) => onChange(encoded))
      .catch(() => {
        toast.error(t('bot.onboarding.avatarLoadFailed', 'Could not load that image.'));
      });
  };

  const openPicker = () => fileInputRef.current?.click();
  const btnSizeStyle =
    size === 'small'
      ? botFormStyles.avatarBtnSmall
      : size === 'large'
        ? botFormStyles.avatarBtnLarge
        : botFormStyles.avatarBtnMedium;
  const imgSizeStyle =
    size === 'small'
      ? botFormStyles.avatarImgSmall
      : size === 'large'
        ? botFormStyles.avatarImgLarge
        : botFormStyles.avatarImgMedium;
  const idleSizeStyle =
    size === 'small'
      ? botFormStyles.avatarDefaultIdleSmall
      : size === 'large'
        ? botFormStyles.avatarDefaultIdleLarge
        : botFormStyles.avatarDefaultIdleMedium;

  return (
    <div {...stylex.props(layout === 'row' ? botFormStyles.avatarRow : botFormStyles.avatarCol)}>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        onChange={handleFileChange}
        {...dataAttr(dataAttrs?.input)}
        {...stylex.props(botFormStyles.hiddenFileInput)}
      />
      <button
        type="button"
        onClick={openPicker}
        aria-label={uploadLabel}
        title={uploadLabel}
        {...dataAttr(dataAttrs?.button)}
        {...stylex.props(
          stylex.defaultMarker(),
          botFormStyles.avatarBtnBase,
          isLarge ? botFormStyles.avatarBtnBare : botFormStyles.avatarBtnBordered,
          btnSizeStyle
        )}
      >
        {avatarUrl ? (
          <img
            src={avatarUrl}
            alt={alt}
            draggable={false}
            {...dataAttr(dataAttrs?.preview)}
            {...stylex.props(botFormStyles.avatarImgBase, imgSizeStyle)}
          />
        ) : defaultVariant === 'mascot' ? (
          <LodyBotMascot size={isLarge ? 74 : 46} />
        ) : (
          <img
            src={coordinatorIdleAvatarUrl}
            alt={alt}
            draggable={false}
            {...dataAttr(dataAttrs?.defaultImg)}
            {...stylex.props(idleSizeStyle)}
          />
        )}
        <span
          {...stylex.props(
            botFormStyles.avatarCameraBadge,
            isLarge ? botFormStyles.avatarCameraBadgeLarge : botFormStyles.avatarCameraBadgeCompact
          )}
          aria-hidden="true"
        >
          <Camera size={isLarge ? 13 : size === 'medium' ? 12 : 11} />
        </span>
      </button>

      {layout === 'row' ? (
        <div {...stylex.props(botFormStyles.avatarActions)}>
          <Button
            variant="secondary"
            size="small"
            onClick={openPicker}
            {...dataAttr(dataAttrs?.upload)}
          >
            {t('settings.bot.changeAvatar', 'Change avatar')}
          </Button>
          {allowReset && avatarUrl ? (
            <Button
              variant="ghost"
              size="small"
              onClick={() => onChange(null)}
              {...dataAttr(dataAttrs?.reset)}
            >
              <RotateCcw size={13} aria-hidden="true" />
              {t('bot.onboarding.resetAvatar', 'Default')}
            </Button>
          ) : null}
        </div>
      ) : allowReset && avatarUrl ? (
        <button
          type="button"
          onClick={() => onChange(null)}
          {...dataAttr(dataAttrs?.reset)}
          {...stylex.props(botFormStyles.resetFieldBtn)}
        >
          <RotateCcw size={isLarge ? 11 : 10} aria-hidden="true" />
          {t('bot.onboarding.resetAvatar', 'Default')}
        </button>
      ) : null}
    </div>
  );
}

export interface BotMachineOption {
  readonly id: MachineId;
  readonly name: string;
  readonly isOnline: boolean;
  readonly protocolCapabilities?: MachineMeta['protocolCapabilities'];
  readonly acpCapabilities?: Readonly<
    Record<string, Pick<AcpCapabilityCacheEntry, 'systemPrompt'> | undefined>
  >;
}

export function buildBotMachineOptions(
  machines: ReadonlyMap<
    MachineId,
    Pick<MachineMeta, 'name' | 'protocolCapabilities'> & {
      readonly acpCapabilities?: BotMachineOption['acpCapabilities'];
    }
  >,
  onlineMachines: ReadonlyArray<{ readonly id: MachineId }>,
  extraAgentConfigs?: readonly AgentConfigMeta[]
): BotMachineOption[] {
  const onlineIds = new Set(onlineMachines.map((machine) => machine.id));
  const options: BotMachineOption[] = Array.from(machines.entries()).map(([id, meta]) => ({
    id,
    name: meta.name?.trim() || id,
    isOnline: onlineIds.has(id),
    protocolCapabilities: meta.protocolCapabilities,
    acpCapabilities: meta.acpCapabilities,
  }));
  if (extraAgentConfigs) {
    for (const config of extraAgentConfigs) {
      if (!isSupportedBotAgentConfig(config) || machines.has(config.machineId)) continue;
      if (options.some((entry) => entry.id === config.machineId)) continue;
      options.push({
        id: config.machineId,
        name: config.machineId,
        isOnline: onlineIds.has(config.machineId),
      });
    }
  }
  return options;
}

function supportsBotSessionsIfDeclared(
  machine: Pick<BotMachineOption, 'protocolCapabilities'>
): boolean {
  return (
    machine.protocolCapabilities === undefined ||
    machineSupportsBotSessions({ protocolCapabilities: machine.protocolCapabilities })
  );
}

export function useBotMachineAgentOptions({
  machines,
  agentConfigs,
  requireAgents = false,
  autoSelect = true,
  preferredMachineId,
}: {
  readonly machines: readonly BotMachineOption[];
  readonly agentConfigs: readonly AgentConfigMeta[];
  readonly requireAgents?: boolean;
  readonly autoSelect?: boolean;
  readonly preferredMachineId?: MachineId | null;
}) {
  const agentsByMachine = useMemo(() => {
    const machineCapsById = new Map<MachineId, BotMachineOption['acpCapabilities']>();
    for (const machine of machines) {
      if (machine.acpCapabilities) {
        machineCapsById.set(machine.id, machine.acpCapabilities);
      }
    }
    const map = new Map<MachineId, AgentConfigMeta[]>();
    for (const config of agentConfigs) {
      const capability = machineCapsById.get(config.machineId)?.[
        getAcpCapabilityCacheKey(config.id)
      ];
      if (!isSupportedBotAgentConfig(config, { capability })) continue;
      const list = map.get(config.machineId);
      if (list) list.push(config);
      else map.set(config.machineId, [config]);
    }
    for (const list of map.values()) {
      list.sort((a, b) => {
        const aIsLody = a.cliType === 'builtin' && a.agentType === 'sorbet';
        const bIsLody = b.cliType === 'builtin' && b.agentType === 'sorbet';
        if (aIsLody !== bIsLody) return aIsLody ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    }
    return map;
  }, [agentConfigs, machines]);

  const sortedMachines = useMemo(
    () =>
      machines
        .filter(
          (machine) =>
            supportsBotSessionsIfDeclared(machine) &&
            (!requireAgents || (agentsByMachine.get(machine.id)?.length ?? 0) > 0)
        )
        .sort((a, b) => {
          const aHasAgent = (agentsByMachine.get(a.id)?.length ?? 0) > 0;
          const bHasAgent = (agentsByMachine.get(b.id)?.length ?? 0) > 0;
          if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
          if (aHasAgent !== bHasAgent) return aHasAgent ? -1 : 1;
          return a.name.localeCompare(b.name);
        }),
    [agentsByMachine, machines, requireAgents]
  );

  const pickDefaultMachine = useMemo(() => {
    return (
      (preferredMachineId && sortedMachines.find((m) => m.id === preferredMachineId)) ||
      sortedMachines[0] ||
      null
    );
  }, [preferredMachineId, sortedMachines]);

  const [selectedMachineId, setSelectedMachineId] = useState<MachineId | null>(() =>
    autoSelect ? (pickDefaultMachine?.id ?? null) : null
  );

  useEffect(() => {
    if (!autoSelect) return;
    if (sortedMachines.length === 0) {
      if (selectedMachineId !== null) setSelectedMachineId(null);
      return;
    }
    if (!selectedMachineId || !sortedMachines.some((m) => m.id === selectedMachineId)) {
      setSelectedMachineId(pickDefaultMachine?.id ?? sortedMachines[0]!.id);
    }
  }, [autoSelect, pickDefaultMachine, selectedMachineId, sortedMachines]);

  const selectedMachineAgents = useMemo(
    () => (selectedMachineId ? (agentsByMachine.get(selectedMachineId) ?? []) : []),
    [agentsByMachine, selectedMachineId]
  );

  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(() =>
    autoSelect ? (selectedMachineAgents[0]?.id ?? null) : null
  );

  useEffect(() => {
    if (!autoSelect) return;
    if (selectedMachineAgents.length === 0) {
      if (selectedAgentId !== null) setSelectedAgentId(null);
      return;
    }
    if (!selectedAgentId || !selectedMachineAgents.some((c) => c.id === selectedAgentId)) {
      setSelectedAgentId(selectedMachineAgents[0]!.id);
    }
  }, [autoSelect, selectedAgentId, selectedMachineAgents]);

  const selectedAgentConfig =
    selectedMachineAgents.find((config) => config.id === selectedAgentId) ?? null;

  return {
    sortedMachines,
    agentsByMachine,
    selectedMachineId,
    setSelectedMachineId,
    selectedMachineAgents,
    selectedAgentId,
    setSelectedAgentId,
    selectedAgentConfig,
  };
}

export interface BotMachineAgentPickerProps {
  readonly machines: readonly BotMachineOption[];
  readonly agentsByMachine: ReadonlyMap<MachineId, readonly AgentConfigMeta[]>;
  readonly selectedMachineId: MachineId | null;
  readonly onSelectMachine: (machineId: MachineId) => void;
  readonly selectedMachineAgents: readonly AgentConfigMeta[];
  readonly selectedAgentId: string | null;
  readonly onSelectAgent: (agentId: string) => void;
  readonly density?: 'comfortable' | 'compact';
  readonly emptyMachinesContent?: ReactNode;
  readonly hideEmptyAgents?: boolean;
  readonly onOpenAgentSettings?: () => void;
  readonly dataAttrs?: {
    readonly machineList?: string;
    readonly machineItem?: string;
    readonly agentList?: string;
    readonly agentItem?: string;
  };
}

export function BotMachineAgentPicker({
  machines,
  agentsByMachine,
  selectedMachineId,
  onSelectMachine,
  selectedMachineAgents,
  selectedAgentId,
  onSelectAgent,
  density = 'comfortable',
  emptyMachinesContent,
  hideEmptyAgents = false,
  onOpenAgentSettings,
  dataAttrs,
}: BotMachineAgentPickerProps) {
  const { t } = useTranslation();
  const isCompact = density === 'compact';

  if (machines.length === 0 && emptyMachinesContent !== undefined) {
    return <>{emptyMachinesContent}</>;
  }

  return (
    <>
      <div {...stylex.props(botFormStyles.fieldSection)}>
        <span
          {...stylex.props(botFormStyles.fieldLabel, isCompact && botFormStyles.fieldLabelCompact)}
        >
          {t('bot.onboarding.machineLabel', 'Machine')}
        </span>
        {machines.length === 0 ? (
          <div {...stylex.props(botFormStyles.emptyBox)}>
            <p {...stylex.props(botFormStyles.emptyText)}>
              {t(
                'bot.onboarding.noMachines',
                'No connected machines yet. Start Lody on a computer to host your Bot.'
              )}
            </p>
          </div>
        ) : (
          <div {...stylex.props(botFormStyles.choiceList)} {...dataAttr(dataAttrs?.machineList)}>
            {machines.map((machine) => {
              const selected = machine.id === selectedMachineId;
              const count = agentsByMachine.get(machine.id)?.length ?? 0;
              return (
                <button
                  key={machine.id}
                  type="button"
                  onClick={() => onSelectMachine(machine.id)}
                  {...dataAttrValue(dataAttrs?.machineItem, machine.id)}
                  {...stylex.props(
                    botFormStyles.choiceRow,
                    isCompact && botFormStyles.choiceRowCompact,
                    selected && botFormStyles.choiceRowSelected
                  )}
                >
                  <span {...stylex.props(botFormStyles.choiceMain)}>
                    <Laptop size={15} aria-hidden="true" />
                    <span {...stylex.props(botFormStyles.choiceTextCol)}>
                      <span
                        {...stylex.props(
                          botFormStyles.choiceTitle,
                          isCompact && botFormStyles.choiceTitleCompact
                        )}
                      >
                        {machine.name}
                      </span>
                      <span
                        {...stylex.props(
                          botFormStyles.choiceMeta,
                          isCompact && botFormStyles.choiceMetaCompact
                        )}
                      >
                        {machine.isOnline
                          ? t('bot.onboarding.machineOnline', 'Online')
                          : t('bot.onboarding.machineOffline', 'Offline')}
                        {' · '}
                        {t('bot.onboarding.lodyAgentCount', '{{count}} Agent', { count })}
                      </span>
                    </span>
                  </span>
                  <span
                    {...stylex.props(
                      machine.isOnline
                        ? botFormStyles.statusDotOnline
                        : botFormStyles.statusDotOffline
                    )}
                    aria-hidden="true"
                  />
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
        )}
      </div>

      {selectedMachineAgents.length > 0 || !hideEmptyAgents ? (
        <div {...stylex.props(botFormStyles.fieldSection)}>
          <span
            {...stylex.props(
              botFormStyles.fieldLabel,
              isCompact && botFormStyles.fieldLabelCompact
            )}
          >
            {t('bot.onboarding.agentLabel', 'Agent')}
          </span>
          {selectedMachineAgents.length === 0 ? (
            <div {...stylex.props(botFormStyles.emptyBox)}>
              <p {...stylex.props(botFormStyles.emptyText)}>
                {t(
                  'bot.onboarding.noLodyAgent',
                  'Bot mode requires an agent that supports ACP system prompts on the selected machine.'
                )}
              </p>
              {onOpenAgentSettings ? (
                <Button size="mini" variant="secondary" onClick={onOpenAgentSettings}>
                  <Settings size={13} aria-hidden="true" />
                  {t('bot.onboarding.configureLodyAgent', 'Configure agents')}
                </Button>
              ) : null}
            </div>
          ) : (
            <div {...stylex.props(botFormStyles.choiceList)} {...dataAttr(dataAttrs?.agentList)}>
              {selectedMachineAgents.map((config) => {
                const selected = config.id === selectedAgentId;
                const defaultModel = config.sessionDefaults?.modelId?.trim();
                const providerLabel = getBotAgentProviderLabel(config);
                return (
                  <button
                    key={config.id}
                    type="button"
                    onClick={() => onSelectAgent(config.id)}
                    {...dataAttrValue(dataAttrs?.agentItem, config.id)}
                    {...stylex.props(
                      botFormStyles.choiceRow,
                      isCompact && botFormStyles.choiceRowCompact,
                      selected && botFormStyles.choiceRowSelected
                    )}
                  >
                    <span {...stylex.props(botFormStyles.choiceMain)}>
                      <LodyBotIcon size={isCompact ? 15 : 16} />
                      <span {...stylex.props(botFormStyles.choiceTextCol)}>
                        <span
                          {...stylex.props(
                            botFormStyles.choiceTitle,
                            isCompact && botFormStyles.choiceTitleCompact
                          )}
                        >
                          {config.name}
                        </span>
                        <span
                          {...stylex.props(
                            botFormStyles.choiceMeta,
                            isCompact && botFormStyles.choiceMetaCompact
                          )}
                        >
                          {defaultModel ? `${providerLabel} · ${defaultModel}` : providerLabel}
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
          )}
        </div>
      ) : null}
    </>
  );
}

export interface RenderedSoulField {
  readonly id?: string;
  readonly label: string;
  readonly hint?: string;
  readonly loading: boolean;
  readonly resetButton?: ReactNode;
  readonly control: ReactNode;
}

export interface BotSoulFieldProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly defaultSoul: string;
  readonly density?: 'comfortable' | 'compact';
  readonly id?: string;
  readonly rows?: number;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly placeholder?: string;
  readonly showHint?: boolean;
  readonly textareaXstyle?: stylex.StyleXStyles;
  readonly dataAttrs?: {
    readonly input?: string;
    readonly reset?: string;
  };
  readonly renderField?: (field: RenderedSoulField) => ReactNode;
}

/** Markdown editor field for a Bot's `SOUL.md` document stored in Lody Memory. */
export function BotSoulField({
  value,
  onChange,
  defaultSoul,
  density = 'comfortable',
  id,
  rows,
  disabled = false,
  loading = false,
  placeholder,
  showHint = true,
  textareaXstyle,
  dataAttrs,
  renderField,
}: BotSoulFieldProps) {
  const { t } = useTranslation();
  const isCompact = density === 'compact';
  const isDisabled = disabled || loading;
  const label = t('bot.soul.label', 'Soul (SOUL.md)');
  const hint = t(
    'bot.soul.hint',
    'Defines this Bot’s voice, persona, and working guidelines. Saved as SOUL.md in its Lody Memory.'
  );
  const resolvedPlaceholder =
    placeholder ??
    t('bot.soul.placeholder', 'Describe how this Bot should communicate and handle work…');

  const resetButton =
    value.trim() !== defaultSoul.trim() && !isDisabled ? (
      <button
        type="button"
        onClick={() => onChange(defaultSoul)}
        {...dataAttr(dataAttrs?.reset)}
        {...stylex.props(botFormStyles.resetFieldBtn)}
      >
        <RotateCcw size={isCompact ? 10 : 11} aria-hidden="true" />
        {t('bot.soul.resetDefault', 'Reset to default')}
      </button>
    ) : undefined;

  const control = (
    <Textarea
      id={id}
      rows={rows}
      value={value}
      disabled={isDisabled}
      aria-label={label}
      aria-busy={loading || undefined}
      placeholder={resolvedPlaceholder}
      xstyle={textareaXstyle}
      onChange={(event) => onChange(event.target.value)}
      {...dataAttr(dataAttrs?.input)}
    />
  );

  const field: RenderedSoulField = {
    id,
    label,
    hint: showHint ? hint : undefined,
    loading,
    resetButton,
    control,
  };

  if (renderField) return renderField(field);

  return (
    <div {...stylex.props(botFormStyles.fieldSection)}>
      <div {...stylex.props(botFormStyles.fieldLabelRow)}>
        <span {...stylex.props(botFormStyles.fieldLabelGroup)}>
          <label
            htmlFor={id}
            {...stylex.props(
              botFormStyles.fieldLabel,
              isCompact && botFormStyles.fieldLabelCompact
            )}
          >
            {label}
          </label>
          {loading ? <Spinner size="small" /> : null}
        </span>
        {resetButton ?? null}
      </div>
      {control}
      {field.hint ? <p {...stylex.props(botFormStyles.fieldHint)}>{field.hint}</p> : null}
    </div>
  );
}

export function BotWizardProgress({
  currentStep,
  totalSteps,
  counterDataAttr,
}: {
  readonly currentStep: number;
  readonly totalSteps: number;
  readonly counterDataAttr?: string;
}) {
  return (
    <div {...stylex.props(botFormStyles.stepBar)}>
      <div {...stylex.props(botFormStyles.stepDots)} aria-hidden="true">
        {Array.from({ length: totalSteps }, (_, index) => {
          const stepNum = index + 1;
          return (
            <span
              key={stepNum}
              {...stylex.props(
                botFormStyles.stepDot,
                currentStep > stepNum && botFormStyles.stepDotDone,
                currentStep === stepNum && botFormStyles.stepDotActive
              )}
            />
          );
        })}
      </div>
      <span {...stylex.props(botFormStyles.stepLabel)} {...dataAttr(counterDataAttr)}>
        {currentStep} / {totalSteps}
      </span>
    </div>
  );
}

export function BotPreviewBanner({
  avatarUrl,
  title,
  badge,
  subtitle,
  bordered = false,
  multiline = false,
}: {
  readonly avatarUrl: string | null;
  readonly title: ReactNode;
  readonly badge?: ReactNode;
  readonly subtitle?: ReactNode;
  readonly bordered?: boolean;
  readonly multiline?: boolean;
}) {
  return (
    <div
      {...stylex.props(
        botFormStyles.previewBanner,
        bordered && botFormStyles.previewBannerBordered
      )}
    >
      <img
        src={avatarUrl || coordinatorIdleAvatarUrl}
        alt=""
        draggable={false}
        {...stylex.props(
          avatarUrl ? botFormStyles.previewAvatarCustom : botFormStyles.previewAvatarDefault
        )}
      />
      <div {...stylex.props(botFormStyles.previewTextCol)}>
        <div {...stylex.props(botFormStyles.previewTitleRow)}>
          <span
            {...stylex.props(
              botFormStyles.previewTitle,
              !multiline && botFormStyles.previewTitleCompact,
              !multiline && botFormStyles.truncate
            )}
          >
            {title}
          </span>
          {badge ?? null}
        </div>
        {subtitle ? (
          <p {...stylex.props(botFormStyles.previewSubtitle, !multiline && botFormStyles.truncate)}>
            {subtitle}
          </p>
        ) : null}
      </div>
    </div>
  );
}
