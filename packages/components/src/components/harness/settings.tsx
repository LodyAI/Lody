/*
 * The harness after setup: an overview plus one page per area. Editing scope
 * is explicit — the shared profile, or the device selected in the navigation —
 * so multi-device inheritance is something you can see, not guess.
 *
 * The settings pane owns the page title and the close affordance; this surface
 * lives in the pane's body and keeps its own navigation, so the device the
 * surface is scoped to and the page being edited are always visible.
 */
import { useTranslation } from 'react-i18next';
import { useHostSettings } from './host-settings';
import { useAtomValue } from 'jotai';
import { useState, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  ArrowRight,
  Blocks,
  Boxes,
  KeyRound,
  LifeBuoy,
  MonitorSmartphone,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  type LucideIcon,
} from 'lucide-react';
import type { MachineId, MachineViewMeta } from '@lody/shared';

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
  Spinner,
  Switch,
  Segmented,
  SelectionIndicator,
  StatusDot,
  soft,
  useSlidingSelection,
} from './primitives';
import { parts } from './parts';
import { useSessionDefaults } from './session-defaults';
import { useHarnessMachine } from './sorbet';
import { harness } from './store';
import { settingsStyles } from './settings.styles';

import type { Scope } from './store';

export type HarnessPage =
  | 'devices'
  | 'providers'
  | 'models'
  | 'plugins'
  | 'permissions'
  | 'support';

export interface NavItem {
  id: HarnessPage;
  label: string;
  icon: LucideIcon;
}

/** Pages whose values differ per device; MCP defaults on Plugins are workspace-wide. */
const SCOPED = new Set(['models', 'permissions']);

/**
 * The pairing/empty and setup states a harness page can be in. `settings` is
 * the ordinary state: a paired device whose setup is done.
 */
export type HarnessStage = 'empty' | 'setup' | 'settings';

