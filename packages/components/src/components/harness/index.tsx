/*
 * Harness surface: the body of Settings → Lody Agent.
 *
 * It has three lives, chosen by state rather than by route:
 *   1. no device   → nothing else is possible yet; machines join from their
 *     own side (the CLI install or encrypted pairing command), never here
 *   2. paired      → the setup wizard, for the selected device
 *   3. configured  → pages, scoped to the selected device
 *
 * The settings pane owns the frame, the page title and the close affordance, so
 * this surface draws no chrome of its own: its navigation sits inside the pane,
 * under the pane's header, and the device switcher rides at the top of it.
 */
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { Check, ChevronsUpDown, Settings2 } from 'lucide-react';

import { SettingsPageActions } from '@/components/settings/settings-page-header';

import { useHarnessDevices } from './machines';
import { DeviceGlyph, NoticeBanner, StatusDot, spring } from './primitives';
import { parts } from './parts';
import { Settings, type HarnessPage, type HarnessStage } from './settings';
import { Setup, type SetupProps } from './setup';
import { SorbetBridge, useHarnessMachine, useSorbetState } from './sorbet';
import { useAtomValue } from 'jotai';
import { getAllAgentConfigAtom, getAllProviderSetupsAtom } from '@/atoms/agents';
import { deviceSetupStep, harness, isDeviceSetupDone, useHarness } from './store';
import { HarnessToastHost } from './toast';
import { shell } from './shell.styles';

export type { HarnessPage } from './settings';

export function Harness({
  onFinish,
  initialPage = 'providers',
}: Pick<SetupProps, 'onFinish'> & { initialPage?: HarnessPage } = {}) {
  return (
    <SorbetBridge>
      <HarnessSurface onFinish={onFinish} initialPage={initialPage} />
    </SorbetBridge>
  );
}

function HarnessSurface({
  onFinish,
  initialPage = 'providers',
}: Pick<SetupProps, 'onFinish'> & { initialPage?: HarnessPage } = {}) {
  const state = useHarness();
  const sorbetState = useSorbetState();
  const { devices, isLoading: devicesLoading } = useHarnessDevices();
  const [page, setPage] = useState<HarnessPage>(initialPage);
  const [setupOpen, setSetupOpen] = useState(false);

  const { machineId } = useHarnessMachine();
  const configs = useAtomValue(getAllAgentConfigAtom);
  const setups = useAtomValue(getAllProviderSetupsAtom);
  const configured = configs.some(
    (config) =>
      config.machineId === machineId &&
      config.cliType === 'builtin' &&
      config.agentType === 'sorbet'
  );
  const hasPendingSetup = setups.some(
    (setup) =>
      setup.machineId === machineId &&
      setup.config.cliType === 'builtin' &&
      setup.config.agentType === 'sorbet'
  );
  const hasProviderAccess =
    Object.keys(sorbetState.credentials).length > 0 || sorbetState.models.length > 0;
  const awaitingInitialModels =
    !hasProviderAccess && sorbetState.status === 'ready' && sorbetState.modelsFetching;
  const setupDone = isDeviceSetupDone(state, machineId);
  const setupStep = deviceSetupStep(state, machineId);

  // Latch active onboarding per machine so connecting the first provider on
  // Step 1 keeps the wizard open through Steps 2–5, while opening a fresh
  // browser / Web session against an already-configured machine enters Settings
  // directly once its connected credentials or environment models arrive.
  const [latchedWizardMachineId, setLatchedWizardMachineId] = useState<string | null>(null);
  // Only enter the Setup wizard for an already-configured machine when the
  // daemon affirmatively reports zero credentials and zero models (`status === 'ready'`).
  // When the store RPC errors or the machine is unreadable/offline, stay in Settings
  // so the honest error/read-only banner renders instead of restarting setup.
  const shouldStartWizard =
    !setupDone &&
    (setupStep > 0 ||
      hasPendingSetup ||
      !configured ||
      (configured &&
        sorbetState.status === 'ready' &&
        !awaitingInitialModels &&
        !hasProviderAccess));

  useEffect(() => {
    if (shouldStartWizard && machineId && latchedWizardMachineId !== machineId) {
      setLatchedWizardMachineId(machineId);
    } else if (setupDone && machineId && latchedWizardMachineId === machineId) {
      setLatchedWizardMachineId(null);
    }
  }, [latchedWizardMachineId, machineId, setupDone, shouldStartWizard]);

  const wizardActive =
    shouldStartWizard || (Boolean(machineId) && latchedWizardMachineId === machineId);
  const checkingExistingMachine =
    !setupDone &&
    !wizardActive &&
    configured &&
    !hasProviderAccess &&
    (sorbetState.status !== 'ready' || awaitingInitialModels);
  const alreadyReadyOnMachine = !setupDone && !wizardActive && configured && hasProviderAccess;

  useEffect(() => {
    if (alreadyReadyOnMachine) {
      harness.finish(machineId);
    }
  }, [alreadyReadyOnMachine, machineId]);

  const stage: HarnessStage = !devices.length
    ? devicesLoading
      ? 'settings'
      : 'empty'
    : checkingExistingMachine || alreadyReadyOnMachine
      ? 'settings'
      : !setupDone || !configured
        ? 'setup'
        : 'settings';

  // A device that needs setup opens the wizard once; dismissing it leaves
  // the reminder on the overview instead of reopening on every render.
  useEffect(() => {
    if (stage === 'setup') setSetupOpen(true);
  }, [stage, machineId]);

  return (
    <HarnessToastHost>
      <div {...stylex.props(shell.surface)} data-native-tab-scope="">
        {/*
         * Which device the surface is scoped to is a page-level target, so it
         * sits in the settings pane's own header beside the page title — not in
         * the harness's tab row, where it competed with the pages.
         */}
        <SettingsPageActions>
          {devices.length ? (
            // Outside the harness surface, the switcher's menu uses the sheet's module-scoped tokens.
            <div>
              <DeviceSwitcher onManage={() => setPage('devices')} />
            </div>
          ) : null}
        </SettingsPageActions>

        <div {...stylex.props(shell.body)}>
          {stage === 'setup' && setupOpen ? (
            <SetupPage
              onFinish={onFinish}
              onSkip={() => {
                setSetupOpen(false);
              }}
            />
          ) : (
            <Settings
              stage={stage}
              page={page}
              onPage={setPage}
              onResumeSetup={() => setSetupOpen(true)}
              renderEmpty={() => <Empty />}
            />
          )}
        </div>
      </div>
    </HarnessToastHost>
  );
}

