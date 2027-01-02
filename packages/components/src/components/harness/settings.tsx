/*
 * The harness after setup: one page per area, all scoped to the device
 * selected in the pane header's device switcher.
 *
 * The settings pane owns the page title and the close affordance; this surface
 * lives in the pane's body and keeps its own navigation, so the device the
 * surface is scoped to and the page being edited are always visible.
 */
import { useTranslation } from 'react-i18next';
import { useHostSettings } from './host-settings';
import { useAtomValue } from 'jotai';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  ArrowRight,
  Blocks,
  Boxes,
  KeyRound,
  Languages,
  LifeBuoy,
  MonitorSmartphone,
  Pencil,
  RefreshCw,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import type { MachineId, MachineViewMeta } from '@lody/shared';
import { normalizeSorbetLocale } from '@lody/shared/local-machine-rpc';

import { localMachineIdAtom } from '@/atoms/local-probe';
import { presumedOnlineMachineIdsAtom } from '@/atoms/presence';
import { useMachineActions } from '@/hooks/use-machine-actions';
import { canDeleteOfflineMachine } from '@/lib/machine-deletion';

import { ModelsPanel, PermissionsPanel, PluginsPanel, ProvidersPanel, Section } from './panels';
import {
  useActiveDevice,
  useDeviceManagement,
  useDeviceStatus,
  useHarnessDevices,
} from './machines';
import type { Device } from './catalog';
import {
  Button,
  DeviceGlyph,
  NoticeBanner,
  Row,
  Segmented,
  Spinner,
  Switch,
  SelectionIndicator,
  StatusDot,
  soft,
  useSlidingSelection,
} from './primitives';
import { parts } from './parts';
import { useHarnessMachine, useSorbetPluginsConfig } from './sorbet';
import { harness } from './store';
import { settingsStyles } from './settings.styles';
import { useHarnessSavingToast } from './toast';

export type HarnessPage =
  | 'devices'
  | 'providers'
  | 'models'
  | 'plugins'
  | 'permissions'
  | 'tweaks'
  | 'support';

export interface NavItem {
  id: HarnessPage;
  label: string;
  icon: LucideIcon;
}

/**
 * The pairing/empty and setup states a harness page can be in. `settings` is
 * the ordinary state: a paired device whose setup is done.
 */
export type HarnessStage = 'empty' | 'setup' | 'settings';