export function Settings({
  stage,
  page,
  onPage,
  onPair,
  onResumeSetup,
  renderEmpty,
}: {
  stage: HarnessStage;
  page: HarnessPage;
  onPage: (page: HarnessPage) => void;
  onPair: () => void;
  onResumeSetup?: () => void;
  /** The pairing surface, drawn where the overview would be. */
  renderEmpty?: () => ReactNode;
}) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const { device, devices } = useActiveDevice();
  const [scopeKind, setScopeKind] = useState<'profile' | 'device'>('profile');
  const scope: Scope = scopeKind === 'device' && device ? { device: device.id } : 'profile';
  const defaults = useSessionDefaults(scope);
  const overrides = device ? defaults.overridesFor(device.id) : 0;
  const tabs = useSlidingSelection(page);

  const navItems: NavItem[] = [
    { id: 'providers', label: t('harness.nav.providers', 'Providers'), icon: KeyRound },
    { id: 'models', label: t('harness.nav.models', 'Models'), icon: Boxes },
    { id: 'plugins', label: t('harness.nav.plugins', 'Plugins'), icon: Blocks },
    { id: 'permissions', label: t('harness.nav.permissions', 'Permissions'), icon: ShieldCheck },
    { id: 'devices', label: t('harness.nav.devices', 'Devices'), icon: MonitorSmartphone },
    { id: 'support', label: t('harness.support.tab', 'Support'), icon: LifeBuoy },
  ];

  const baseAllHint =
    devices.length > 1
      ? t('harness.scope.hintAllMany', 'Applies to all {{count}} devices', {
          count: devices.length,
        })
      : t('harness.scope.hintAllOne', 'Applies to {{count}} device', {
          count: Math.max(1, devices.length),
        });
  const scopeHint =
    scopeKind === 'profile'
      ? overrides && device
        ? overrides > 1
          ? t(
              'harness.scope.hintAllWithOverridesMany',
              '{{base}} · {{overrides}} overrides on {{device}}',
              { base: baseAllHint, overrides, device: device.name }
            )
          : t(
              'harness.scope.hintAllWithOverridesOne',
              '{{base}} · {{overrides}} override on {{device}}',
              { base: baseAllHint, overrides, device: device.name }
            )
        : baseAllHint
      : overrides && device
        ? overrides > 1
          ? t(
              'harness.scope.hintDeviceOverriddenMany',
              '{{count}} overrides on {{device}} · inherits the rest',
              { count: overrides, device: device.name }
            )
          : t(
              'harness.scope.hintDeviceOverriddenOne',
              '{{count}} override on {{device}} · inherits the rest',
              { count: overrides, device: device.name }
            )
        : t(
            'harness.scope.hintDeviceClean',
            'Inheriting all defaults · changes apply only to {{device}}',
            { device: device?.name ?? '' }
          );

  return (
    <div {...stylex.props(settingsStyles.page)}>
      <nav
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
              device: device.name,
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

        {SCOPED.has(page) && device && stage === 'settings' ? (
          <div {...stylex.props(settingsStyles.scope)}>
            <div {...stylex.props(settingsStyles.scopeInner)}>
              <span {...stylex.props(settingsStyles.scopeLabel)}>
                {t('harness.scope.editing', 'Editing')}
              </span>
              <Segmented
                size="sm"
                label={t('harness.scope.ariaLabel', 'Editing scope')}
                value={scopeKind}
                onChange={setScopeKind}
                options={[
                  { id: 'profile', label: t('harness.scope.allDevices', 'All devices') },
                  {
                    id: 'device',
                    label: (
                      <>
                        <DeviceGlyph kind={device.kind} size={13} /> {device.name}
                      </>
                    ),
                  },
                ]}
              />
              <span {...stylex.props(settingsStyles.scopeHint)}>{scopeHint}</span>
            </div>
          </div>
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
            <Devices onPair={onPair} />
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
              <ModelsPanel scope={scope} />
            </Section>
          ) : page === 'plugins' ? (
            <Section
              title={t('harness.nav.plugins', 'Plugins')}
              hint={t(
                'harness.plugins.hint',
                'MCP servers and built-in capabilities new conversations start with.'
              )}
            >
              <PluginsPanel scope={scope} />
            </Section>
          ) : page === 'support' ? (
            <SupportPanel key={device?.id} />
          ) : page === 'permissions' ? (
            <Section
              title={t('harness.nav.permissions', 'Permissions')}
              hint={t(
                'harness.permissions.hint',
                'How much Lody Agent can do on its own, and the boundaries of its sandbox.'
              )}
            >
              <PermissionsPanel scope={scope} />
            </Section>
          ) : null}
        </motion.div>
      </div>
    </div>
  );
}

