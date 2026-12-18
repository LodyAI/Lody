/*
 * Harness surface: the body of Settings → Lody Agent.
 *
 * It has three lives, chosen by state rather than by route:
 *   1. no device   → nothing else is possible yet; machines join from their
 *     own side (the CLI install or encrypted pairing command), never here
 *   2. paired      → the setup wizard, which writes the shared profile
 *   3. configured  → overview and pages, scoped to the profile or one device
 *
 * The settings pane owns the frame, the page title and the close affordance, so
 * this surface draws no chrome of its own: its navigation sits inside the pane,
 * under the pane's header, and the device switcher rides at the top of it.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { AnimatePresence, motion } from 'framer-motion';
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
import { useSessionDefaults } from './session-defaults';
import { deviceSetupStep, harness, isDeviceSetupDone, useHarness } from './store';
import { shell } from './shell.styles';

export type { HarnessPage } from './settings';

export function Harness({ onFinish }: Pick<SetupProps, 'onFinish'> = {}) {
  return (
    <SorbetBridge>
      <HarnessSurface onFinish={onFinish} />
    </SorbetBridge>
  );
}

function HarnessSurface({ onFinish }: Pick<SetupProps, 'onFinish'> = {}) {
  const state = useHarness();
  const sorbetState = useSorbetState();
  const { devices, isLoading: devicesLoading } = useHarnessDevices();
  const [page, setPage] = useState<HarnessPage>('providers');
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
  const hasCredentials = Object.keys(sorbetState.credentials).length > 0;
  const setupDone = isDeviceSetupDone(state, machineId);
  const setupStep = deviceSetupStep(state, machineId);

  // Latch active onboarding per machine so connecting the first provider on
  // Step 1 keeps the wizard open through Steps 2–5, while opening a fresh
  // browser / Web session against an already-configured machine enters Settings
  // directly once its connected credentials arrive.
  const [latchedWizardMachineId, setLatchedWizardMachineId] = useState<string | null>(null);
  const shouldStartWizard =
    !setupDone &&
    (setupStep > 0 ||
      hasPendingSetup ||
      !configured ||
      (configured &&
        sorbetState.status !== 'loading' &&
        sorbetState.status !== 'no-agent' &&
        !hasCredentials));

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
    !hasCredentials &&
    (sorbetState.status === 'loading' || sorbetState.status === 'no-agent');
  const alreadyReadyOnMachine = !setupDone && !wizardActive && configured && hasCredentials;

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
    <div {...stylex.props(shell.surface)}>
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
  );
}

function DeviceSwitcher({ onManage }: { onManage: () => void }) {
  const { t } = useTranslation();
  const defaults = useSessionDefaults('profile');
  const { devices, activeDevice, select } = useHarnessDevices();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const active = devices.find((d) => d.id === activeDevice) ?? devices[0];

  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) =>
      !ref.current?.contains(event.target as Node) && setOpen(false);
    const esc = (event: KeyboardEvent) => event.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  if (!active) return null;

  return (
    <div {...stylex.props(shell.switcherWrap)} ref={ref}>
      <button
        type="button"
        {...stylex.props(shell.switcher)}
        aria-haspopup="menu"
        aria-expanded={open}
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
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={spring}
          >
            {active.name}
          </motion.span>
        </AnimatePresence>
        <ChevronsUpDown size={12} {...stylex.props(shell.switcherChev)} />
      </button>

      <AnimatePresence>
        {open ? (
          <motion.div
            {...stylex.props(parts.pop, shell.switcherMenu)}
            role="menu"
            initial={{ opacity: 0, y: -6, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -6, scale: 0.97 }}
            transition={{ duration: 0.15, ease: [0.22, 1, 0.36, 1] }}
          >
            <div {...stylex.props(parts.popLabel)}>
              {t('harness.switcher.runOn', 'Run agents on')}
            </div>
            {devices.map((device) => {
              const overrides = defaults.overridesFor(device.id);
              const overrideText = overrides
                ? overrides > 1
                  ? t('harness.switcher.overrideMany', '{{count}} overrides', { count: overrides })
                  : t('harness.switcher.overrideOne', '{{count}} override', { count: overrides })
                : t('harness.switcher.profile', 'Default profile');
              return (
                <button
                  key={device.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={device.id === active.id}
                  {...stylex.props(parts.popItem, parts.popItemDevice)}
                  onClick={() => {
                    select(device.id as Parameters<typeof select>[0]);
                    setOpen(false);
                  }}
                >
                  <span {...stylex.props(parts.popGlyph)}>
                    <DeviceGlyph kind={device.kind} size={18} />
                    <span {...stylex.props(shell.dotOnGlyph)}>
                      <StatusDot status={device.status} />
                    </span>
                  </span>
                  <span {...stylex.props(parts.popTwo)}>
                    <span {...stylex.props(parts.popTwoName)}>{device.name}</span>
                    <span {...stylex.props(parts.popTwoMeta)}>
                      {device.os ? `${device.os} · ` : ''}
                      {overrideText}
                    </span>
                  </span>
                  <span {...stylex.props(parts.popCheck)}>
                    {device.id === active.id ? <Check size={13} strokeWidth={2.4} /> : null}
                  </span>
                </button>
              );
            })}
            <div {...stylex.props(parts.popSep)} />
            <button
              type="button"
              role="menuitem"
              {...stylex.props(parts.popItem)}
              onClick={() => {
                setOpen(false);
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