export function Settings({
  stage,
  page,
  onPage,
  onResumeSetup,
  renderEmpty,
}: {
  stage: HarnessStage;
  page: HarnessPage;
  onPage: (page: HarnessPage) => void;
  onResumeSetup?: () => void;
  /** The no-device notice, drawn where the overview would be. */
  renderEmpty?: () => ReactNode;
}) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const { device, devices } = useActiveDevice();
  const tabs = useSlidingSelection(page);
  const navRef = useRef<HTMLElement | null>(null);
  const deviceDisplayName =
    device && (!device.name.trim() || device.unnamed)
      ? t('harness.devices.unnamed', 'Unnamed device')
      : device?.name;

  const navItems: NavItem[] = [
    { id: 'providers', label: t('harness.nav.providers', 'Providers'), icon: KeyRound },
    { id: 'models', label: t('harness.nav.models', 'Models'), icon: Boxes },
    { id: 'plugins', label: t('harness.nav.plugins', 'Plugins'), icon: Blocks },
    { id: 'permissions', label: t('harness.nav.permissions', 'Permissions'), icon: ShieldCheck },
    { id: 'tweaks', label: t('harness.nav.tweaks', 'Tweaks'), icon: SlidersHorizontal },
    { id: 'devices', label: t('harness.nav.devices', 'Devices'), icon: MonitorSmartphone },
    { id: 'support', label: t('harness.support.tab', 'Support'), icon: LifeBuoy },
  ];

  return (
    <div {...stylex.props(settingsStyles.page)}>
      <nav
        ref={navRef}
        {...stylex.props(settingsStyles.nav)}
        aria-label={t('harness.nav.ariaLabel', 'Lody Agent')}
      >
        <div {...stylex.props(settingsStyles.tabs)} ref={tabs.containerRef}>
          <SelectionIndicator box={tabs.box} animate={tabs.animate} radius={8} />
          <NavRows
            items={navItems}
            page={page}
            onPage={onPage}
            deviceCount={devices.length}
            navRef={navRef}
            register={tabs.register}
          />
        </div>
      </nav>

      <div {...stylex.props(settingsStyles.main)}>
        {stage === 'setup' && device && onResumeSetup ? (
          <NoticeBanner
            tone="info"
            icon={<Sparkles size={14} />}
            title={t('harness.setupBanner.title', 'Finish setting up Lody Agent on {{device}}', {
              device: deviceDisplayName,
            })}
            action={
              <Button size="sm" variant="primary" onClick={onResumeSetup}>
                {t('harness.setupBanner.resume', 'Continue setup')} <ArrowRight size={13} />
              </Button>
            }
          >
            {t(
              'harness.setupBanner.hint',
              'Connect a provider and confirm readiness so new conversations can start on this device.'
            )}
          </NoticeBanner>
        ) : null}

        <motion.div
          key={page}
          initial={reducedMotion ? false : { opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
        >
          {page === 'providers' && stage === 'empty' && renderEmpty ? (
            renderEmpty()
          ) : page === 'devices' ? (
            <Devices />
          ) : page === 'providers' ? (
            <Section
              title={t('harness.nav.providers', 'Providers')}
              hint={t(
                'harness.providers.hint',
                'Connect model subscriptions, API keys, and custom gateways on the selected device.'
              )}
            >
              <ProvidersPanel />
            </Section>
          ) : page === 'models' ? (
            <Section
              title={t('harness.nav.models', 'Models')}
              hint={t(
                'harness.models.hint',
                'Default models and reasoning depth new conversations start with.'
              )}
            >
              <ModelsPanel />
            </Section>
          ) : page === 'plugins' ? (
            <Section
              title={t('harness.nav.plugins', 'Plugins')}
              hint={t(
                'harness.plugins.hint',
                'MCP servers and built-in capabilities new conversations start with.'
              )}
            >
              <PluginsPanel />
            </Section>
          ) : page === 'support' ? (
            <SupportPanel key={device?.id} />
          ) : page === 'tweaks' ? (
            <TweaksPanel key={device?.id} />
          ) : page === 'permissions' ? (
            <Section
              title={t('harness.nav.permissions', 'Permissions')}
              hint={t(
                'harness.permissions.hint',
                'How much Lody Agent can do on its own, and the boundaries of its sandbox.'
              )}
            >
              <PermissionsPanel />
            </Section>
          ) : null}
        </motion.div>
      </div>
    </div>
  );
}

const BASH_TWEAKS_PLUGIN_ENTRY_ID = 'builtin:sorbet.bash-tweaks';

function readBashTweaksEntryConfig(config: unknown): {
  macosHomeGuard: boolean;
  preferBuiltinTools: boolean;
} {
  const record =
    typeof config === 'object' && config !== null && !Array.isArray(config)
      ? (config as Record<string, unknown>)
      : undefined;
  return {
    macosHomeGuard: typeof record?.macosHomeGuard === 'boolean' ? record.macosHomeGuard : true,
    preferBuiltinTools:
      typeof record?.preferBuiltinTools === 'boolean' ? record.preferBuiltinTools : true,
  };
}

function TweaksPanel() {
  const { t } = useTranslation();
  const plugins = useSorbetPluginsConfig();
  const [failed, setFailed] = useState(false);
  useHarnessSavingToast(plugins.saving, failed);

  const isLoading = plugins.status === 'loading';
  const isReadError = plugins.status === 'error' && plugins.config === null;
  const controlsDisabled = !plugins.supported || isLoading || !plugins.config;

  const { macosHomeGuard, preferBuiltinTools } = readBashTweaksEntryConfig(
    plugins.config?.entries?.[BASH_TWEAKS_PLUGIN_ENTRY_ID]?.config
  );

  const macosGuardLabel = t('harness.tweaks.macosHomeGuard', 'Block macOS home scans');
  const preferBuiltinLabel = t('harness.tweaks.preferBuiltinTools', 'Prefer built-in tools');

  async function updateBashTweaks(patch: {
    macosHomeGuard?: boolean;
    preferBuiltinTools?: boolean;
  }) {
    setFailed(false);
    try {
      await plugins.configureEntry({
        entryId: BASH_TWEAKS_PLUGIN_ENTRY_ID,
        config: {
          macosHomeGuard: patch.macosHomeGuard ?? macosHomeGuard,
          preferBuiltinTools: patch.preferBuiltinTools ?? preferBuiltinTools,
        },
      });
    } catch {
      setFailed(true);
    }
  }

  const unsupportedBadge =
    !plugins.supported && !isLoading ? (
      <span {...stylex.props(parts.tag)}>
        {t('harness.common.unsupportedByAgent', 'Not supported by Lody Agent yet')}
      </span>
    ) : undefined;

  return (
    <Section
      title={t('harness.nav.tweaks', 'Tweaks')}
      hint={t('harness.tweaks.hint', 'Applied per run. Changes take effect on the next run.')}
    >
      <div {...stylex.props(parts.panel)}>
        <div {...stylex.props(parts.rows)}>
          <Row
            title={
              <>
                <Shield size={13} {...stylex.props(parts.rowTitleGlyph)} /> {macosGuardLabel}
              </>
            }
            hint={t(
              'harness.tweaks.macosHomeGuardHint',
              'Block bash scans of ~ and privacy folders to prevent OS permission popups.'
            )}
            badge={
              <>
                <span {...stylex.props(parts.tag)}>macOS</span>
                {unsupportedBadge}
              </>
            }
          >
            {isLoading ? <Spinner size={12} /> : null}
            <Switch
              label={macosGuardLabel}
              checked={macosHomeGuard}
              disabled={controlsDisabled}
              onChange={(checked) => void updateBashTweaks({ macosHomeGuard: checked })}
            />
          </Row>
          <div {...stylex.props(parts.listRuled)}>
            <Row
              title={
                <>
                  <Wrench size={13} {...stylex.props(parts.rowTitleGlyph)} /> {preferBuiltinLabel}
                </>
              }
              hint={t(
                'harness.tweaks.preferBuiltinToolsHint',
                'Steer standalone cat, grep, find, and sed -i calls toward built-in file tools.'
              )}
              badge={unsupportedBadge}
            >
              {isLoading ? <Spinner size={12} /> : null}
              <Switch
                label={preferBuiltinLabel}
                checked={preferBuiltinTools}
                disabled={controlsDisabled}
                onChange={(checked) => void updateBashTweaks({ preferBuiltinTools: checked })}
              />
            </Row>
          </div>
        </div>
        {isReadError ? (
          <NoticeBanner
            tone="danger"
            action={
              <Button size="sm" variant="secondary" onClick={plugins.retry}>
                <RefreshCw size={13} /> {t('common.retry', 'Retry')}
              </Button>
            }
          >
            {t('harness.support.readFailed', 'Could not read settings from this device.')}
          </NoticeBanner>
        ) : null}
        {failed ? (
          <NoticeBanner tone="danger" role="alert">
            {t('harness.defaults.saveFailed', 'Could not save this setting.')}
          </NoticeBanner>
        ) : null}
      </div>
    </Section>
  );
}

function SupportPanel() {
  const { t } = useTranslation();
  const host = useHostSettings();
  const { machine } = useHarnessMachine();
  const [failed, setFailed] = useState(false);
  useHarnessSavingToast(host.saving, failed);
  const label = t('harness.support.feedback', 'Lody Agent tool feedback');
  const languageLabel = t('harness.support.language', 'Agent language');
  const isLoading = host.status === 'loading';
  const isReadError = host.status === 'error' && host.settings === null;
  const available =
    host.supported &&
    (host.settings?.harnessFeedback !== undefined || (isLoading && host.feedbackSupported));
  const localeAvailable = host.supported && host.localeSupported;
  const localeSelection: 'system' | 'en' | 'zh' = host.settings?.locale
    ? normalizeSorbetLocale(host.settings.locale)
    : 'system';

  async function change(enabled: boolean) {
    setFailed(false);
    try {
      await host.update({ harnessFeedback: { enabled } });
    } catch {
      setFailed(true);
    }
  }

  async function changeLocale(value: 'system' | 'en' | 'zh') {
    setFailed(false);
    try {
      await host.update({ locale: value === 'system' ? null : value });
    } catch {
      setFailed(true);
    }
  }

  return (
    <Section
      title={t('harness.support.tab', 'Support')}
      hint={t(
        'harness.support.sectionHint',
        'Diagnostics, language, and feedback tools for Lody Agent on the selected device.'
      )}
    >
      <div {...stylex.props(parts.panel)}>
        <div {...stylex.props(parts.rows)}>
          <Row
            title={label}
            hint={t(
              'harness.support.description',
              'Allow Lody Agent to report tool or runtime issues from conversations to Lody engineering.'
            )}
          >
            {isLoading ? <Spinner size={12} /> : null}
            <Switch
              label={label}
              checked={host.settings?.harnessFeedback?.enabled === true}
              disabled={!available || isLoading}
              onChange={(enabled) => void change(enabled)}
            />
          </Row>
          <div {...stylex.props(parts.listRuled)}>
            <Row
              title={
                <>
                  <Languages size={13} {...stylex.props(parts.rowTitleGlyph)} /> {languageLabel}
                </>
              }
              hint={t(
                'harness.support.languageHint',
                'Preferred language for Lody Agent messages on this device. Changes apply to new sessions.'
              )}
              badge={
                !localeAvailable && !isLoading ? (
                  <span {...stylex.props(parts.tag)}>
                    {t('harness.common.unsupportedByAgent', 'Not supported by Lody Agent yet')}
                  </span>
                ) : undefined
              }
            >
              <Segmented
                label={languageLabel}
                size="sm"
                value={localeSelection}
                disabled={!localeAvailable || isLoading || !host.settings}
                onChange={(value) => void changeLocale(value as 'system' | 'en' | 'zh')}
                options={[
                  { id: 'system', label: t('harness.support.localeSystem', 'System') },
                  { id: 'en', label: 'English' },
                  { id: 'zh', label: '中文' },
                ]}
              />
            </Row>
          </div>
        </div>
        {isReadError ? (
          <NoticeBanner
            tone="danger"
            action={
              <Button size="sm" variant="secondary" onClick={host.retry}>
                <RefreshCw size={13} /> {t('common.retry', 'Retry')}
              </Button>
            }
          >
            {t('harness.support.readFailed', 'Could not read settings from this device.')}
          </NoticeBanner>
        ) : !isLoading && !available ? (
          <NoticeBanner tone="neutral">
            {machine?.name
              ? t(
                  'harness.support.updateRequired',
                  'Update Lody on {{name}} to configure tool feedback remotely.',
                  { name: machine.name }
                )
              : t('harness.support.unavailable', 'This setting is unavailable on this device.')}
          </NoticeBanner>
        ) : null}
        {failed ? (
          <NoticeBanner tone="danger" role="alert">
            {t('harness.support.failed')}
          </NoticeBanner>
        ) : null}
      </div>
    </Section>
  );
}

function NavRows({
  items,
  page,
  onPage,
  deviceCount,
  navRef,
  register,
}: {
  items: NavItem[];
  page: HarnessPage;
  onPage: (page: HarnessPage) => void;
  deviceCount?: number;
  navRef: { readonly current: HTMLElement | null };
  register: (id: string) => (element: HTMLElement | null) => void;
}) {
  const activeTabRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const nav = navRef.current;
    const tabEl = activeTabRef.current;
    if (!nav || !tabEl || nav.scrollWidth <= nav.clientWidth) return;
    const start = tabEl.offsetLeft;
    const end = start + tabEl.offsetWidth;
    if (start < nav.scrollLeft) {
      nav.scrollLeft = start;
    } else if (end > nav.scrollLeft + nav.clientWidth) {
      nav.scrollLeft = end - nav.clientWidth;
    }
  }, [navRef, page]);

  return (
    <>
      {items.map((item) => {
        const Icon = item.icon;
        const active = page === item.id;
        const setSlideRef = register(item.id);
        return (
          <button
            key={item.id}
            ref={(node) => {
              if (active) activeTabRef.current = node;
              setSlideRef(node);
            }}
            type="button"
            {...stylex.props(settingsStyles.navItem, active && settingsStyles.navItemActive)}
            aria-current={active ? 'page' : undefined}
            onClick={() => onPage(item.id)}
          >
            <Icon size={15} {...stylex.props(settingsStyles.navItemLayer)} />
            <span {...stylex.props(settingsStyles.navItemLayer)}>{item.label}</span>
            {item.id === 'devices' && deviceCount ? (
              <span {...stylex.props(settingsStyles.navItemLayer, settingsStyles.navCount)}>
                {deviceCount}
              </span>
            ) : null}
          </button>
        );
      })}
    </>
  );
}

