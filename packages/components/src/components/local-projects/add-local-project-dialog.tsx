import { useCallback, useLayoutEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Loader2, Lock, MonitorSmartphone } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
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
import { withClassName } from '@/lib/stylex';
import { Dialog } from '@/ui/dialog';
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from '@/ui/drawer';
import {
  canAddProjectsToPickerMachine,
  useRemoteDirectoryPicker,
  type RemoteDirectoryOps,
  type RemoteDirectoryPickerArgs,
  type RemoteDirectoryPickerMachine,
  type RemoteDirectoryPickerPhase,
} from './use-remote-directory-picker';
import { DirectoryStatusPanel } from './directory-status-panel';
import { formatLocalProjectMachineSubtitle } from './local-project-machine-options';
import { LocalAgentDisabledActions } from './local-agent-disabled-actions';
import { MobileAddLocalProjectFlow } from './mobile-add-local-project-flow';
import { RemoteFileExplorer } from './remote-file-explorer';
import { useSettingsPane } from '../settings/settings-page-header';

export type {
  RemoteDirectoryOpResult,
  RemoteDirectoryOps,
  RemoteDirectoryPickerMachine,
  RemoteDirectoryPickerMachineOwnership,
} from './use-remote-directory-picker';

/** Inside the panel a block is the region rung: a fill with no edge. */
const REGION = `color-mix(in oklab, transparent, ${colors.label} 3%)`;
const LIST_MAX_HEIGHT = 'min(52vh, 420px)';
const EXPLORER_WIDTH = '880px';

const styles = stylex.create({
  mobileSheet: { height: '92dvh', maxHeight: '92dvh' },
  srOnly: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    padding: 0,
    margin: '-1px',
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
    borderWidth: 0,
  },
  truncate: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  icon14: { flexShrink: 0, width: '14px', height: '14px' },
  icon16: { flexShrink: 0, width: '16px', height: '16px' },
  icon20: { flexShrink: 0, width: '20px', height: '20px' },
  iconFill: { width: '100%', height: '100%' },
  hint: { color: colors.tertiaryLabel },
  secondary: { color: colors.secondaryLabel },
  invisible: { visibility: 'hidden' },

  /** The explorer runs to the panel's edges, so each screen pads itself. */
  picker: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    gap: space[3],
    width: '100%',
    minWidth: 0,
    minHeight: 0,
    padding: space[6],
  },
  explorerPanel: { height: 'min(600px, 86dvh)', overflow: 'hidden' },
  /** Clears the panel's close cross, which sits in this row's end corner. */
  headerTitle: {
    margin: 0,
    paddingInlineEnd: '36px',
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    letterSpacing: text.headingTracking,
    fontWeight: 600,
    color: colors.label,
  },
  scroll: { maxHeight: LIST_MAX_HEIGHT, overflowY: 'auto' },
  machineStep: { display: 'flex', flexDirection: 'column', gap: space[2] },
  stepHint: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  list: {
    display: 'flex',
    flexDirection: 'column',
    margin: 0,
    padding: 0,
    listStyleType: 'none',
  },
  machineList: { gap: space[1.5] },
  /** A machine is an option inside the panel: a region fill, no card. */
  machineRow: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    width: '100%',
    margin: 0,
    paddingInline: space[3],
    paddingBlock: '10px',
    borderWidth: 0,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: {
      default: REGION,
      ':hover': `color-mix(in oklab, transparent, ${colors.label} 6%)`,
    },
    boxShadow: { default: 'none', ':focus-visible': `0 0 0 ${focus.ringWidth} ${colors.accent}` },
    outlineStyle: 'none',
    color: colors.label,
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  machineRowDisabled: {
    backgroundColor: { default: REGION, ':hover': REGION },
    opacity: control.disabledOpacity,
    cursor: 'not-allowed',
  },
  machineText: { display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 },
  machineName: { fontSize: text.bodySize, lineHeight: text.bodyLeading, fontWeight: 500 },
  machineMeta: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  machineStatus: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-end',
    gap: space[1],
    flexShrink: 0,
  },
  machineOnline: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.success,
  },
  machineOffline: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  ownerOnly: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
  },
  machineAgentActions: { paddingInline: space[3], paddingBlock: space[1.5] },

  /** A message is a tint and a mark, never a bordered box. */
  message: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[2],
    margin: 0,
    paddingInline: space[3],
    paddingBlock: space[2],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  messageWarning: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.warning} 10%)`,
    color: colors.label,
  },
  messageError: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.destructive} 10%)`,
    color: colors.destructive,
  },
  messageMark: { marginTop: '1px' },
  markWarning: { color: colors.warning },
});

/**
 * Desktop directory picker: choose a machine, then browse it in
 * `RemoteFileExplorer`. Mobile uses `MobileAddLocalProjectFlow`; both drive the
 * shared `useRemoteDirectoryPicker` controller.
 */