function DeviceSwitcher({ onManage }: { onManage: () => void }) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const { devices, activeDevice, select } = useHarnessDevices();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const active = devices.find((d) => d.id === activeDevice) ?? devices[0];

  const formatDeviceName = (device: (typeof devices)[number]) =>
    !device.name.trim() || device.unnamed
      ? t('harness.devices.unnamed', 'Unnamed device')
      : device.name;

  const closeAndRestoreFocus = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const activeIndex = devices.findIndex((d) => d.id === active?.id);
    const initialIndex = activeIndex >= 0 ? activeIndex : 0;
    const frame = window.requestAnimationFrame(() => {
      itemRefs.current[initialIndex]?.focus();
    });
    const close = (event: PointerEvent) =>
      !ref.current?.contains(event.target as Node) && setOpen(false);
    const esc = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeAndRestoreFocus();
      }
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', esc, true);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', esc, true);
    };
  }, [active?.id, devices, open]);

  if (!active) return null;

  const totalItems = devices.length + 1;
  const focusMenuItem = (nextIndex: number) => {
    if (totalItems === 0) return;
    const bounded = ((nextIndex % totalItems) + totalItems) % totalItems;
    itemRefs.current[bounded]?.focus();
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const currentIndex = itemRefs.current.findIndex((el) => el === document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusMenuItem(currentIndex >= 0 ? currentIndex + 1 : 0);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusMenuItem(currentIndex >= 0 ? currentIndex - 1 : totalItems - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusMenuItem(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusMenuItem(totalItems - 1);
    }
  };

  return (
    <div {...stylex.props(shell.switcherWrap)} ref={ref} data-native-tab-scope="">
      <button
        ref={triggerRef}
        type="button"
        {...stylex.props(shell.switcher)}
        aria-haspopup="menu"
        aria-expanded={open}
        onKeyDown={(event) => {
          if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault();
            setOpen(true);
          }
        }}
        onClick={() => setOpen((o) => !o)}
      >
        <span {...stylex.props(shell.switcherGlyph)}>
          <DeviceGlyph kind={active.kind} size={15} />
          <span {...stylex.props(shell.dotOnGlyph)}>
            <StatusDot status={active.status} />
          </span>
        </span>
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.span
            key={active.id}
            {...stylex.props(shell.switcherName)}
            title={formatDeviceName(active)}
            initial={reducedMotion ? false : { opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={reducedMotion ? undefined : { opacity: 0, y: -6 }}
            transition={reducedMotion ? { duration: 0 } : spring}
          >
            <bdi dir="auto">{formatDeviceName(active)}</bdi>
          </motion.span>
        </AnimatePresence>
        <ChevronsUpDown size={12} {...stylex.props(shell.switcherChev)} />
      </button>

      <AnimatePresence>
        {open ? (
          <motion.div
            {...stylex.props(parts.pop, shell.switcherMenu)}
            role="menu"
            onKeyDown={handleMenuKeyDown}
            initial={reducedMotion ? false : { opacity: 0, y: -6, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reducedMotion ? undefined : { opacity: 0, y: -6, scale: 0.97 }}
            transition={
              reducedMotion ? { duration: 0 } : { duration: 0.15, ease: [0.22, 1, 0.36, 1] }
            }
          >
            <div {...stylex.props(parts.popLabel)}>
              {t('harness.switcher.runOn', 'Run agents on')}
            </div>
            {devices.map((device, index) => {
              const displayName = formatDeviceName(device);
              return (
                <button
                  key={device.id}
                  ref={(node) => {
                    itemRefs.current[index] = node;
                  }}
                  type="button"
                  role="menuitemradio"
                  aria-checked={device.id === active.id}
                  {...stylex.props(parts.popItem, parts.popItemDevice)}
                  onClick={() => {
                    select(device.id as Parameters<typeof select>[0]);
                    closeAndRestoreFocus();
                  }}
                >
                  <span {...stylex.props(parts.popGlyph)}>
                    <DeviceGlyph kind={device.kind} size={18} />
                    <span {...stylex.props(shell.dotOnGlyph)}>
                      <StatusDot status={device.status} />
                    </span>
                  </span>
                  <span {...stylex.props(parts.popTwo)}>
                    <span {...stylex.props(parts.popTwoName)}>
                      <bdi dir="auto">{displayName}</bdi>
                    </span>
                    {device.os ? (
                      <span {...stylex.props(parts.popTwoMeta)}>{device.os}</span>
                    ) : null}
                  </span>
                  <span {...stylex.props(parts.popCheck)}>
                    {device.id === active.id ? <Check size={13} strokeWidth={2.4} /> : null}
                  </span>
                </button>
              );
            })}
            <div {...stylex.props(parts.popSep)} />
            <button
              ref={(node) => {
                itemRefs.current[devices.length] = node;
              }}
              type="button"
              role="menuitem"
              {...stylex.props(parts.popItem)}
              onClick={() => {
                closeAndRestoreFocus();
                onManage();
              }}
            >
              <span {...stylex.props(parts.popPlus)}>
                <Settings2 size={13} />
              </span>
              <span>{t('harness.switcher.manage', 'Manage devices')}</span>
            </button>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

/*
 * No machine is running the agent yet. Machines join from their own side —
 * the CLI install on a remote machine, or encrypted pairing in an encrypted
 * workspace — so this state only explains why there is nothing to configure;
 * it cannot offer to add one.
 */
function Empty() {
  const { t } = useTranslation();

  return (
    <div {...stylex.props(shell.empty)}>
      <div {...stylex.props(shell.emptyInner)}>
        <NoticeBanner tone="neutral">
          {t(
            'harness.empty.noDevices',
            'No machine is running the agent yet. Start the Lody CLI on the machine you want to use — in an encrypted workspace, pair it from its own terminal command — and it appears here.'
          )}
        </NoticeBanner>
      </div>
    </div>
  );
}

/**
 * The first-run wizard, drawn as the page itself: the setup sheet's own three
 * columns — where you are, the one decision, the path and the file it writes —
 * with its dashed guides, not a card inside a dialog card.
 */
function SetupPage({ onSkip, onFinish }: SetupProps) {
  return (
    <div {...stylex.props(shell.setupPage)}>
      <Setup onFinish={onFinish} onSkip={onSkip} />
    </div>
  );
}
