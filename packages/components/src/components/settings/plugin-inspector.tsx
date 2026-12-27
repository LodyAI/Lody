import { useConfirmedForm } from '@/hooks/use-confirmed-form';
import { useTranslation } from 'react-i18next';
import { useMemo, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import {
  ArrowUpRight,
  BadgeCheck,
  Blocks,
  Cpu,
  GitBranch,
  Palette,
  Paperclip,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Select } from '@lody/ui/select';
import { Switch } from '@lody/ui/switch';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import {
  control,
  corner,
  duration,
  ease,
  focus,
  radius,
  space,
  text,
} from '@lody/ui/tokens/scales.stylex';
import { field } from '@lody/ui/field/field.tokens.stylex';
import { Dialog } from '@/ui/dialog';
import { openExternalUrl } from '@/lib/native-browser';
import { pluginCapabilities } from '@lody/shared/plugins/capabilities';
import type {
  DeclaredWorkflowGrant,
  PluginErrorStage,
  PluginLastError,
  PluginLifecyclePhase,
  PluginRecoveryAction,
  PluginRestartBlocker,
} from '@lody/shared/plugins/machine-rpc';
import {
  normalizePluginAuthor,
  type PluginManifest,
  type PluginStage,
} from '@lody/shared/plugins/manifest-schema';
import type { MachineId, WorkspaceId } from '@lody/shared';
import { useVisibleLocalProjects } from '@/hooks/use-visible-local-projects';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import {
  activatePluginTheme,
  deactivatePluginTheme,
  isPluginThemeActive,
  subscribePluginPalette,
} from '../../plugins/appearance';
import { clientDiagnostics } from '../../plugins/client-diagnostics';
import { localizeBuiltinClientManifest } from '../../plugins/builtins/manifest-text';
import {
  useWorkspaceClientPlugins,
  type ClientCatalogInstallation,
} from '../../plugins/client-host-provider';
import { pluginSafeMode } from '../../plugins/safe-mode';
import {
  PluginInstallationSettings,
  useHasPluginInstallationSettings,
} from '../../plugins/shell-surfaces';
import { CompactRow, CompactSection } from './compact-layout';
import { Field, FormMessage } from './form-primitives';
import { MachineSettingsLink } from './machine-settings-link';
import { SettingsPageLead, useSettingsPane } from './settings-page-header';
import {
  SETTINGS_EDITOR_DIALOG_WIDTH,
  settingsEditorDialogStyles,
  settingsSurface,
} from './surface';
import { settingsType as type } from './type.stylex';
import { WorkflowSharingSetting } from './workflow-sharing-setting';

type Value = string | number | boolean;
/** One declared field of a plugin manifest, as the setup dialog renders it. */
type SetupField = NonNullable<PluginManifest['config']>[string];

export interface PluginInspection {
  manifest: PluginManifest;
  lifecycle: string;
  phase?: PluginLifecyclePhase;
  pid?: number;
  clientDigest?: string;
  registrations: readonly string[];
  pendingWork?: readonly string[];
  lastError?: PluginLastError;
  restartBlocker?: PluginRestartBlocker;
  recoveryActions?: readonly PluginRecoveryAction[];
  diagnostics: readonly string[];
  logs: readonly string[];
  /** Never include machine secrets; configured contains their names only. */
  preferences: Readonly<Record<string, Value>>;
  projectValues?: Readonly<Record<string, Readonly<Record<string, Value>>>>;
  configured: readonly string[];
}

export type InspectorAction = 'inspect' | 'enable' | 'configure' | 'disable' | 'reload';

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    minWidth: 0,
    fontSize: text.bodySize,
    color: colors.label,
  },
  header: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  title: {
    margin: 0,
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    fontWeight: type.titleWeight,
    color: colors.label,
  },
  phaseBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    paddingBlock: space[1],
    paddingInline: space[2],
    borderRadius: radius.full,
    cornerShape: corner.round,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: type.headingWeight,
    backgroundColor: colors.trayBackground,
    color: colors.secondaryLabel,
  },
  phaseRunning: {
    backgroundColor: `color-mix(in oklab, ${colors.success} 12%, ${colors.raisedBackground})`,
    color: colors.success,
  },
  phaseInProgress: {
    backgroundColor: `color-mix(in oklab, ${colors.warning} 14%, ${colors.raisedBackground})`,
    color: colors.warning,
  },
  phaseFailed: {
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 12%, ${colors.raisedBackground})`,
    color: colors.destructive,
  },
  phaseDot: {
    width: '6px',
    height: '6px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: 'currentColor',
    flexShrink: 0,
  },
  metaLine: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    color: colors.secondaryLabel,
  },
  controlsFieldset: {
    margin: 0,
    padding: 0,
    borderWidth: 0,
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
  },
  diagnosticCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    padding: space[4],
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.card,
  },
  diagnosticCardInProgress: {
    backgroundColor: `color-mix(in oklab, ${colors.warning} 6%, ${colors.raisedBackground})`,
    boxShadow: `0 0 0 0.5px color-mix(in oklab, ${colors.warning} 38%, transparent), ${shadow.card}`,
  },
  diagnosticCardFailed: {
    backgroundColor: `color-mix(in oklab, ${colors.destructive} 6%, ${colors.raisedBackground})`,
    boxShadow: `0 0 0 0.5px color-mix(in oklab, ${colors.destructive} 40%, transparent), ${shadow.card}`,
  },
  factsList: {
    margin: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  factRow: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
  },
  factTerm: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: type.headingWeight,
    color: colors.secondaryLabel,
  },
  factDetail: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.label,
  },
  factHint: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    color: colors.secondaryLabel,
  },
  workTags: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[1],
  },
  workTag: {
    display: 'inline-flex',
    alignItems: 'center',
    paddingBlock: '2px',
    paddingInline: space[1.5],
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: radius.mini,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    boxShadow: shadow.inset,
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.label,
  },
  recoveryList: {
    margin: 0,
    paddingInlineStart: space[4],
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.label,
  },
  alertText: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    color: colors.destructive,
  },
  detailsGroup: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
  },
  summaryLine: {
    cursor: 'pointer',
    paddingBlock: space[1.5],
    paddingInline: space[2],
    marginInline: `calc(-1 * ${space[2]})`,
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': {
        ':hover': `color-mix(in oklab, transparent, ${colors.label} 4%)`,
      },
    },
    outline: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: type.headingWeight,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
    transitionProperty: 'background-color, color, box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  logWell: {
    margin: 0,
    marginTop: space[1.5],
    padding: space[3],
    maxHeight: '220px',
    overflow: 'auto',
    overscrollBehavior: 'contain',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    outline: 'none',
    boxShadow: {
      default: shadow.inset,
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}, ${shadow.inset}`,
    },
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: text.captionSize,
    lineHeight: 1.5,
    color: colors.label,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  dialogForm: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  dialogActions: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[1.5],
  },
  /** A declared field's well fills the dialog the way the surrounding text does. */
  setupInput: { width: '100%' },
  /** A workflow grant's actions close its group; the status reads first, at the start. */
  workflowActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[1.5],
    paddingInline: space[4],
    paddingBlock: space[2],
  },
  workflowStatus: { marginInlineEnd: 'auto' },
  pageStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    minWidth: 0,
  },
  toolbar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  filterPills: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '2px',
    padding: '3px',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 4.5%)`,
  },
  filterPill: {
    margin: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    paddingBlock: '4px',
    paddingInline: '10px',
    // Concentric with filterPills: 10px (radius.medium) - 3px padding = 7px.
    borderRadius: '7px',
    cornerShape: corner.shape,
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': {
        ':hover': `color-mix(in oklab, transparent, ${colors.label} 4%)`,
      },
    },
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    cursor: 'pointer',
    WebkitTapHighlightColor: 'transparent',
    outline: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    transitionProperty: 'background-color, color, box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  filterPillActive: {
    backgroundColor: {
      default: colors.raisedBackground,
      '@media (hover: hover)': {
        ':hover': colors.raisedBackground,
      },
    },
    color: colors.label,
    boxShadow: shadow.card,
  },
  filterCount: {
    fontSize: text.captionSize,
    lineHeight: 1,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  searchBox: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    minWidth: '180px',
    flexGrow: { default: 1, '@media (min-width: 560px)': 0 },
    width: { default: '100%', '@media (min-width: 560px)': '220px' },
  },
  searchIcon: {
    position: 'absolute',
    insetInlineStart: '10px',
    width: '14px',
    height: '14px',
    color: colors.tertiaryLabel,
    pointerEvents: 'none',
  },
  searchInput: {
    boxSizing: 'border-box',
    width: '100%',
    height: control.small,
    paddingInlineStart: '30px',
    paddingInlineEnd: '28px',
    borderWidth: 0,
    borderRadius: radius.medium,
    cornerShape: corner.round,
    backgroundColor: colors.wellBackground,
    color: {
      default: colors.label,
      '::placeholder': field.placeholder,
    },
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    outline: 'none',
    boxShadow: {
      default: shadow.inset,
      ':focus': `inset 0 0 0 1px color-mix(in oklab, ${colors.label} 28%, transparent), ${shadow.inset}`,
    },
    transitionProperty: 'box-shadow, background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  searchClear: {
    position: 'absolute',
    insetInlineEnd: space[1.5],
    margin: 0,
    padding: '2px',
    borderWidth: 0,
    borderRadius: radius.full,
    backgroundColor: 'transparent',
    color: {
      default: colors.tertiaryLabel,
      '@media (hover: hover)': {
        ':hover': colors.label,
      },
    },
    outline: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
    WebkitTapHighlightColor: 'transparent',
  },
  sectionBlock: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    minWidth: 0,
  },
  sectionHeadingRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingInline: '2px',
  },
  sectionHeadingTitle: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: type.headingWeight,
    color: colors.secondaryLabel,
  },
  cardStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    minWidth: 0,
  },
  pluginCard: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: space[3],
    padding: space[4],
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: {
      default: colors.raisedBackground,
      '@media (hover: hover)': {
        ':hover': `color-mix(in oklab, ${colors.raisedBackground}, ${colors.label} 2.2%)`,
      },
    },
    boxShadow: shadow.card,
    transitionProperty: 'background-color, opacity',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  pluginCardMain: {
    margin: 0,
    padding: 0,
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    WebkitTapHighlightColor: 'transparent',
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[3],
    minWidth: 0,
    flexGrow: 1,
    borderRadius: radius.medium,
    outline: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
  },
  appTile: {
    flexShrink: 0,
    width: '40px',
    height: '40px',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    transitionProperty: 'background-color, color, opacity',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  appTileLarge: {
    width: '44px',
    height: '44px',
  },
  appTileAccent: {
    backgroundColor: `color-mix(in oklab, ${colors.accent} 13%, ${colors.wellBackground})`,
    color: colors.accent,
  },
  appTileEmerald: {
    backgroundColor: `color-mix(in oklab, ${colors.success} 13%, ${colors.wellBackground})`,
    color: colors.success,
  },
  appTileAmber: {
    backgroundColor: `color-mix(in oklab, ${colors.warning} 14%, ${colors.wellBackground})`,
    color: colors.warning,
  },
  appTileMuted: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 5.5%)`,
    color: colors.tertiaryLabel,
  },
  cardBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    minWidth: 0,
    flexGrow: 1,
  },
  cardTitleRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
  },
  cardTitle: {
    fontSize: text.bodySize,
    lineHeight: type.leading,
    fontWeight: 600,
    letterSpacing: '-0.01em',
    color: colors.label,
  },
  cardTitleMuted: {
    color: colors.secondaryLabel,
  },
  stagePill: {
    display: 'inline-flex',
    alignItems: 'center',
    paddingBlock: '1px',
    paddingInline: space[2],
    borderRadius: radius.full,
    cornerShape: corner.round,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 500,
  },
  stageExperimental: {
    backgroundColor: `color-mix(in oklab, ${colors.warning} 14%, transparent)`,
    color: colors.warning,
  },
  stageBeta: {
    backgroundColor: `color-mix(in oklab, ${colors.accent} 13%, transparent)`,
    color: colors.accent,
  },
  stageInternal: {
    backgroundColor: `color-mix(in oklab, ${colors.label} 7%, transparent)`,
    color: colors.secondaryLabel,
  },
  cardDescription: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: 1.45,
    color: colors.secondaryLabel,
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
  },
  cardMetaRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
    marginTop: '2px',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
  },
  authorInline: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    color: colors.secondaryLabel,
    fontWeight: 500,
  },
  officialCheck: {
    color: colors.accent,
    flexShrink: 0,
  },
  authorLinkButton: {
    margin: 0,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.mini,
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    fontSize: 'inherit',
    fontWeight: 500,
    color: {
      default: colors.secondaryLabel,
      '@media (hover: hover)': {
        ':hover': colors.label,
      },
    },
    outline: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    display: 'inline-flex',
    alignItems: 'center',
    gap: '3px',
    cursor: 'pointer',
    WebkitTapHighlightColor: 'transparent',
  },
  metaDot: {
    color: colors.tertiaryLabel,
    userSelect: 'none',
  },
  tabularVersion: {
    fontVariantNumeric: 'tabular-nums',
  },
  cardActions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexShrink: 0,
    paddingTop: '2px',
  },
  configureIcon: {
    width: '15px',
    height: '15px',
    color: colors.secondaryLabel,
  },
  emptyFilterCard: {
    paddingBlock: space[6],
    paddingInline: space[4],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 3%)`,
    textAlign: 'center',
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
  },
  detailDialogShell: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    minHeight: 0,
    minWidth: 0,
    flexGrow: 1,
  },
  detailDialogBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    minHeight: 0,
    minWidth: 0,
    flexGrow: 1,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    marginInline: `calc(-1 * ${space[1]})`,
    marginBlock: `calc(-1 * ${space[1]})`,
    paddingInline: space[1],
    paddingBlock: space[1],
  },
  detailHero: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[3],
    minWidth: 0,
  },
  detailHeroBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    minWidth: 0,
    flexGrow: 1,
  },
  detailDescription: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: 1.5,
    color: colors.secondaryLabel,
  },
  hostToggleBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[4],
    paddingBlock: space[3],
    paddingInline: space[4],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 3.5%)`,
  },
  hostToggleText: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: 0,
  },
  hostToggleTitle: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: type.leading,
    fontWeight: 500,
    color: colors.label,
  },
  hostToggleHint: {
    margin: 0,
    fontSize: text.captionSize,
    lineHeight: 1.4,
    color: colors.secondaryLabel,
  },
  disabledNoticeBox: {
    paddingBlock: space[3],
    paddingInline: space[4],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 2.5%)`,
    fontSize: text.footnoteSize,
    lineHeight: 1.45,
    color: colors.secondaryLabel,
  },
});

function resolvePhase(p: PluginInspection): PluginLifecyclePhase {
  if (p.phase) return p.phase;
  switch (p.lifecycle) {
    case 'Disabled':
      return 'disabled';
    case 'PendingConfiguration':
      return 'pending_configuration';
    case 'Starting':
      return 'starting';
    case 'Running':
      return 'running';
    case 'Stopping':
      return (p.pendingWork?.length ?? 0) > 0 ? 'draining' : 'closing';
    default:
      return 'faulted';
  }
}

export function PluginInspector({
  inspection: p,
  projects,
  canControl,
  clientConfig,
  hideHeader = false,
  initialForm,
  machineId,
  machineName,
  machineVisible,
  perform,
}: {
  inspection: PluginInspection;
  projects?: readonly { id: string; name: string }[];
  canControl: boolean;
  clientConfig?: boolean;
  hideHeader?: boolean;
  initialForm?: 'enable' | 'configure';
  machineId?: MachineId;
  machineName?: string;
  machineVisible?: boolean;
  perform: (
    action: InspectorAction,
    changes?: Record<string, Value>,
    projectId?: string
  ) => Promise<void>;
}) {
  return (
    <Inspection
      key={JSON.stringify([p.manifest.id, p.clientDigest, initialForm ?? ''])}
      projects={projects}
      inspection={p}
      clientConfig={clientConfig}
      canControl={canControl}
      hideHeader={hideHeader}
      initialForm={initialForm}
      machineId={machineId}
      machineName={machineName}
      machineVisible={machineVisible}
      perform={perform}
    />
  );
}

function Inspection({
  inspection: p,
  projects,
  canControl,
  clientConfig,
  hideHeader = false,
  initialForm,
  machineId,
  machineName,
  machineVisible,
  perform,
}: Parameters<typeof PluginInspector>[0]) {
  const { t } = useTranslation();
  const [form, setForm] = useState<'enable' | 'configure' | undefined>(initialForm);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [projectId, setProjectId] = useState('');
  const [failedDraft, setFailedDraft] = useState<SetupDraft>();
  const runForm = useConfirmedForm();

  const phase = resolvePhase(p);
  const pendingWork = p.pendingWork ?? [];
  const lastError = p.lastError;
  const restartBlocker = p.restartBlocker;
  const recoveryActions = p.recoveryActions ?? [];

  const isInProgressPhase =
    phase === 'starting' ||
    phase === 'draining' ||
    phase === 'closing' ||
    phase === 'pending_configuration';
  const isFailedPhase =
    phase === 'start_failed' || phase === 'cleanup_failed' || phase === 'faulted';

  const activeProject = form === 'configure' ? projectId : '';
  const preferences = activeProject ? (p.projectValues?.[activeProject] ?? {}) : p.preferences;
  const configured = activeProject ? Object.keys(preferences) : p.configured;
  const fields = Object.entries(p.manifest.config ?? {}).filter(
    ([, f]) =>
      (canControl || (clientConfig && f.scope === 'client') || f.scope === 'project') &&
      (f.scope === 'project') === Boolean(activeProject)
  );
  const shown = fields.filter(
    ([k, f]) =>
      form !== 'enable' ||
      p.manifest.onboarding?.fields.includes(k) ||
      (f.required && !configured.includes(k))
  );

  async function run(action: InspectorAction, changes?: Record<string, Value>) {
    setBusy(true);
    setError('');
    try {
      await perform(
        action,
        changes,
        action === 'configure' ? activeProject || undefined : undefined
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : t('settings.plugins.failed'));
    } finally {
      setBusy(false);
    }
  }

  const closeForm = () => {
    setForm(undefined);
    setFailedDraft(undefined);
    setError('');
  };

  function submitForm(changes: Record<string, Value>, draft: SetupDraft) {
    if (!form) return;
    const submitted = { form, projectId };
    setForm(undefined);
    setFailedDraft(undefined);
    setBusy(true);
    setError('');
    void runForm(
      async () => {
        try {
          await perform(
            submitted.form,
            changes,
            submitted.form === 'configure' ? submitted.projectId || undefined : undefined
          );
        } finally {
          setBusy(false);
        }
      },
      {
        failureTitle: t('common.saveNamedFailed', { name: p.manifest.title }),
        reopen: (message) => {
          setProjectId(submitted.projectId);
          setFailedDraft(draft);
          setError(message);
          setForm(submitted.form);
        },
      }
    );
  }

  const phaseText = (() => {
    switch (phase) {
      case 'disabled':
        return t('settings.plugins.phase.disabled');
      case 'pending_configuration':
        return t('settings.plugins.phase.pendingConfiguration');
      case 'starting':
        return t('settings.plugins.phase.starting');
      case 'running':
        return t('settings.plugins.phase.running');
      case 'draining':
        return t('settings.plugins.phase.draining');
      case 'closing':
        return t('settings.plugins.phase.closing');
      case 'start_failed':
        return t('settings.plugins.phase.startFailed');
      case 'cleanup_failed':
        return t('settings.plugins.phase.cleanupFailed');
      case 'faulted':
        return t('settings.plugins.phase.faulted');
    }
  })();

  const errorStageLabel = (stage: PluginErrorStage) => {
    switch (stage) {
      case 'configuration':
        return t('settings.plugins.errorStage.configuration');
      case 'workflow':
        return t('settings.plugins.errorStage.workflow');
      case 'start':
        return t('settings.plugins.errorStage.start');
      case 'service':
        return t('settings.plugins.errorStage.service');
      case 'event':
        return t('settings.plugins.errorStage.event');
      case 'invoke':
        return t('settings.plugins.errorStage.invoke');
      case 'cleanup':
        return t('settings.plugins.errorStage.cleanup');
      case 'catalog':
        return t('settings.plugins.errorStage.catalog');
    }
  };

  const blockerText = (() => {
    if (!restartBlocker) return null;
    switch (restartBlocker.code) {
      case 'missing_configuration': {
        const names = (restartBlocker.missingFields ?? []).map(
          (k) => p.manifest.config?.[k]?.label ?? k
        );
        return names.length > 0
          ? t('settings.plugins.blocker.missingConfiguration', { fields: names.join(', ') })
          : t('settings.plugins.blocker.missingConfigurationGeneric');
      }
      case 'pending_work':
        return t('settings.plugins.blocker.pendingWork', {
          work: pendingWork.join(', ') || 'callbacks',
        });
      case 'closing':
        return t('settings.plugins.blocker.closing', {
          work: pendingWork.join(', ') || 'cleanup',
        });
      case 'cleanup_failed':
        return t('settings.plugins.blocker.cleanupFailed');
      case 'retired_cleanup_failed':
        return t('settings.plugins.blocker.retiredCleanupFailed');
    }
  })();

  const recoveryText = (action: PluginRecoveryAction) => {
    const isCleanupRetry = restartBlocker?.code === 'cleanup_failed';
    switch (action) {
      case 'configure':
        return t('settings.plugins.recovery.configure');
      case 'enable':
        return isCleanupRetry
          ? t('settings.plugins.recovery.reloadRetryCleanup')
          : t('settings.plugins.recovery.enable');
      case 'reload':
        return isCleanupRetry
          ? t('settings.plugins.recovery.reloadRetryCleanup')
          : t('settings.plugins.recovery.reload');
      case 'disable':
        return isCleanupRetry
          ? t('settings.plugins.recovery.disableRetryCleanup')
          : t('settings.plugins.recovery.disable');
      case 'wait_pending_work':
        return t('settings.plugins.recovery.waitPendingWork');
      case 'wait_cleanup':
        return t('settings.plugins.recovery.waitCleanup');
      case 'restart_daemon':
        return t('settings.plugins.recovery.restartDaemon');
    }
  };

  const startOrReloadBlocked =
    restartBlocker?.code === 'pending_work' ||
    restartBlocker?.code === 'closing' ||
    restartBlocker?.code === 'retired_cleanup_failed';
  const disableBlocked = restartBlocker?.code === 'retired_cleanup_failed';
  const retryableCleanupFailure = restartBlocker?.code === 'cleanup_failed';
  const showRefreshStatus = phase === 'starting' || phase === 'draining' || phase === 'closing';
  const showDiagnosticCard =
    pendingWork.length > 0 ||
    Boolean(lastError) ||
    Boolean(restartBlocker) ||
    recoveryActions.length > 0 ||
    isFailedPhase ||
    phase === 'draining' ||
    phase === 'closing';

  return (
    <section
      aria-label={t('settings.plugins.inspector')}
      data-phase={phase}
      data-restart-blocker={restartBlocker?.code}
      {...stylex.props(styles.root)}
    >
      {!hideHeader ? (
        <>
          <div {...stylex.props(styles.header)}>
            <h2 {...stylex.props(styles.title)}>{p.manifest.title}</h2>
            <span
              role="status"
              {...stylex.props(
                styles.phaseBadge,
                phase === 'running' && styles.phaseRunning,
                isInProgressPhase && styles.phaseInProgress,
                isFailedPhase && styles.phaseFailed
              )}
            >
              <span aria-hidden="true" {...stylex.props(styles.phaseDot)} />
              {phaseText}
              {p.pid !== undefined && ` · PID ${p.pid}`}
            </span>
          </div>
          <p {...stylex.props(styles.metaLine)}>
            {t('settings.plugins.caps')}{' '}
            {pluginCapabilities(p.manifest)
              .map((cap) => {
                const label = (
                  {
                    client: 'client',
                    machine: 'machine',
                    mcpServers: 'mcp',
                    acpProviders: 'acp',
                    secrets: 'secrets',
                  } as Record<string, string>
                )[cap];
                return label ? t(`settings.plugins.${label}`) : cap;
              })
              .join(', ') || t('settings.plugins.declarative')}
          </p>
        </>
      ) : null}

      {showDiagnosticCard && (
        <div
          data-text-selectable=""
          {...stylex.props(
            styles.diagnosticCard,
            isInProgressPhase && !isFailedPhase && styles.diagnosticCardInProgress,
            isFailedPhase && styles.diagnosticCardFailed
          )}
        >
          <dl {...stylex.props(styles.factsList)}>
            <div {...stylex.props(styles.factRow)}>
              <dt {...stylex.props(styles.factTerm)}>{t('settings.plugins.phaseLabel')}</dt>
              <dd {...stylex.props(styles.factDetail)}>{phaseText}</dd>
            </div>

            {pendingWork.length > 0 && (
              <div {...stylex.props(styles.factRow)}>
                <dt {...stylex.props(styles.factTerm)}>{t('settings.plugins.pendingWorkLabel')}</dt>
                <dd {...stylex.props(styles.factDetail)}>
                  <div {...stylex.props(styles.workTags)}>
                    {pendingWork.map((item) => (
                      <code key={item} {...stylex.props(styles.workTag)}>
                        {item}
                      </code>
                    ))}
                  </div>
                  {(phase === 'draining' || phase === 'closing' || phase === 'faulted') && (
                    <p {...stylex.props(styles.factHint)}>
                      {t('settings.plugins.pendingWorkNote')}
                    </p>
                  )}
                </dd>
              </div>
            )}

            {blockerText && (
              <div {...stylex.props(styles.factRow)}>
                <dt {...stylex.props(styles.factTerm)}>
                  {t('settings.plugins.restartBlockerLabel')}
                </dt>
                <dd {...stylex.props(styles.factDetail)}>{blockerText}</dd>
              </div>
            )}

            {lastError && (
              <div {...stylex.props(styles.factRow)}>
                <dt {...stylex.props(styles.factTerm)}>{t('settings.plugins.lastErrorLabel')}</dt>
                <dd {...stylex.props(styles.factDetail)}>
                  {errorStageLabel(lastError.stage)}: {lastError.message}
                  {lastError.code ? ` (${lastError.code})` : ''}
                </dd>
              </div>
            )}

            {recoveryActions.length > 0 && (
              <div {...stylex.props(styles.factRow)}>
                <dt {...stylex.props(styles.factTerm)}>{t('settings.plugins.recoveryLabel')}</dt>
                <dd {...stylex.props(styles.factDetail)}>
                  <ul {...stylex.props(styles.recoveryList)}>
                    {recoveryActions.map((action) => (
                      <li key={action}>{recoveryText(action)}</li>
                    ))}
                  </ul>
                </dd>
              </div>
            )}
          </dl>
        </div>
      )}

      <fieldset disabled={busy || pluginSafeMode()} {...stylex.props(styles.controlsFieldset)}>
        {canControl ? (
          <>
            <Button
              size="small"
              variant="secondary"
              disabled={startOrReloadBlocked || phase === 'running' || phase === 'starting'}
              onClick={() =>
                p.manifest.onboarding ||
                fields.some(([k, f]) => f.required && !configured.includes(k))
                  ? setForm('enable')
                  : void run('enable')
              }
            >
              {t('settings.plugins.enable')}
            </Button>
            <Button size="small" variant="secondary" onClick={() => setForm('configure')}>
              {t('settings.plugins.configure')}
            </Button>
            <Button
              size="small"
              variant="secondary"
              disabled={startOrReloadBlocked}
              onClick={() => void run('reload')}
            >
              {retryableCleanupFailure
                ? t('settings.plugins.retryCleanupReload')
                : t('settings.plugins.reload')}
            </Button>
            <Button
              size="small"
              variant="secondary"
              disabled={disableBlocked || phase === 'disabled'}
              onClick={() => void run('disable')}
            >
              {retryableCleanupFailure
                ? t('settings.plugins.retryCleanupDisable')
                : t('settings.plugins.disable')}
            </Button>
            {showRefreshStatus && (
              <Button size="small" variant="secondary" onClick={() => void run('inspect')}>
                {t('settings.plugins.refresh')}
              </Button>
            )}
          </>
        ) : (
          <>
            <p {...stylex.props(styles.metaLine)}>{t('settings.plugins.localControl')}</p>
            {machineVisible && machineId ? (
              <MachineSettingsLink
                machineId={machineId}
                machineName={machineName ?? machineId}
                size="small"
              />
            ) : null}
            <dl {...stylex.props(styles.factsList)}>
              {fields.flatMap(([key, field]) =>
                field.type === 'secret' || field.scope === 'machine'
                  ? []
                  : [
                      <div key={key} {...stylex.props(styles.factRow)}>
                        <dt {...stylex.props(styles.factTerm)}>{field.label}</dt>
                        <dd {...stylex.props(styles.factDetail)}>
                          {String(p.preferences[key] ?? field.default ?? '—')}
                        </dd>
                      </div>,
                    ]
              )}
            </dl>
          </>
        )}
        {!canControl && ((clientConfig && fields.length > 0) || !!projects?.length) && (
          <Button variant="secondary" onClick={() => setForm('configure')}>
            {t('settings.plugins.configure')}
          </Button>
        )}
        {(canControl || clientConfig || !!projects?.length) && form && (
          <Dialog.Root
            open
            onOpenChange={(open) => {
              if (!open) closeForm();
            }}
          >
            <Dialog.Content>
              <PluginSetupForm
                key={JSON.stringify([form, activeProject])}
                title={
                  form === 'enable'
                    ? (p.manifest.onboarding?.title ?? t('settings.plugins.setup'))
                    : t('settings.plugins.configuration')
                }
                summary={form === 'enable' ? p.manifest.onboarding?.summary : undefined}
                submitLabel={
                  form === 'enable' ? t('settings.plugins.saveEnable') : t('settings.plugins.save')
                }
                shown={shown}
                preferences={preferences}
                configured={configured}
                projects={
                  form === 'configure' &&
                  projects?.length &&
                  Object.values(p.manifest.config ?? {}).some((f) => f.scope === 'project')
                    ? projects
                    : undefined
                }
                activeProject={activeProject}
                projectFallbackLabel={p.manifest.title}
                onChooseProject={setProjectId}
                busy={busy}
                disabled={pluginSafeMode()}
                error={error}
                initialDraft={failedDraft}
                onSubmit={submitForm}
                onCancel={closeForm}
              />
            </Dialog.Content>
          </Dialog.Root>
        )}
      </fieldset>
      {error && !form && (
        <p role="alert" data-text-selectable="" {...stylex.props(styles.alertText)}>
          {error}
        </p>
      )}
      <div {...stylex.props(styles.detailsGroup)}>
        {(
          [
            [t('settings.plugins.registrations'), p.registrations],
            [t('settings.plugins.diagnostics'), p.diagnostics],
            [t('settings.plugins.logs'), p.logs.slice(-500)],
          ] as const
        ).map(([title, lines]) => (
          <details key={title}>
            <summary {...stylex.props(styles.summaryLine)}>
              {lines.length > 0 ? `${title} (${lines.length})` : title}
            </summary>
            <pre
              tabIndex={0}
              role="region"
              aria-label={title}
              data-text-selectable=""
              {...stylex.props(styles.logWell)}
            >
              {lines.length > 0 ? lines.join('\n') : t('settings.plugins.emptySection')}
            </pre>
          </details>
        ))}
      </div>
    </section>
  );
}

/**
 * The declared fields of the dialog that enables or configures one plugin.
 *
 * The draft lives here so the form's `key` — the step and the chosen project —
 * remounts it: values from one project never carry into another's edit. A field
 * the machine has not stored yet is stated explicitly, so an untouched default
 * still reaches the plugin; after that only what the reader changed is written.
 */
type SetupDraft = Record<string, string | boolean>;

function PluginSetupForm({
  title,
  summary,
  submitLabel,
  shown,
  preferences,
  configured,
  projects,
  activeProject,
  projectFallbackLabel,
  onChooseProject,
  busy,
  disabled,
  error,
  initialDraft,
  onSubmit,
  onCancel,
}: {
  title: ReactNode;
  summary?: string;
  submitLabel: string;
  shown: readonly (readonly [string, SetupField])[];
  preferences: Readonly<Record<string, Value>>;
  configured: readonly string[];
  projects?: readonly { id: string; name: string }[];
  activeProject: string;
  projectFallbackLabel: string;
  onChooseProject: (projectId: string) => void;
  busy: boolean;
  disabled: boolean;
  error: string;
  /** What was typed in a submission that failed after this form had closed. */
  initialDraft?: SetupDraft;
  onSubmit: (changes: Record<string, Value>, draft: SetupDraft) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<SetupDraft>(initialDraft ?? {});
  const locked = busy || disabled;
  const edit = (key: string, value: string | boolean) =>
    setDraft((current) => ({ ...current, [key]: value }));
  const projectItems = [
    { value: '', label: projectFallbackLabel },
    ...(projects ?? []).map((project) => ({ value: project.id, label: project.name })),
  ];

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const changes: Record<string, Value> = {};
    for (const [key, field] of shown) {
      const edited = draft[key];
      if (configured.includes(key) && edited === undefined) continue;
      const value = edited ?? preferences[key] ?? ('default' in field ? field.default : undefined);
      if (field.type === 'boolean') changes[key] = value === true;
      else if (value !== undefined && value !== null && value !== '')
        changes[key] = field.type === 'number' ? Number(value) : String(value);
    }
    onSubmit(changes, draft);
  };

  return (
    <form {...stylex.props(styles.dialogForm)} onSubmit={submit}>
      <Dialog.Title>{title}</Dialog.Title>
      {summary ? <p {...stylex.props(styles.metaLine)}>{summary}</p> : null}
      {projects ? (
        <Select.Root
          items={projectItems}
          value={activeProject}
          disabled={locked}
          onValueChange={(next) => onChooseProject(next ?? '')}
        >
          <Select.Trigger aria-label={t('settings.plugins.configuration')}>
            <Select.Value />
          </Select.Trigger>
          <Select.Content>
            {projectItems.map((item) => (
              <Select.Item key={item.value} value={item.value}>
                {item.label}
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Root>
      ) : null}
      {shown.map(([key, field]) => {
        const id = `plugin-setup-${key}`;
        const value =
          draft[key] ?? preferences[key] ?? ('default' in field ? field.default : undefined);
        return (
          <Field key={key} label={field.label} htmlFor={id} hint={field.description}>
            {field.type === 'boolean' ? (
              <Switch
                id={id}
                checked={value === true}
                disabled={locked}
                onCheckedChange={(checked) => edit(key, checked)}
              />
            ) : field.type === 'select' ? (
              <Select.Root
                items={field.options.map((option) => ({
                  value: option.value,
                  label: option.label,
                }))}
                value={typeof value === 'string' && value !== '' ? value : null}
                disabled={locked}
                onValueChange={(next) => edit(key, next ?? '')}
              >
                <Select.Trigger id={id}>
                  <Select.Value />
                </Select.Trigger>
                <Select.Content>
                  {field.options.map((option) => (
                    <Select.Item key={option.value} value={option.value}>
                      {option.label}
                    </Select.Item>
                  ))}
                </Select.Content>
              </Select.Root>
            ) : (
              <Input
                id={id}
                type={
                  field.type === 'number' ? 'number' : field.type === 'secret' ? 'password' : 'text'
                }
                autoComplete={field.type === 'secret' ? 'new-password' : undefined}
                value={String(value ?? '')}
                disabled={locked}
                xstyle={styles.setupInput}
                {...(field.type === 'number'
                  ? { min: field.min, max: field.max, step: field.step ?? 'any' }
                  : { placeholder: field.placeholder })}
                onChange={(event) => edit(key, event.currentTarget.value)}
              />
            )}
          </Field>
        );
      })}
      {error ? <FormMessage tone="error">{error}</FormMessage> : null}
      <div {...stylex.props(styles.dialogActions)}>
        <Button variant="secondary" type="submit" disabled={busy}>
          {submitLabel}
        </Button>
        <Button variant="secondary" type="button" disabled={busy} onClick={onCancel}>
          {t('settings.plugins.cancel')}
        </Button>
      </div>
    </form>
  );
}

export function WorkflowApproval({
  entry,
  machineName,
}: {
  entry: ClientCatalogInstallation;
  machineName?: string;
}) {
  const { t } = useTranslation();
  const owner = useWorkspaceClientPlugins();
  const { projects } = useVisibleLocalProjects({ workspaceId: entry.workspaceId as WorkspaceId });
  const [id, setId] = useState(''),
    [message, status] = useState(''),
    [busy, setBusy] = useState(false);
  const [role, setRole] = useState(''),
    [op, setOp] = useState<DeclaredWorkflowGrant['allowed_ops'][number]>(
      entry.dev.manifest.permissions?.includes('sessions.write')
        ? 'sessions.create'
        : 'sessions.respondInteraction'
    );
  const available = [...projects.values()].filter((p) => p.machine.id === entry.machineId);
  const change = async (action: 'grant' | 'revoke') => {
    if (
      !entry.workflowApproval ||
      !entry.workflowBinding ||
      !owner
        ?.installations()
        .some((i) => i.workflowApproval && i.workflowBinding === entry.workflowBinding) ||
      (action === 'grant' &&
        (!role || (id !== '*' && !available.some((p) => p.project.id === id)))) ||
      pluginSafeMode()
    )
      return;
    setBusy(true);
    try {
      await entry.workflowApproval(id, action, role === '*' || !role ? '*' : [role], [op]);
      status(
        action === 'grant'
          ? t('settings.plugins.workflowGranted')
          : t('settings.plugins.workflowRevoked')
      );
    } catch {
      status(t('settings.plugins.workflowFailed'));
    } finally {
      setBusy(false);
    }
  };
  const locked = busy || pluginSafeMode();
  const operationItems = (
    [
      'sessions.create',
      'sessions.send',
      'sessions.respondInteraction',
      'sessions.requestStop',
      'sessions.requestArchive',
      'sessionFork',
    ] as const
  )
    .filter((candidate) =>
      entry.dev.manifest.permissions?.includes(
        candidate === 'sessions.respondInteraction' ? 'sessions.approve' : 'sessions.write'
      )
    )
    .map((candidate) => ({ value: candidate, label: candidate }));
  const roleItems = [
    { value: '', label: t('settings.plugins.workflowSelectRole') },
    { value: '*', label: t('settings.plugins.workflowAllRoles') },
    ...(entry.dev.manifest.agentRoles ?? []).map((item) => ({
      value: `plugin:${entry.pluginId}:${item.id}`,
      label: item.name,
    })),
  ];
  const projectItems = [
    { value: '', label: t('settings.plugins.workflowSelect') },
    { value: '*', label: t('settings.plugins.workflowAllProjects') },
    ...available.map(({ project }) => ({
      value: project.id,
      label: `${project.name} (${project.id})`,
    })),
  ];
  const grantable = Boolean(role) && (id === '*' || available.some((p) => p.project.id === id));
  const labelId = (part: string) => `plugin-workflow-${entry.pluginId}-${part}`;

  return (
    <CompactSection
      boxed
      title={t('settings.plugins.workflowTitle')}
      description={t('settings.plugins.workflowScope', {
        plugin: entry.pluginId,
        machine: machineName ?? entry.machineId,
      })}
    >
      {entry.declaredGrant ? (
        <p {...stylex.props(settingsSurface.cardNote)}>
          Active: {entry.declaredGrant.allowed_ops.join(', ')} · Projects:{' '}
          {JSON.stringify(entry.declaredGrant.allowed_project_ids)} · Roles:{' '}
          {JSON.stringify(entry.declaredGrant.allowed_role_ids)}
        </p>
      ) : null}
      <CompactRow label={t('settings.plugins.workflowOperation')} labelId={labelId('operation')}>
        <Select.Root
          items={operationItems}
          value={op}
          disabled={locked}
          onValueChange={(next) => {
            if (next) setOp(next as typeof op);
          }}
        >
          <Select.Trigger aria-labelledby={labelId('operation')}>
            <Select.Value />
          </Select.Trigger>
          <Select.Content>
            {operationItems.map((item) => (
              <Select.Item key={item.value} value={item.value}>
                {item.label}
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Root>
      </CompactRow>
      <CompactRow label={t('settings.plugins.workflowRole')} labelId={labelId('role')}>
        <Select.Root
          items={roleItems}
          value={role}
          disabled={locked}
          onValueChange={(next) => setRole(next ?? '')}
        >
          <Select.Trigger aria-labelledby={labelId('role')}>
            <Select.Value />
          </Select.Trigger>
          <Select.Content>
            {roleItems.map((item) => (
              <Select.Item key={item.value} value={item.value}>
                {item.label}
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Root>
      </CompactRow>
      <CompactRow label={t('settings.plugins.workflowProject')} labelId={labelId('project')}>
        <Select.Root
          items={projectItems}
          value={id}
          disabled={locked}
          onValueChange={(next) => {
            setId(next ?? '');
            status('');
          }}
        >
          <Select.Trigger aria-labelledby={labelId('project')}>
            <Select.Value />
          </Select.Trigger>
          <Select.Content>
            {projectItems.map((item) => (
              <Select.Item key={item.value} value={item.value}>
                {item.label}
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Root>
      </CompactRow>
      <div {...stylex.props(styles.workflowActions)}>
        <p role="status" {...stylex.props(styles.metaLine, styles.workflowStatus)}>
          {message}
        </p>
        <Button
          size="small"
          variant="primary"
          disabled={locked || !grantable}
          onClick={() => void change('grant')}
        >
          {t('settings.plugins.workflowGrant')}
        </Button>
        <Button
          size="small"
          variant="secondary"
          disabled={locked || !entry.declaredGrant}
          onClick={() => void change('revoke')}
        >
          {t('settings.plugins.workflowRevoke')}
        </Button>
      </div>
    </CompactSection>
  );
}

function ExtensionThemeRow({
  entry,
  theme,
}: {
  entry: ClientCatalogInstallation;
  theme: NonNullable<PluginManifest['themes']>[number];
}) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const active = useSyncExternalStore(
    subscribePluginPalette,
    () => isPluginThemeActive(entry, theme.id),
    () => false
  );
  return (
    <CompactRow
      label={theme.label}
      helper={
        failed ? (
          <span role="alert" {...stylex.props(styles.alertText)}>
            {t('settings.plugins.themeUnavailable')}
          </span>
        ) : (
          t('settings.plugins.themeWindowHelp')
        )
      }
    >
      <Switch
        checked={active}
        disabled={pluginSafeMode()}
        aria-label={theme.label}
        onCheckedChange={(next) => {
          try {
            if (!next) deactivatePluginTheme(entry, theme.id);
            else activatePluginTheme(entry, theme.id);
            setFailed(false);
          } catch {
            setFailed(true);
          }
        }}
      />
    </CompactRow>
  );
}

function PluginAppTile({
  manifest,
  enabled,
  large = false,
}: {
  manifest: PluginManifest;
  enabled: boolean;
  large?: boolean;
}) {
  const iconSize = large ? 20 : 18;
  const iconStroke = large ? 2 : 1.75;
  const archetype = (() => {
    if (manifest.id === 'inline-attachments') {
      return {
        tone: styles.appTileAccent,
        icon: (
          <Paperclip
            size={iconSize}
            strokeWidth={iconStroke}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
      };
    }
    if (manifest.id === 'worktrees') {
      return {
        tone: styles.appTileEmerald,
        icon: (
          <GitBranch
            size={iconSize}
            strokeWidth={iconStroke}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
      };
    }
    if (manifest.themes?.length) {
      return {
        tone: styles.appTileAccent,
        icon: (
          <Palette
            size={iconSize}
            strokeWidth={iconStroke}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
      };
    }
    if (manifest.machine) {
      return {
        tone: styles.appTileAmber,
        icon: (
          <Cpu size={iconSize} strokeWidth={iconStroke} absoluteStrokeWidth aria-hidden="true" />
        ),
      };
    }
    return {
      tone: styles.appTileAccent,
      icon: (
        <Blocks size={iconSize} strokeWidth={iconStroke} absoluteStrokeWidth aria-hidden="true" />
      ),
    };
  })();

  return (
    <span
      aria-hidden="true"
      {...stylex.props(
        styles.appTile,
        large && styles.appTileLarge,
        enabled ? archetype.tone : styles.appTileMuted
      )}
    >
      {archetype.icon}
    </span>
  );
}

function PluginStagePill({ stage }: { stage?: PluginStage }) {
  const { t } = useTranslation();
  if (!stage || stage === 'stable') return null;
  const label =
    stage === 'experimental'
      ? t('settings.plugins.stage.experimental', 'Experimental')
      : stage === 'beta'
        ? t('settings.plugins.stage.beta', 'Beta')
        : t('settings.plugins.stage.internal', 'Internal');
  return (
    <span
      {...stylex.props(
        styles.stagePill,
        stage === 'experimental' && styles.stageExperimental,
        stage === 'beta' && styles.stageBeta,
        stage === 'internal' && styles.stageInternal
      )}
    >
      {label}
    </span>
  );
}

function PluginAuthorMeta({
  author,
  interactiveLink = false,
}: {
  author: ReturnType<typeof normalizePluginAuthor>;
  interactiveLink?: boolean;
}) {
  const { t } = useTranslation();
  if (!author) return null;
  const content = author.official ? (
    <span {...stylex.props(styles.authorInline)}>
      <BadgeCheck
        size={12}
        strokeWidth={1.75}
        absoluteStrokeWidth
        aria-hidden="true"
        {...stylex.props(styles.officialCheck)}
      />
      <span>{author.name}</span>
    </span>
  ) : (
    <span {...stylex.props(styles.authorInline)}>
      {t('settings.plugins.byAuthor', 'by {{author}}', { author: author.name })}
    </span>
  );

  if (interactiveLink && author.url) {
    return (
      <button
        type="button"
        {...stylex.props(styles.authorLinkButton)}
        onClick={() => openExternalUrl(author.url!)}
      >
        {content}
        <ArrowUpRight size={12} strokeWidth={1.75} absoluteStrokeWidth aria-hidden="true" />
      </button>
    );
  }
  return content;
}

function useLocalizedPluginDescription(manifest: PluginManifest): string | undefined {
  const { t } = useTranslation();
  if (manifest.id === 'inline-attachments') {
    return t(
      'extensions.inlineAttachments.description',
      manifest.description ??
        'Position attached images and files inline inside composer paragraphs and interleave them at those positions for the agent.'
    );
  }
  if (manifest.id === 'worktrees') {
    return t(
      'extensions.worktrees.cardDescription',
      manifest.description ??
        'Inspect and manage Git worktrees attached to visible Sessions across your projects.'
    );
  }
  if (manifest.id === 'aqua') {
    return t(
      'extensions.aqua.cardDescription',
      manifest.description ??
        'Classic macOS Aqua light appearance preview adapted for the current window.'
    );
  }
  if (manifest.id === 'instabox') {
    return t(
      'extensions.instabox.cardDescription',
      'Create, wake, and manage InstaBox cloud sandboxes for running Lody Sessions.'
    );
  }
  if (manifest.id === 'pulse') {
    return t(
      'extensions.pulse.description',
      manifest.description ??
        'Local execution trace waterfalls, live delegation fleet view, and weekly setup diagnostics.'
    );
  }
  return manifest.description;
}

function formatCapabilitySummary(
  manifest: PluginManifest,
  t: ReturnType<typeof useTranslation>['t']
): string {
  if (manifest.themes?.length) return t('settings.plugins.capTheme', 'Theme');
  const caps = pluginCapabilities(manifest);
  if (caps.length === 0) return t('settings.plugins.client');
  return caps
    .map((cap) => {
      const label = (
        {
          client: 'client',
          machine: 'machine',
          mcpServers: 'mcp',
          acpProviders: 'acp',
          secrets: 'secrets',
        } as Record<string, string>
      )[cap];
      return label ? t(`settings.plugins.${label}`) : cap;
    })
    .join(' · ');
}

type InspectionOverride = {
  baseline: ClientCatalogInstallation['inspection'];
  current: NonNullable<ClientCatalogInstallation['inspection']>;
};

type ResolvedPluginRow = {
  entry: ClientCatalogInstallation;
  /** `entry.dev.manifest`, with built-in text in the product language. */
  manifest: ClientCatalogInstallation['dev']['manifest'];
  entryKey: string;
  selectionId: string;
  activeInspection?: PluginInspection;
  phase?: PluginLifecyclePhase;
  canControlMachine: boolean;
  machineName?: string;
  machineVisible: boolean;
  performMachine: (
    action: InspectorAction,
    changes?: Record<string, Value>,
    projectId?: string
  ) => Promise<void>;
};

function PluginCatalogCard({
  row,
  onOpenDetail,
  onToggleHost,
  toggleBusy,
}: {
  row: ResolvedPluginRow;
  onOpenDetail: (initialForm?: 'enable' | 'configure') => void;
  onToggleHost: (nextChecked: boolean) => void;
  toggleBusy: boolean;
}) {
  const { t } = useTranslation();
  const { entry, manifest, activeInspection, phase, canControlMachine } = row;
  const author = normalizePluginAuthor(manifest.author);
  const description = useLocalizedPluginDescription(manifest);
  const hasCustomSettings = useHasPluginInstallationSettings(entry);
  const isWorkspaceClient = entry.sourceKey === 'workspace';
  const isEnabled = isWorkspaceClient
    ? entry.enabled
    : phase === 'running' || phase === 'starting' || (!phase && entry.enabled);
  const isFailedPhase =
    phase === 'start_failed' || phase === 'cleanup_failed' || phase === 'faulted';
  const isTransitionPhase =
    phase === 'starting' ||
    phase === 'draining' ||
    phase === 'closing' ||
    phase === 'pending_configuration';

  const switchDisabled =
    pluginSafeMode() ||
    toggleBusy ||
    (!isWorkspaceClient &&
      (!canControlMachine ||
        activeInspection?.restartBlocker?.code === 'pending_work' ||
        activeInspection?.restartBlocker?.code === 'closing' ||
        activeInspection?.restartBlocker?.code === 'retired_cleanup_failed'));

  const capSummary = formatCapabilitySummary(manifest, t);
  const hasSettingsAffordance =
    hasCustomSettings ||
    Boolean(manifest.themes?.length) ||
    Boolean(activeInspection) ||
    Boolean(entry.workflowApproval);

  return (
    <article
      data-plugin-card={entry.pluginId}
      data-plugin-enabled={isEnabled ? 'true' : 'false'}
      {...stylex.props(styles.pluginCard)}
    >
      <button type="button" onClick={() => onOpenDetail()} {...stylex.props(styles.pluginCardMain)}>
        <PluginAppTile manifest={manifest} enabled={isEnabled} />
        <div {...stylex.props(styles.cardBody)}>
          <div {...stylex.props(styles.cardTitleRow)}>
            <span {...stylex.props(styles.cardTitle, !isEnabled && styles.cardTitleMuted)}>
              {manifest.title}
            </span>
            <PluginStagePill stage={manifest.stage} />
            {!isWorkspaceClient && (isFailedPhase || isTransitionPhase) && phase ? (
              <span
                role="status"
                {...stylex.props(
                  styles.phaseBadge,
                  isTransitionPhase && styles.phaseInProgress,
                  isFailedPhase && styles.phaseFailed
                )}
              >
                <span aria-hidden="true" {...stylex.props(styles.phaseDot)} />
                {phase === 'pending_configuration'
                  ? t('settings.plugins.phase.pendingConfiguration')
                  : phase === 'starting'
                    ? t('settings.plugins.phase.starting')
                    : phase === 'draining'
                      ? t('settings.plugins.phase.draining')
                      : phase === 'closing'
                        ? t('settings.plugins.phase.closing')
                        : phase === 'start_failed'
                          ? t('settings.plugins.phase.startFailed')
                          : phase === 'cleanup_failed'
                            ? t('settings.plugins.phase.cleanupFailed')
                            : t('settings.plugins.phase.faulted')}
              </span>
            ) : null}
          </div>

          {description ? <p {...stylex.props(styles.cardDescription)}>{description}</p> : null}

          <div {...stylex.props(styles.cardMetaRow)}>
            {author ? (
              <>
                <PluginAuthorMeta author={author} />
                <span aria-hidden="true" {...stylex.props(styles.metaDot)}>
                  ·
                </span>
              </>
            ) : null}
            <span {...stylex.props(styles.tabularVersion)}>v{manifest.version}</span>
            <span aria-hidden="true" {...stylex.props(styles.metaDot)}>
              ·
            </span>
            <span>{capSummary}</span>
          </div>
        </div>
      </button>

      <div {...stylex.props(styles.cardActions)}>
        {hasSettingsAffordance ? (
          <Button
            type="button"
            variant="ghost"
            size="small"
            icon
            aria-label={t('settings.plugins.openPreferencesFor', 'Configure {{title}}', {
              title: manifest.title,
            })}
            onClick={() => onOpenDetail()}
          >
            <SlidersHorizontal
              strokeWidth={1.75}
              absoluteStrokeWidth
              aria-hidden="true"
              {...stylex.props(styles.configureIcon)}
            />
          </Button>
        ) : null}
        <Switch
          data-plugin-host-switch={entry.pluginId}
          checked={isEnabled}
          disabled={switchDisabled}
          aria-label={t('settings.plugins.togglePlugin', 'Enable {{title}}', {
            title: manifest.title,
          })}
          onCheckedChange={onToggleHost}
        />
      </div>
    </article>
  );
}

function MachinePluginInspectorSection({
  activeInspection,
  machineId,
  machineName,
  machineVisible,
  initialForm,
  canControlMachine,
  performMachine,
}: {
  activeInspection: PluginInspection;
  machineId: string;
  machineName?: string;
  machineVisible: boolean;
  initialForm?: 'enable' | 'configure';
  canControlMachine: boolean;
  performMachine: ResolvedPluginRow['performMachine'];
}) {
  const { projects } = useVisibleLocalProjects();
  const machineProjects = useMemo(
    () =>
      [...projects.values()]
        .filter((project) => project.machineId === machineId)
        .map(({ project }) => ({ id: project.id, name: project.name })),
    [machineId, projects]
  );
  return (
    <PluginInspector
      hideHeader
      initialForm={initialForm}
      inspection={activeInspection}
      projects={machineProjects}
      canControl={canControlMachine}
      machineId={machineId as MachineId}
      machineName={machineName}
      machineVisible={machineVisible}
      perform={performMachine}
    />
  );
}

function PluginDetailBody({
  row,
  page,
  initialForm,
  inDialog = false,
  onToggleHost,
  toggleBusy,
}: {
  row: ResolvedPluginRow;
  page?: string;
  initialForm?: 'enable' | 'configure';
  inDialog?: boolean;
  onToggleHost: (nextChecked: boolean) => void;
  toggleBusy: boolean;
}) {
  const { t } = useTranslation();
  const { entry, manifest, activeInspection, phase, canControlMachine, performMachine } = row;
  const author = normalizePluginAuthor(manifest.author);
  const description = useLocalizedPluginDescription(manifest);
  const isWorkspaceClient = entry.sourceKey === 'workspace';
  const isEnabled = isWorkspaceClient
    ? entry.enabled
    : phase === 'running' || phase === 'starting' || (!phase && entry.enabled);
  const switchDisabled =
    pluginSafeMode() ||
    toggleBusy ||
    (!isWorkspaceClient &&
      (!canControlMachine ||
        activeInspection?.restartBlocker?.code === 'pending_work' ||
        activeInspection?.restartBlocker?.code === 'closing' ||
        activeInspection?.restartBlocker?.code === 'retired_cleanup_failed'));

  const heroContent = (
    <div {...stylex.props(styles.detailHero)}>
      <PluginAppTile manifest={manifest} enabled={isEnabled} large />
      <div {...stylex.props(styles.detailHeroBody)}>
        <div {...stylex.props(styles.cardTitleRow)}>
          {inDialog ? (
            <Dialog.Title>
              <span {...stylex.props(styles.cardTitleRow)}>
                <span>{manifest.title}</span>
                <PluginStagePill stage={manifest.stage} />
              </span>
            </Dialog.Title>
          ) : (
            <>
              <span {...stylex.props(styles.cardTitle)}>{manifest.title}</span>
              <PluginStagePill stage={manifest.stage} />
            </>
          )}
        </div>
        <div {...stylex.props(styles.cardMetaRow)}>
          {author ? (
            <>
              <PluginAuthorMeta author={author} interactiveLink />
              <span aria-hidden="true" {...stylex.props(styles.metaDot)}>
                ·
              </span>
            </>
          ) : null}
          <span {...stylex.props(styles.tabularVersion)}>v{manifest.version}</span>
          <span aria-hidden="true" {...stylex.props(styles.metaDot)}>
            ·
          </span>
          <span>{formatCapabilitySummary(manifest, t)}</span>
        </div>
      </div>
    </div>
  );

  const bodyContent = (
    <>
      {description ? <p {...stylex.props(styles.detailDescription)}>{description}</p> : null}

      <div {...stylex.props(styles.hostToggleBar)}>
        <div {...stylex.props(styles.hostToggleText)}>
          <p {...stylex.props(styles.hostToggleTitle)}>
            {isWorkspaceClient
              ? t('settings.plugins.hostToggleTitle', 'Enabled in workspace')
              : t('settings.plugins.hostMachineToggleTitle', 'Enabled on machine')}
          </p>
          <p {...stylex.props(styles.hostToggleHint)}>
            {isWorkspaceClient
              ? t(
                  'settings.plugins.hostToggleHint',
                  'Turning this off immediately unloads the extension and restores default host behavior.'
                )
              : t(
                  'settings.plugins.hostMachineToggleHint',
                  'Controls whether this workflow extension runs on the target machine.'
                )}
          </p>
        </div>
        <Switch
          data-plugin-detail-host-switch={entry.pluginId}
          checked={isEnabled}
          disabled={switchDisabled}
          aria-label={t('settings.plugins.togglePlugin', 'Enable {{title}}', {
            title: manifest.title,
          })}
          onCheckedChange={onToggleHost}
        />
      </div>

      {isWorkspaceClient && !entry.enabled ? (
        <div {...stylex.props(styles.disabledNoticeBox)}>
          {t(
            'settings.plugins.disabledNotice',
            'This extension is currently turned off. Enable it above to activate its features and configure preferences.'
          )}
        </div>
      ) : null}

      {entry.enabled && isWorkspaceClient && manifest.themes && manifest.themes.length > 0 ? (
        <CompactSection boxed title={t('settings.plugins.themesHeading', 'Themes')}>
          {manifest.themes.map((theme) => (
            <ExtensionThemeRow key={theme.id} entry={entry} theme={theme} />
          ))}
        </CompactSection>
      ) : null}

      {entry.enabled ? (
        <PluginInstallationSettings entry={entry} page={page} hideSingleTitle={inDialog} />
      ) : null}

      {entry.workflowApproval ? (
        <WorkflowApproval entry={entry} machineName={row.machineName} />
      ) : null}

      {activeInspection ? (
        <MachinePluginInspectorSection
          activeInspection={activeInspection}
          machineId={entry.dev.machineId}
          machineName={row.machineName}
          machineVisible={row.machineVisible}
          initialForm={initialForm}
          canControlMachine={canControlMachine}
          performMachine={performMachine}
        />
      ) : null}
    </>
  );

  if (inDialog) {
    return (
      <div {...stylex.props(styles.detailDialogShell)}>
        <Dialog.Header>{heroContent}</Dialog.Header>
        <div {...stylex.props(styles.detailDialogBody)}>{bodyContent}</div>
      </div>
    );
  }

  return (
    <div {...stylex.props(styles.detailDialogShell)}>
      {heroContent}
      {bodyContent}
    </div>
  );
}

type PluginsSettingsProps = { pluginId?: string; page?: string; machineId?: string };
export function PluginsSettings(props: PluginsSettingsProps = {}) {
  const owner = useWorkspaceClientPlugins();
  if (!owner) return null;
  return <WorkspacePluginsSettings {...props} owner={owner} />;
}

function WorkspacePluginsSettings({
  pluginId,
  page,
  machineId,
  owner,
}: PluginsSettingsProps & { owner: NonNullable<ReturnType<typeof useWorkspaceClientPlugins>> }) {
  const { t } = useTranslation();
  const settingsPane = useSettingsPane();
  const [overrides, setOverrides] = useState<Record<string, InspectionOverride>>({});
  const { machines } = useVisibleMachineMetas({
    includeMachineFlock: false,
    syncMachineFlock: false,
  });
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [filterMode, setFilterMode] = useState<'all' | 'enabled'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedPlugin, setSelectedPlugin] = useState<{
    selectionId: string;
    initialForm?: 'enable' | 'configure';
  } | null>(null);

  const catalogRevision = useSyncExternalStore(owner.subscribe, owner.snapshot, owner.snapshot);
  const diagRevision = useSyncExternalStore(
    clientDiagnostics.subscribe,
    clientDiagnostics.snapshot,
    clientDiagnostics.snapshot
  );

  const rows = useMemo<ResolvedPluginRow[]>(() => {
    void catalogRevision;
    void diagRevision;
    return owner
      .installations()
      .filter(
        (entry) =>
          (!pluginId || entry.pluginId === pluginId) &&
          (!machineId || entry.machineId === machineId)
      )
      .map((entry) => {
        const entryKey = JSON.stringify([entry.sourceKey, entry.pluginId, entry.digest]);
        const selectionId = JSON.stringify([entry.sourceKey, entry.pluginId]);
        const stored = overrides[entryKey];
        const rawInspection =
          stored && stored.baseline === entry.inspection ? stored.current : entry.inspection;
        const clientDiagLines = clientDiagnostics.read(entry);
        const manifest = localizeBuiltinClientManifest(entry, t);
        const activeInspection: PluginInspection | undefined = rawInspection
          ? {
              ...rawInspection,
              diagnostics: [...new Set([...rawInspection.diagnostics, ...clientDiagLines])],
              projectValues: entry.projectValues ?? rawInspection.projectValues,
              clientDigest: entry.digest || undefined,
              manifest,
            }
          : undefined;
        const phase = activeInspection ? resolvePhase(activeInspection) : undefined;
        const canControlMachine = Boolean(entry.control && entry.dev.owner);
        const performMachine: ResolvedPluginRow['performMachine'] = async (
          action,
          changes,
          projectId
        ) => {
          if (!entry.control || !owner.installations().includes(entry) || !entry.dev.owner)
            throw Error('Extension control unavailable');
          try {
            const next = await entry.control(action, changes, projectId);
            setOverrides((prev) => ({
              ...prev,
              [entryKey]: { baseline: entry.inspection, current: next },
            }));
          } catch (err) {
            if (action !== 'inspect') {
              const refreshed = await entry.control('inspect').catch(() => undefined);
              if (refreshed) {
                setOverrides((prev) => ({
                  ...prev,
                  [entryKey]: { baseline: entry.inspection, current: refreshed },
                }));
              }
            }
            throw err;
          }
        };
        return {
          entry,
          manifest,
          entryKey,
          selectionId,
          activeInspection,
          phase,
          canControlMachine,
          machineName: machines.get(entry.machineId as MachineId)?.name,
          machineVisible: machines.has(entry.machineId as MachineId),
          performMachine,
        };
      });
  }, [catalogRevision, diagRevision, machineId, machines, overrides, owner, pluginId, t]);

  const handleHostToggle = (row: ResolvedPluginRow, nextChecked: boolean) => {
    const { entry, activeInspection, selectionId, performMachine } = row;
    if (entry.sourceKey === 'workspace') {
      setBusyIds((prev) => ({ ...prev, [selectionId]: true }));
      void owner
        .setClientPluginEnabled(entry.pluginId, nextChecked)
        .finally(() => setBusyIds((prev) => ({ ...prev, [selectionId]: false })));
      return;
    }
    if (nextChecked && activeInspection) {
      const configured = activeInspection.configured;
      const missingRequired = Object.entries(entry.dev.manifest.config ?? {}).some(
        ([k, f]) => f.required && !configured.includes(k)
      );
      if (entry.dev.manifest.onboarding || missingRequired) {
        setSelectedPlugin({ selectionId, initialForm: 'enable' });
        return;
      }
    }
    setBusyIds((prev) => ({ ...prev, [selectionId]: true }));
    void performMachine(nextChecked ? 'enable' : 'disable')
      .catch(() => {
        setSelectedPlugin({ selectionId });
      })
      .finally(() => setBusyIds((prev) => ({ ...prev, [selectionId]: false })));
  };

  if (pluginId) {
    return (
      <div {...stylex.props(styles.pageStack)}>
        {rows.map((row) => (
          <PluginDetailBody
            key={row.selectionId}
            row={row}
            page={page}
            onToggleHost={(next) => handleHostToggle(row, next)}
            toggleBusy={Boolean(busyIds[row.selectionId])}
          />
        ))}
      </div>
    );
  }

  if (rows.length === 0 && machineId) {
    return null;
  }

  const isRowEnabled = (row: ResolvedPluginRow) =>
    row.entry.sourceKey === 'workspace'
      ? row.entry.enabled
      : row.phase === 'running' || row.phase === 'starting' || (!row.phase && row.entry.enabled);

  const enabledCount = rows.filter(isRowEnabled).length;
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleRows = rows.filter((row) => {
    if (filterMode === 'enabled' && !isRowEnabled(row)) return false;
    if (!normalizedQuery) return true;
    const manifest = row.manifest;
    const author = normalizePluginAuthor(manifest.author);
    const haystack = [
      manifest.id,
      manifest.title,
      manifest.description ?? '',
      manifest.stage ?? '',
      author?.name ?? '',
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(normalizedQuery);
  });

  const clientRows = visibleRows.filter((row) => row.entry.sourceKey === 'workspace');
  const machineRows = visibleRows.filter((row) => row.entry.sourceKey !== 'workspace');
  const activeModalRow = selectedPlugin
    ? rows.find((row) => row.selectionId === selectedPlugin.selectionId)
    : undefined;

  return (
    <div {...stylex.props(styles.pageStack)}>
      {!machineId ? (
        <SettingsPageLead>
          {t(
            'settings.plugins.lead',
            'Manage internal extensions, personal dogfood plugins, and machine workflow integrations.'
          )}
        </SettingsPageLead>
      ) : null}

      {rows.length > 1 ? (
        <div {...stylex.props(styles.toolbar)}>
          <div
            role="group"
            aria-label={t('settings.plugins.filterLabel', 'Filter extensions')}
            {...stylex.props(styles.filterPills)}
          >
            <button
              type="button"
              aria-pressed={filterMode === 'all'}
              onClick={() => setFilterMode('all')}
              {...stylex.props(styles.filterPill, filterMode === 'all' && styles.filterPillActive)}
            >
              <span>{t('settings.plugins.filterAll', 'All')}</span>
              <span {...stylex.props(styles.filterCount)}>{rows.length}</span>
            </button>
            <button
              type="button"
              aria-pressed={filterMode === 'enabled'}
              onClick={() => setFilterMode('enabled')}
              {...stylex.props(
                styles.filterPill,
                filterMode === 'enabled' && styles.filterPillActive
              )}
            >
              <span>{t('settings.plugins.filterEnabled', 'Enabled')}</span>
              <span {...stylex.props(styles.filterCount)}>{enabledCount}</span>
            </button>
          </div>

          <div {...stylex.props(styles.searchBox)}>
            <Search
              strokeWidth={1.75}
              absoluteStrokeWidth
              aria-hidden="true"
              {...stylex.props(styles.searchIcon)}
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.currentTarget.value)}
              placeholder={t('settings.plugins.searchPlaceholder', 'Search plugins…')}
              aria-label={t('settings.plugins.searchPlaceholder', 'Search plugins…')}
              {...stylex.props(styles.searchInput)}
            />
            {searchQuery ? (
              <button
                type="button"
                aria-label={t('common.clear', 'Clear')}
                onClick={() => setSearchQuery('')}
                {...stylex.props(styles.searchClear)}
              >
                <X size={13} strokeWidth={1.75} absoluteStrokeWidth aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {visibleRows.length === 0 ? (
        <div {...stylex.props(styles.emptyFilterCard)}>
          {t('settings.plugins.noMatchingPlugins', 'No plugins match the current filter.')}
        </div>
      ) : (
        <>
          {clientRows.length > 0 ? (
            <section {...stylex.props(styles.sectionBlock)}>
              {machineRows.length > 0 ? (
                <div {...stylex.props(styles.sectionHeadingRow)}>
                  <h3 {...stylex.props(styles.sectionHeadingTitle)}>
                    {t('settings.plugins.clientSectionTitle', 'Workspace Extensions')}
                  </h3>
                </div>
              ) : null}
              <div {...stylex.props(styles.cardStack)}>
                {clientRows.map((row) => (
                  <PluginCatalogCard
                    key={row.selectionId}
                    row={row}
                    toggleBusy={Boolean(busyIds[row.selectionId])}
                    onOpenDetail={(initialForm) =>
                      setSelectedPlugin({ selectionId: row.selectionId, initialForm })
                    }
                    onToggleHost={(next) => handleHostToggle(row, next)}
                  />
                ))}
              </div>
            </section>
          ) : null}

          {machineRows.length > 0 ? (
            <section {...stylex.props(styles.sectionBlock)}>
              {clientRows.length > 0 ? (
                <div {...stylex.props(styles.sectionHeadingRow)}>
                  <h3 {...stylex.props(styles.sectionHeadingTitle)}>
                    {t('settings.plugins.machineSectionTitle', 'Machine Workflows')}
                  </h3>
                </div>
              ) : null}
              <div {...stylex.props(styles.cardStack)}>
                {machineRows.map((row) => (
                  <PluginCatalogCard
                    key={row.selectionId}
                    row={row}
                    toggleBusy={Boolean(busyIds[row.selectionId])}
                    onOpenDetail={(initialForm) =>
                      setSelectedPlugin({ selectionId: row.selectionId, initialForm })
                    }
                    onToggleHost={(next) => handleHostToggle(row, next)}
                  />
                ))}
              </div>
            </section>
          ) : null}
        </>
      )}

      {!machineId ? <WorkflowSharingSetting /> : null}

      <Dialog.Root
        open={activeModalRow !== undefined}
        onOpenChange={(open) => {
          if (!open) setSelectedPlugin(null);
        }}
      >
        <Dialog.Content
          width={SETTINGS_EDITOR_DIALOG_WIDTH}
          centerOn={settingsPane ?? undefined}
          xstyle={settingsEditorDialogStyles.panel}
        >
          {activeModalRow ? (
            <PluginDetailBody
              inDialog
              row={activeModalRow}
              page={page}
              initialForm={selectedPlugin?.initialForm}
              onToggleHost={(next) => handleHostToggle(activeModalRow, next)}
              toggleBusy={Boolean(busyIds[activeModalRow.selectionId])}
            />
          ) : null}
        </Dialog.Content>
      </Dialog.Root>
    </div>
  );
}

export function MachinePluginSettings({ machineId }: { machineId: string }) {
  return <PluginsSettings machineId={machineId} />;
}