export function RemoteDirectoryPicker({
  onPhaseChange,
  ...props
}: RemoteDirectoryPickerArgs & {
  /** Reports which of the two screens shows, so the panel can size itself to it. */
  onPhaseChange?: (phase: RemoteDirectoryPickerPhase) => void;
}) {
  const { t } = useTranslation();
  const c = useRemoteDirectoryPicker(props);
  const { phase } = c;
  useLayoutEffect(() => onPhaseChange?.(phase), [onPhaseChange, phase]);

  if (phase === 'browse') {
    return (
      <RemoteFileExplorer
        controller={c}
        selectionOnly={props.selectionOnly}
        title={
          props.selectionOnly
            ? t('settings.projectGroups.selectFolders')
            : t('localProjects.add.title', 'Add a folder')
        }
      />
    );
  }

  return (
    <div {...stylex.props(styles.picker)}>
      <p {...stylex.props(styles.headerTitle, styles.truncate)}>
        {t('localProjects.add.pickMachine', 'Choose a machine')}
      </p>
      <MachineStep
        machines={c.machines}
        machinesLoading={c.machinesLoading}
        blockedMachine={c.blockedMachine}
        systemMachineId={props.systemPicker?.machineId ?? null}
        onSelect={c.selectMachine}
        onSelectWhenOnline={c.selectMachineWhenOnline}
      />
    </div>
  );
}