function SupportPanel() {
  const { t } = useTranslation();
  const host = useHostSettings();
  const { machine } = useHarnessMachine();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const label = t('harness.support.feedback', 'Harness feedback');
  const isLoading = host.status === 'loading';
  const isReadError = host.status === 'error' && host.settings === null;
  const available =
    host.supported &&
    (host.settings?.harnessFeedback !== undefined || (isLoading && host.feedbackSupported));

  async function change(enabled: boolean) {
    setSaving(true);
    setFailed(false);
    try {
      await host.update({ harnessFeedback: { enabled } });
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Section
      title={t('harness.support.tab', 'Support')}
      hint={t(
        'harness.support.sectionHint',
        'Diagnostics and feedback tools for Lody Agent on the selected device.'
      )}
    >
      <div {...stylex.props(parts.panel)}>
        <div {...stylex.props(parts.rows)}>
          <Row title={label} hint={t('harness.support.description')}>
            {isLoading || saving ? <Spinner size={12} /> : null}
            <Switch
              label={label}
              checked={host.settings?.harnessFeedback?.enabled === true}
              disabled={!available || isLoading || saving}
              onChange={(enabled) => void change(enabled)}
            />
          </Row>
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
                  'Update Lody on {{name}} to configure harness feedback remotely.',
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
  register,
}: {
  items: NavItem[];
  page: HarnessPage;
  onPage: (page: HarnessPage) => void;
  deviceCount?: number;
  register: (id: string) => (element: HTMLElement | null) => void;
}) {
  return (
    <>
      {items.map((item) => {
        const Icon = item.icon;
        const active = page === item.id;
        return (
          <button
            key={item.id}
            ref={register(item.id)}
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

function Devices({ onPair }: { onPair: () => void }) {
  const { t } = useTranslation();
  const defaults = useSessionDefaults('profile');
  const { devices, machines, activeDevice, select, isLoading } = useHarnessDevices();

  return (
    <Section
      title={t('harness.nav.devices', 'Devices')}
      hint={t(
        'harness.devices.hint',
        'Every machine paired to run Lody Agent. Each inherits your defaults unless overridden.'
      )}
      aside={
        <Button variant="primary" size="sm" onClick={onPair}>
          <Plus size={13} /> {t('harness.device.pairAction', 'Pair a device')}
        </Button>
      }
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
              overrides={defaults.overridesFor(device.id)}
              onSelect={() => select(device.id as MachineId)}
            />
          ))}
        </AnimatePresence>
        <motion.button
          layout
          type="button"
          {...stylex.props(settingsStyles.device, settingsStyles.deviceAdd)}
          onClick={onPair}
          transition={soft}
        >
          <span {...stylex.props(settingsStyles.devicePlus)}>
            <Plus size={16} />
          </span>
          <b {...stylex.props(settingsStyles.deviceAddName)}>
            {t('harness.device.pairAction', 'Pair a device')}
          </b>
          <small {...stylex.props(settingsStyles.deviceAddHint)}>
            {t('harness.devices.addHint', 'Laptop, workstation, or remote server')}
          </small>
        </motion.button>
      </div>
    </Section>
  );
}

function DeviceCard({
  device,
  machine,
  active,
  overrides,
  onSelect,
}: {
  device: Device;
  machine: MachineViewMeta | undefined;
  active: boolean;
  overrides: number;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const online = useDeviceStatus(device.id as MachineId);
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

  const configSummary = overrides
    ? overrides > 1
      ? t('harness.devices.configOverridesMany', 'Default + {{count}} overrides', {
          count: overrides,
        })
      : t('harness.devices.configOverridesOne', 'Default + {{count}} override', {
          count: overrides,
        })
    : t('harness.devices.configProfile', 'Default profile');

  const rename = async (name: string) => {
    setEditing(false);
    const trimmed = name.trim();
    if (!trimmed || trimmed === device.name) return;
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
    setPending(true);
    try {
      await actions.deleteMachine(machine!);
      // The row disappears with the doc; drop its overrides and selection.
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
      layout
      {...stylex.props(
        settingsStyles.device,
        !active && !editing && settingsStyles.deviceInteractive,
        active && settingsStyles.deviceActive
      )}
      onClick={() => {
        if (!active && !editing && !confirm) onSelect();
      }}
      initial={{ opacity: 0, scale: 0.97 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.97 }}
      transition={soft}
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
          {...stylex.props(settingsStyles.deviceName)}
          defaultValue={device.name}
          aria-label={t('harness.devices.nameAria', 'Device name')}
          autoFocus
          disabled={pending}
          onClick={(event) => event.stopPropagation()}
          onBlur={(event) => void rename(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur();
            if (event.key === 'Escape') {
              event.currentTarget.value = device.name;
              event.currentTarget.blur();
            }
          }}
        />
      ) : (
        <button
          type="button"
          {...stylex.props(settingsStyles.deviceName, settingsStyles.deviceNameButton)}
          title={t('harness.devices.rename', 'Rename')}
          onClick={(event) => {
            event.stopPropagation();
            setEditing(true);
          }}
        >
          <span>{device.name}</span>
          <Pencil size={11} {...stylex.props(settingsStyles.deviceRenameIcon)} aria-hidden="true" />
        </button>
      )}
      <div {...stylex.props(settingsStyles.deviceMeta)}>
        <span {...stylex.props(settingsStyles.deviceMetaDot)}>
          <StatusDot
            status={online === 'online' ? 'online' : online === 'offline' ? 'offline' : 'idle'}
          />
        </span>{' '}
        {onlineWord}
        {device.host && device.host !== device.name ? ` · ${device.host}` : ''}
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
        <div {...stylex.props(settingsStyles.deviceFact)}>
          <dt {...stylex.props(settingsStyles.deviceFactLabel)}>
            {t('harness.devices.config', 'Configuration')}
          </dt>
          <dd {...stylex.props(settingsStyles.deviceFactValue)}>{configSummary}</dd>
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