/* ── devices ───────────────────────────────────────────────────────────── */

function Devices() {
  const { t } = useTranslation();
  const { devices, machines, activeDevice, select, isLoading } = useHarnessDevices();

  return (
    <Section
      title={t('harness.nav.devices', 'Devices')}
      hint={t('harness.devices.hint', 'Every machine running Lody Agent in this workspace.')}
    >
      <div {...stylex.props(settingsStyles.devices)}>
        <AnimatePresence initial={false}>
          {!isLoading && !devices.length ? (
            <motion.p
              {...stylex.props(settingsStyles.deviceAddHint)}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
            >
              {t('harness.devices.empty', 'No machines are paired to this workspace yet.')}
            </motion.p>
          ) : null}
          {devices.map((device) => (
            <DeviceCard
              key={device.id}
              device={device}
              machine={machines.get(device.id as MachineId)}
              active={device.id === activeDevice}
              onSelect={() => select(device.id as MachineId)}
            />
          ))}
        </AnimatePresence>
      </div>
    </Section>
  );
}

function DeviceCard({
  device,
  machine,
  active,
  onSelect,
}: {
  device: Device;
  machine: MachineViewMeta | undefined;
  active: boolean;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const online = useDeviceStatus(device.id as MachineId);
  const displayName =
    !device.name.trim() || device.unnamed
      ? t('harness.devices.unnamed', 'Unnamed device')
      : device.name;
  const { accountId, canManageOthers } = useDeviceManagement();
  const localMachineId = useAtomValue(localMachineIdAtom);
  const presumedOnline = useAtomValue(presumedOnlineMachineIdsAtom);
  const [confirm, setConfirm] = useState(false);
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const actions = useMachineActions({
    currentUserId: accountId,
    localMachineId,
    canManageAllMachines: canManageOthers,
  });

  // Rename is a machine-doc write; unpair is the same offline-machine delete
  // the machine settings page gates — an online machine can never be removed.
  const canRename =
    !!machine &&
    (machine.id === localMachineId ||
      (!!accountId && machine.ownerUserId === accountId) ||
      canManageOthers);
  const canUnpair =
    !!machine &&
    canDeleteOfflineMachine({
      machine,
      isOnline: presumedOnline.has(device.id as MachineId),
      currentUserId: accountId,
      localMachineId,
      canManageAllMachines: canManageOthers,
    });

  const onlineWord =
    online === 'online'
      ? t('harness.devices.online', 'Online')
      : online === 'offline'
        ? t('harness.devices.offline', 'Offline')
        : t('harness.devices.unknown', 'Status unknown');

  const rename = async (name: string) => {
    setEditing(false);
    const trimmed = name.trim();
    if (!trimmed || trimmed === device.name) return;
    setError(null);
    setPending(true);
    try {
      await actions.renameMachine(device.id as MachineId, trimmed);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };

  const unpair = async () => {
    setError(null);
    setPending(true);
    try {
      await actions.deleteMachine(machine!);
      // The row disappears with the doc; drop its setup progress and selection.
      harness.forgetDevice(device.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setConfirm(false);
    } finally {
      setPending(false);
    }
  };

  return (
    <motion.div
      layout={!reducedMotion}
      {...stylex.props(
        settingsStyles.device,
        !active && !editing && settingsStyles.deviceInteractive,
        active && settingsStyles.deviceActive
      )}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest('button, input, a')) return;
        if (!active && !editing && !confirm) onSelect();
      }}
      initial={reducedMotion ? false : { opacity: 0, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={reducedMotion ? undefined : { opacity: 0, scale: 0.97 }}
      transition={reducedMotion ? { duration: 0 } : soft}
    >
      <div {...stylex.props(settingsStyles.deviceTop)}>
        <span {...stylex.props(settingsStyles.deviceGlyph)}>
          <DeviceGlyph kind={device.kind} size={28} />
        </span>
        {active ? (
          <span {...stylex.props(parts.tag, parts.tagOk)}>
            {t('harness.devices.selected', 'Selected')}
          </span>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            onClick={(event) => {
              event.stopPropagation();
              onSelect();
            }}
          >
            {t('harness.devices.select', 'Select')}
          </Button>
        )}
      </div>
      {editing ? (
        <input
          {...stylex.props(settingsStyles.deviceName, settingsStyles.deviceNameInput)}
          defaultValue={device.unnamed ? '' : device.name}
          aria-label={t('harness.devices.nameAria', 'Device name')}
          autoFocus
          disabled={pending}
          onClick={(event) => event.stopPropagation()}
          onBlur={(event) => void rename(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur();
            if (event.key === 'Escape') {
              event.currentTarget.value = device.unnamed ? '' : device.name;
              event.currentTarget.blur();
            }
          }}
        />
      ) : canRename ? (
        <button
          type="button"
          {...stylex.props(settingsStyles.deviceName, settingsStyles.deviceNameButton)}
          title={t('harness.devices.rename', 'Rename')}
          onClick={(event) => {
            event.stopPropagation();
            setEditing(true);
          }}
        >
          <span>
            <bdi dir="auto">{displayName}</bdi>
          </span>
          <Pencil size={11} {...stylex.props(settingsStyles.deviceRenameIcon)} aria-hidden="true" />
        </button>
      ) : (
        <div {...stylex.props(settingsStyles.deviceName)}>
          <span>
            <bdi dir="auto">{displayName}</bdi>
          </span>
        </div>
      )}
      <div {...stylex.props(settingsStyles.deviceMeta)}>
        <span {...stylex.props(settingsStyles.deviceMetaDot)}>
          <StatusDot
            status={online === 'online' ? 'online' : online === 'offline' ? 'offline' : 'idle'}
          />
        </span>{' '}
        {onlineWord}
        {device.host && !device.unnamed && device.host !== displayName ? (
          <>
            {' · '}
            <bdi dir="auto">{device.host}</bdi>
          </>
        ) : null}
      </div>
      <dl {...stylex.props(settingsStyles.deviceFacts)}>
        <div {...stylex.props(settingsStyles.deviceFact)}>
          <dt {...stylex.props(settingsStyles.deviceFactLabel)}>
            {t('harness.devices.system', 'System')}
          </dt>
          <dd {...stylex.props(settingsStyles.deviceFactValue)}>{device.os || '—'}</dd>
        </div>
        <div {...stylex.props(settingsStyles.deviceFact)}>
          <dt {...stylex.props(settingsStyles.deviceFactLabel)}>
            {t('harness.devices.runtime', 'Runtime')}
          </dt>
          <dd {...stylex.props(settingsStyles.deviceFactValue)}>
            {device.version ? `v${device.version}` : '—'}
          </dd>
        </div>
      </dl>
      {error ? <p {...stylex.props(settingsStyles.deviceFootText)}>{error}</p> : null}
      {confirm || canUnpair ? (
        <div
          {...stylex.props(settingsStyles.deviceFoot)}
          onClick={(event) => event.stopPropagation()}
        >
          {confirm ? (
            <>
              <span {...stylex.props(settingsStyles.deviceFootText)}>
                {t('harness.devices.unpairConfirm', 'Unpair and revoke its key?')}
              </span>
              <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
                {t('harness.devices.keep', 'Keep')}
              </Button>
              <Button size="sm" variant="danger" disabled={pending} onClick={() => void unpair()}>
                {t('harness.devices.unpair', 'Unpair')}
              </Button>
            </>
          ) : (
            <button
              type="button"
              {...stylex.props(parts.link, parts.linkDanger)}
              onClick={() => setConfirm(true)}
            >
              <Trash2 size={12} /> {t('harness.devices.unpair', 'Unpair')}
            </button>
          )}
        </div>
      ) : null}
    </motion.div>
  );
}