function MachineStep({
  machines,
  machinesLoading,
  blockedMachine,
  systemMachineId,
  onSelect,
  onSelectWhenOnline,
}: {
  machines: RemoteDirectoryPickerMachine[];
  machinesLoading: boolean;
  blockedMachine: RemoteDirectoryPickerMachine | null;
  /** This computer, whose row opens the operating system's folder dialog. */
  systemMachineId: RemoteDirectoryPickerMachine['id'] | null;
  onSelect: (machineId: RemoteDirectoryPickerMachine['id']) => void;
  onSelectWhenOnline: (machineId: RemoteDirectoryPickerMachine['id']) => void;
}) {
  const { t } = useTranslation();
  if (machinesLoading) {
    return (
      <DirectoryStatusPanel
        icon={Loader2}
        spinning
        title={t('workspace.machines.loadingVisibility', 'Loading machines')}
      />
    );
  }
  if (machines.length === 0) {
    return (
      <DirectoryStatusPanel
        icon={MonitorSmartphone}
        title={t('localProjects.add.noMachinesTitle', 'No machines available')}
        description={t(
          'localProjects.add.noMachinesDescription',
          'Connect a machine to this workspace with the Lody CLI to add local projects.'
        )}
      />
    );
  }
  return (
    // `scrollbar-pro` is the global sheet's scrollbar skin (pseudo-elements).
    <div {...withClassName(stylex.props(styles.machineStep, styles.scroll), 'scrollbar-pro')}>
      <p {...stylex.props(styles.stepHint)}>
        {t('localProjects.add.pickMachineHint', 'Pick where the folder lives.')}
      </p>
      {blockedMachine ? <MachineOwnerNotice machine={blockedMachine} /> : null}
      <ul {...stylex.props(styles.list, styles.machineList)}>
        {machines.map((machine) => {
          const canAddProjects = canAddProjectsToPickerMachine(machine);
          const unavailable = canAddProjects && !machine.online;
          return (
            <li key={machine.id}>
              <button
                type="button"
                disabled={unavailable}
                aria-disabled={unavailable}
                onClick={() => onSelect(machine.id)}
                {...stylex.props(styles.machineRow, unavailable && styles.machineRowDisabled)}
              >
                <MonitorSmartphone {...stylex.props(styles.icon20, styles.secondary)} />
                <span {...stylex.props(styles.machineText)}>
                  <span {...stylex.props(styles.machineName, styles.truncate)}>{machine.name}</span>
                  <span {...stylex.props(styles.machineMeta, styles.truncate)}>
                    {machine.id === systemMachineId
                      ? t('localProjects.add.thisComputer', 'This computer')
                      : formatLocalProjectMachineSubtitle(machine, t)}
                  </span>
                </span>
                <span {...stylex.props(styles.machineStatus)}>
                  <span
                    {...stylex.props(machine.online ? styles.machineOnline : styles.machineOffline)}
                  >
                    {machine.online
                      ? t('localProjects.add.online', 'Online')
                      : machine.localAgentOff
                        ? t('localAgent.disabled.title', 'Local agent is off')
                        : t('localProjects.add.offline', 'Offline')}
                  </span>
                  {!canAddProjects ? (
                    <span {...stylex.props(styles.ownerOnly)}>
                      {t('localProjects.add.ownerOnly', 'Owner only')}
                    </span>
                  ) : null}
                </span>
                {canAddProjects ? (
                  <ChevronRight
                    {...stylex.props(
                      styles.icon16,
                      styles.hint,
                      !machine.online && styles.invisible
                    )}
                    aria-hidden
                  />
                ) : (
                  <Lock {...stylex.props(styles.icon16, styles.hint)} aria-hidden />
                )}
              </button>
              {machine.localAgentOff ? (
                <div {...stylex.props(styles.machineAgentActions)}>
                  <LocalAgentDisabledActions onReady={() => onSelectWhenOnline(machine.id)} />
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function MachineOwnerNotice({ machine }: { machine: RemoteDirectoryPickerMachine }) {
  const { t } = useTranslation();
  const ownerName = machine.ownership.kind === 'teammate' ? machine.ownership.ownerName : null;
  return (
    <div role="alert" {...stylex.props(styles.message, styles.messageWarning)}>
      <Lock {...stylex.props(styles.icon14, styles.messageMark, styles.markWarning)} aria-hidden />
      <span>
        {ownerName
          ? t(
              'localProjects.add.ownerRequired',
              'This machine belongs to {{owner}}. Only {{owner}} can add a project from it.',
              { owner: ownerName }
            )
          : t(
              'localProjects.add.ownerRequiredUnknown',
              'This machine belongs to another workspace member. Only its owner can add a project from it.'
            )}
      </span>
    </div>
  );
}

export interface AddLocalProjectDialogProps {
  selectionOnly?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isMobile?: boolean;
  machines: RemoteDirectoryPickerMachine[];
  machinesLoading?: boolean;
  initialMachineId?: RemoteDirectoryPickerArgs['initialMachineId'];
  initialPath?: RemoteDirectoryPickerArgs['initialPath'];
  systemPicker?: RemoteDirectoryPickerArgs['systemPicker'];
  ops: RemoteDirectoryOps;
  onAdded: RemoteDirectoryPickerArgs['onAdded'];
  onLocateRegistered?: RemoteDirectoryPickerArgs['onLocateRegistered'];
}

/**
 * Shell that renders the directory picker as a centered Dialog.Root on desktop and a
 * full-height mobile flow inside a bottom Drawer on mobile.
 */
export function AddLocalProjectDialog({
  selectionOnly,
  open,
  onOpenChange,
  isMobile,
  machines,
  machinesLoading,
  initialMachineId,
  initialPath,
  systemPicker,
  ops,
  onAdded,
  onLocateRegistered,
}: AddLocalProjectDialogProps) {
  const { t } = useTranslation();
  const settingsPane = useSettingsPane();
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const [phase, setPhase] = useState<RemoteDirectoryPickerPhase>('machine');
  const a11yTitle = selectionOnly
    ? t('settings.projectGroups.selectFolders')
    : t('localProjects.add.title', 'Add a folder');
  const a11yDescription = t(
    'localProjects.add.dialogDescription',
    'Browse the machine and choose a folder to add as a local project.'
  );

  if (isMobile) {
    return (
      <Drawer open={open} onOpenChange={onOpenChange}>
        <DrawerContent
          // Full-height sheet anchored to the bottom. We deliberately do NOT
          // lift the whole sheet for the keyboard: the path/name inputs live near
          // the top (already above the keyboard), and each step decides what to
          // do with its footer — browse lets the keyboard cover it (and disables
          // Add), confirm lifts its action with `mb-[--native-keyboard-height]`.
          xstyle={styles.mobileSheet}
        >
          <DrawerTitle visuallyHidden>{a11yTitle}</DrawerTitle>
          <DrawerDescription visuallyHidden>{a11yDescription}</DrawerDescription>
          <MobileAddLocalProjectFlow
            machines={machines}
            machinesLoading={machinesLoading}
            initialMachineId={initialMachineId}
            initialPath={initialPath}
            ops={ops}
            onAdded={onAdded}
            onLocateRegistered={onLocateRegistered}
            onClose={close}
          />
        </DrawerContent>
      </Drawer>
    );
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content
        centerOn={settingsPane}
        padding="none"
        gap="none"
        width={phase === 'browse' ? EXPLORER_WIDTH : undefined}
        xstyle={phase === 'browse' && styles.explorerPanel}
      >
        <Dialog.Title {...stylex.props(styles.srOnly)}>{a11yTitle}</Dialog.Title>
        <Dialog.Description {...stylex.props(styles.srOnly)}>{a11yDescription}</Dialog.Description>
        <RemoteDirectoryPicker
          selectionOnly={selectionOnly}
          machines={machines}
          machinesLoading={machinesLoading}
          initialMachineId={initialMachineId}
          initialPath={initialPath}
          systemPicker={systemPicker}
          onPhaseChange={setPhase}
          ops={ops}
          onAdded={onAdded}
          onLocateRegistered={onLocateRegistered}
          onClose={close}
        />
      </Dialog.Content>
    </Dialog.Root>
  );
}
