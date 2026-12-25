import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  Blocks,
  Boxes,
  ChevronsUpDown,
  Globe,
  HardDrive,
  KeyRound,
  MonitorSmartphone,
  Pause,
  Play,
  ShieldCheck,
  type LucideIcon,
} from 'lucide-react';
import { Button } from '@lody/ui/button';
import type { Autonomy, DeviceKind } from '@/components/harness/catalog';
import {
  DeviceGlyph,
  DrawnCheck,
  ProviderMark,
  Segmented,
  SelectionIndicator,
  Spinner,
  StatusDot,
  Switch,
  useSlidingSelection,
} from '@/components/harness/primitives';
import { FeatureSpotlightDialog } from './feature-spotlight-dialog';
import { lodyAgentSpotlightStyles as styles } from './lody-agent-spotlight.styles';

type StageTab = 'providers' | 'models' | 'plugins' | 'permissions' | 'devices';
type OpenAIPhase = 'idle' | 'connecting' | 'connected';

interface StageDevice {
  id: 'mac' | 'server';
  name: string;
  kind: DeviceKind;
  os: string;
}

const STAGE_DEVICES: readonly StageDevice[] = [
  { id: 'mac', name: 'MyMac', kind: 'laptop', os: 'macOS' },
  { id: 'server', name: 'Studio Server', kind: 'server', os: 'Linux' },
];

const ANTHROPIC_PROVIDER = {
  id: 'anthropic',
  name: 'Anthropic',
  mark: 'A',
  tint: '#d97757',
} as const;

const OPENAI_PROVIDER = {
  id: 'openai',
  name: 'OpenAI',
  mark: 'O',
  tint: '#10a37f',
} as const;

const GATEWAY_PROVIDER = {
  id: 'custom-gateway',
  name: 'Custom API Gateway',
  mark: 'G',
  tint: '#64748b',
} as const;

const STAGE_TRANSITION = {
  duration: 0.25,
  ease: [0.22, 1, 0.36, 1] as const,
};

function AutonomyBars({ level, active }: { level: Autonomy; active: boolean }) {
  const openCount = level === 'ask' ? 0 : level === 'smart' ? 2 : 3;
  return (
    <span {...stylex.props(styles.autoGates)} aria-hidden="true">
      {[0, 1, 2].map((index) => (
        <i
          key={index}
          {...stylex.props(
            styles.autoGate,
            index < openCount ? styles.autoGateOpen : active && styles.autoGateGuarded
          )}
        />
      ))}
    </span>
  );
}

export function LodyAgentSpotlightStage({ paused }: { paused: boolean }) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();

  const [tab, setTab] = useState<StageTab>('providers');
  const [deviceId, setDeviceId] = useState<'mac' | 'server'>('mac');
  const [openaiPhase, setOpenaiPhase] = useState<OpenAIPhase>('idle');
  const [modelKey, setModelKey] = useState<'opus' | 'gpt'>('opus');
  const [effort, setEffort] = useState<'low' | 'medium' | 'high' | 'xhigh'>('high');
  const [autonomy, setAutonomy] = useState<Autonomy>('ask');
  const [sandbox, setSandbox] = useState<'read' | 'write' | 'off'>('write');
  const [plugins, setPlugins] = useState({
    codemode: true,
    github: true,
    linear: true,
    suggestions: false,
  });
  const [interacted, setInteracted] = useState(false);
  const [manualPaused, setManualPaused] = useState<boolean | null>(null);
  const [cycle, setCycle] = useState(0);
  const navScrollerRef = useRef<HTMLDivElement | null>(null);
  const tabButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const autonomyButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const activeDevice = STAGE_DEVICES.find((item) => item.id === deviceId) ?? STAGE_DEVICES[0];
  const tabsSelection = useSlidingSelection(tab);
  const autoPausedByMotion = Boolean(reducedMotion) && manualPaused !== false;
  const isUserPaused = manualPaused ?? (interacted || autoPausedByMotion);
  const effectivePaused = paused || isUserPaused;
  const stageTransition = reducedMotion ? { duration: 0 } : STAGE_TRANSITION;

  useEffect(() => {
    if (effectivePaused) return undefined;

    const timers: number[] = [];
    const at = (ms: number, fn: () => void) => {
      timers.push(window.setTimeout(fn, ms));
    };

    setTab('providers');
    setDeviceId('mac');
    setOpenaiPhase('idle');

    at(850, () => setOpenaiPhase('connecting'));
    at(1400, () => setOpenaiPhase('connected'));
    at(2350, () => setDeviceId('server'));

    at(3400, () => {
      setTab('models');
      setModelKey('opus');
      setEffort('high');
    });
    at(4400, () => setModelKey('gpt'));
    at(5250, () => setEffort('xhigh'));

    at(6800, () => {
      setTab('permissions');
      setAutonomy('ask');
      setSandbox('write');
    });
    at(7700, () => setAutonomy('smart'));
    at(8500, () => setSandbox('read'));

    at(10200, () => setCycle((value) => value + 1));

    return () => {
      for (const id of timers) window.clearTimeout(id);
    };
  }, [cycle, effectivePaused]);

  const navItems: { id: StageTab; label: string; icon: LucideIcon }[] = [
    { id: 'providers', label: t('harness.nav.providers', 'Providers'), icon: KeyRound },
    { id: 'models', label: t('harness.nav.models', 'Models'), icon: Boxes },
    { id: 'plugins', label: t('harness.nav.plugins', 'Plugins'), icon: Blocks },
    { id: 'permissions', label: t('harness.nav.permissions', 'Permissions'), icon: ShieldCheck },
    { id: 'devices', label: t('harness.nav.devices', 'Devices'), icon: MonitorSmartphone },
  ];

  const activeModel =
    modelKey === 'opus'
      ? { provider: ANTHROPIC_PROVIDER, name: 'Claude Opus 4.6' }
      : { provider: OPENAI_PROVIDER, name: 'GPT-5.4' };

  const activeTabIndex = navItems.findIndex((item) => item.id === tab);
  useEffect(() => {
    const nav = navScrollerRef.current;
    const tabEl = activeTabIndex >= 0 ? tabButtonRefs.current[activeTabIndex] : null;
    if (!nav || !tabEl || nav.scrollWidth <= nav.clientWidth) return;
    const start = tabEl.offsetLeft;
    const end = start + tabEl.offsetWidth;
    if (start < nav.scrollLeft) {
      nav.scrollLeft = start;
    } else if (end > nav.scrollLeft + nav.clientWidth) {
      nav.scrollLeft = end - nav.clientWidth;
    }
  }, [activeTabIndex]);

  const handleTabKeyDown = (index: number, event: ReactKeyboardEvent<HTMLButtonElement>) => {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (index + 1) % navItems.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (index - 1 + navItems.length) % navItems.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = navItems.length - 1;
    }
    if (nextIndex !== null) {
      event.preventDefault();
      const targetTab = navItems[nextIndex];
      if (targetTab) {
        setInteracted(true);
        setTab(targetTab.id);
        tabButtonRefs.current[nextIndex]?.focus();
      }
    }
  };

  const pauseLabel = isUserPaused
    ? t('spotlight.lodyAgent.playPreview', 'Play preview')
    : t('spotlight.lodyAgent.pausePreview', 'Pause preview');

  return (
    <div {...stylex.props(styles.sheet)}>
      <header {...stylex.props(styles.header)}>
        <h3 {...stylex.props(styles.headerTitle)}>Lody Agent</h3>
        <div {...stylex.props(styles.headerActions)}>
          <button
            type="button"
            {...stylex.props(styles.pauseBtn)}
            aria-label={pauseLabel}
            title={pauseLabel}
            aria-pressed={isUserPaused}
            onClick={() => {
              if (isUserPaused) {
                setInteracted(false);
                setManualPaused(false);
              } else {
                setManualPaused(true);
              }
            }}
          >
            {isUserPaused ? <Play size={12} /> : <Pause size={12} />}
          </button>
          <button
            type="button"
            {...stylex.props(styles.switcher)}
            onClick={() => {
              setInteracted(true);
              setDeviceId((current) => (current === 'mac' ? 'server' : 'mac'));
            }}
          >
            <span {...stylex.props(styles.switcherGlyph)}>
              <DeviceGlyph kind={activeDevice.kind} size={14} />
              <span {...stylex.props(styles.dotCorner)}>
                <StatusDot status="live" />
              </span>
            </span>
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={activeDevice.id}
                initial={reducedMotion ? false : { opacity: 0, y: 5 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reducedMotion ? undefined : { opacity: 0, y: -5 }}
                transition={stageTransition}
              >
                {activeDevice.name}
              </motion.span>
            </AnimatePresence>
            <ChevronsUpDown size={12} {...stylex.props(styles.switcherChev)} />
          </button>
        </div>
      </header>

      <div ref={navScrollerRef} {...stylex.props(styles.nav)}>
        <div
          {...stylex.props(styles.tabs)}
          ref={tabsSelection.containerRef}
          role="tablist"
          aria-label={t('harness.nav.ariaLabel', 'Lody Agent')}
        >
          <SelectionIndicator box={tabsSelection.box} animate={tabsSelection.animate} radius={7} />
          {navItems.map((item, index) => {
            const Icon = item.icon;
            const active = tab === item.id;
            const setSlideRef = tabsSelection.register(item.id);
            return (
              <button
                key={item.id}
                ref={(node) => {
                  tabButtonRefs.current[index] = node;
                  setSlideRef(node);
                }}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                {...stylex.props(styles.navItem, active && styles.navItemActive)}
                onKeyDown={(event) => handleTabKeyDown(index, event)}
                onClick={() => {
                  setInteracted(true);
                  setTab(item.id);
                }}
              >
                <Icon size={13} strokeWidth={1.9} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div {...stylex.props(styles.panelHost)}>
        <AnimatePresence initial={false}>
          {tab === 'providers' ? (
            <motion.div
              key="providers"
              {...stylex.props(styles.panelLayer, styles.card)}
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={stageTransition}
            >
              <div {...stylex.props(styles.provRow, styles.provConnected)}>
                <ProviderMark provider={ANTHROPIC_PROVIDER} size={28} />
                <div {...stylex.props(styles.provText)}>
                  <div {...stylex.props(styles.provTitleRow)}>
                    <span>Anthropic</span>
                    <span {...stylex.props(styles.tagOk)}>
                      <DrawnCheck size={10} />
                      {t('harness.providers.methodSignedIn', 'Signed in')}
                    </span>
                  </div>
                  <div {...stylex.props(styles.provSub)}>
                    {t('spotlight.lodyAgent.subAnthropic', 'Claude subscription')}
                  </div>
                </div>
                <span {...stylex.props(styles.provCount)}>
                  {t('harness.providers.modelsCountMany', '{{count}} models', { count: 4 })}
                </span>
              </div>

              <div
                {...stylex.props(
                  styles.provRow,
                  styles.ruled,
                  openaiPhase === 'connected' && styles.provConnected
                )}
                onClick={(event) => {
                  if ((event.target as HTMLElement).closest('button')) return;
                  setInteracted(true);
                  setOpenaiPhase((current) => (current === 'connected' ? 'idle' : 'connected'));
                }}
              >
                <ProviderMark provider={OPENAI_PROVIDER} size={28} />
                <div {...stylex.props(styles.provText)}>
                  <div {...stylex.props(styles.provTitleRow)}>
                    <span>OpenAI</span>
                    <AnimatePresence initial={false}>
                      {openaiPhase === 'connected' ? (
                        <motion.span
                          {...stylex.props(styles.tagOk)}
                          initial={reducedMotion ? false : { opacity: 0, scale: 0.94 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={reducedMotion ? undefined : { opacity: 0, scale: 0.94 }}
                          transition={stageTransition}
                        >
                          <DrawnCheck size={10} />
                          {t('harness.providers.methodSignedIn', 'Signed in')}
                        </motion.span>
                      ) : null}
                    </AnimatePresence>
                  </div>
                  <div {...stylex.props(styles.provSub)}>
                    {openaiPhase === 'connected'
                      ? `${t('spotlight.lodyAgent.subOpenai', 'ChatGPT subscription')} · ${t('harness.providers.modelsCountMany', '{{count}} models', { count: 3 })}`
                      : t('spotlight.lodyAgent.oauthOrKey', 'Sign-in or API key')}
                  </div>
                </div>
                {openaiPhase === 'connecting' ? (
                  <Spinner size={14} />
                ) : openaiPhase === 'connected' ? (
                  <Button
                    size="small"
                    variant="ghost"
                    onClick={(event) => {
                      event.stopPropagation();
                      setInteracted(true);
                      setOpenaiPhase('idle');
                    }}
                  >
                    {t('harness.providers.disconnect', 'Disconnect')}
                  </Button>
                ) : (
                  <Button
                    size="small"
                    variant="secondary"
                    onClick={(event) => {
                      event.stopPropagation();
                      setInteracted(true);
                      setOpenaiPhase('connected');
                    }}
                  >
                    {t('agents.authentication.signInShort', 'Sign in')}
                  </Button>
                )}
              </div>

              <div {...stylex.props(styles.provRow, styles.ruled, styles.provConnected)}>
                <ProviderMark provider={GATEWAY_PROVIDER} size={28} />
                <div {...stylex.props(styles.provText)}>
                  <div {...stylex.props(styles.provTitleRow)}>
                    <span>{t('spotlight.lodyAgent.sampleGateway', 'Custom API Gateway')}</span>
                    <span {...stylex.props(styles.tagOk)}>
                      <DrawnCheck size={10} />
                      {t('harness.providers.methodApiKey', 'API key')}
                    </span>
                  </div>
                  <div {...stylex.props(styles.provSub)}>{'https://ai-gateway.internal/v1'}</div>
                </div>
                <span {...stylex.props(styles.provCount)}>
                  {t('harness.providers.modelsCountMany', '{{count}} models', { count: 6 })}
                </span>
              </div>
            </motion.div>
          ) : null}

          {tab === 'models' ? (
            <motion.div
              key="models"
              {...stylex.props(styles.panelLayer, styles.stack)}
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={stageTransition}
            >
              <div {...stylex.props(styles.card)}>
                <div {...stylex.props(styles.settingRow)}>
                  <div {...stylex.props(styles.settingTitle)}>
                    <span>{t('harness.models.mainTitle', 'Main model')}</span>
                  </div>
                  <button
                    type="button"
                    {...stylex.props(styles.modelButton)}
                    onClick={() => {
                      setInteracted(true);
                      setModelKey((current) => (current === 'opus' ? 'gpt' : 'opus'));
                    }}
                  >
                    <ProviderMark provider={activeModel.provider} size={16} />
                    <span>{activeModel.name}</span>
                    <ChevronsUpDown size={12} {...stylex.props(styles.switcherChev)} />
                  </button>
                </div>

                <div {...stylex.props(styles.settingRow, styles.ruled)}>
                  <div {...stylex.props(styles.settingTitle)}>
                    <span>{t('harness.models.effortTitle', 'Reasoning effort')}</span>
                  </div>
                  <Segmented
                    size="sm"
                    label={t('harness.models.effortTitle', 'Reasoning effort')}
                    value={effort}
                    onChange={(next) => {
                      setInteracted(true);
                      setEffort(next);
                    }}
                    options={[
                      { id: 'low', label: t('harness.models.effortLow', 'Low') },
                      { id: 'medium', label: t('harness.models.effortMedium', 'Medium') },
                      { id: 'high', label: t('harness.models.effortHigh', 'High') },
                      { id: 'xhigh', label: t('spotlight.lodyAgent.effortMax', 'Max') },
                    ]}
                  />
                </div>

                <div {...stylex.props(styles.settingRow, styles.ruled)}>
                  <div {...stylex.props(styles.settingTitle)}>
                    <span>{t('harness.models.subagentTitle', 'Subagent model')}</span>
                  </div>
                  <span {...stylex.props(styles.provCount)}>
                    {t('harness.models.subagentPlaceholder', 'Same as the main model')}
                  </span>
                </div>
              </div>
            </motion.div>
          ) : null}

          {tab === 'permissions' ? (
            <motion.div
              key="permissions"
              {...stylex.props(styles.panelLayer, styles.stack)}
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={stageTransition}
            >
              <div
                {...stylex.props(styles.autoGrid)}
                role="radiogroup"
                aria-label={t('harness.permissions.autonomy', 'Autonomy')}
              >
                {(() => {
                  const autonomyItems = [
                    {
                      id: 'ask' as const,
                      title: t('harness.permissions.askTitle', 'Ask first'),
                      caption: t('spotlight.lodyAgent.askShort', 'Confirm every edit and command'),
                    },
                    {
                      id: 'smart' as const,
                      title: t('harness.permissions.smartTitle', 'Automatic review'),
                      caption: t('spotlight.lodyAgent.smartShort', 'Sandboxed with reviewer model'),
                    },
                    {
                      id: 'auto' as const,
                      title: t('harness.permissions.autoTitle', 'Full access'),
                      caption: t('spotlight.lodyAgent.autoShort', 'Unrestricted host execution'),
                    },
                  ] as const;

                  const handleAutonomyKeyDown = (
                    index: number,
                    event: ReactKeyboardEvent<HTMLButtonElement>
                  ) => {
                    let nextIndex: number | null = null;
                    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
                      nextIndex = (index + 1) % autonomyItems.length;
                    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
                      nextIndex = (index - 1 + autonomyItems.length) % autonomyItems.length;
                    } else if (event.key === 'Home') {
                      nextIndex = 0;
                    } else if (event.key === 'End') {
                      nextIndex = autonomyItems.length - 1;
                    }
                    if (nextIndex !== null) {
                      event.preventDefault();
                      const nextItem = autonomyItems[nextIndex];
                      if (nextItem) {
                        setInteracted(true);
                        setAutonomy(nextItem.id);
                        autonomyButtonRefs.current[nextIndex]?.focus();
                      }
                    }
                  };

                  return autonomyItems.map((item, index) => {
                    const active = autonomy === item.id;
                    return (
                      <button
                        key={item.id}
                        ref={(node) => {
                          autonomyButtonRefs.current[index] = node;
                        }}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        tabIndex={active ? 0 : -1}
                        {...stylex.props(styles.autoCard, active && styles.autoCardActive)}
                        onKeyDown={(event) => handleAutonomyKeyDown(index, event)}
                        onClick={() => {
                          setInteracted(true);
                          setAutonomy(item.id);
                        }}
                      >
                        {active ? (
                          <span {...stylex.props(styles.autoRing)} aria-hidden="true" />
                        ) : null}
                        <AutonomyBars level={item.id} active={active} />
                        <b {...stylex.props(styles.autoTitle)}>{item.title}</b>
                        <span {...stylex.props(styles.autoCaption)}>{item.caption}</span>
                      </button>
                    );
                  });
                })()}
              </div>

              <div {...stylex.props(styles.card)}>
                <div {...stylex.props(styles.settingRow)}>
                  <div {...stylex.props(styles.settingTitle)}>
                    <HardDrive size={13} {...stylex.props(styles.settingGlyph)} />
                    <span>{t('harness.permissions.fileAccess', 'File access')}</span>
                  </div>
                  <Segmented
                    size="sm"
                    label={t('harness.permissions.fileAccess', 'File access')}
                    value={sandbox}
                    onChange={(next) => {
                      setInteracted(true);
                      setSandbox(next);
                    }}
                    options={[
                      {
                        id: 'read',
                        label: t('harness.permissions.fileReadOnly', 'Read only'),
                      },
                      {
                        id: 'write',
                        label: t('harness.permissions.fileReadWrite', 'Read & write'),
                      },
                      { id: 'off', label: t('harness.permissions.fileOff', 'Off') },
                    ]}
                  />
                </div>

                <div {...stylex.props(styles.settingRow, styles.ruled)}>
                  <div {...stylex.props(styles.settingTitle)}>
                    <Globe size={13} {...stylex.props(styles.settingGlyph)} />
                    <span>{t('harness.permissions.network', 'Network')}</span>
                  </div>
                  <span {...stylex.props(styles.provCount)}>
                    {t('harness.permissions.networkOpen', 'Open')}
                  </span>
                </div>
              </div>
            </motion.div>
          ) : null}

          {tab === 'plugins' ? (
            <motion.div
              key="plugins"
              {...stylex.props(styles.panelLayer, styles.twoColGrid)}
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={stageTransition}
            >
              {(
                [
                  {
                    id: 'codemode' as const,
                    name: t('harness.plugins.codemode', 'CodeMode'),
                    sub: t('spotlight.lodyAgent.pluginCodemode', 'Chain tool calls in one script'),
                  },
                  {
                    id: 'github' as const,
                    name: 'GitHub MCP',
                    sub: t('spotlight.lodyAgent.pluginGithub', 'Workspace MCP attached by default'),
                  },
                  {
                    id: 'linear' as const,
                    name: 'Linear MCP',
                    sub: t('spotlight.lodyAgent.pluginLinear', 'Synced across paired devices'),
                  },
                  {
                    id: 'suggestions' as const,
                    name: t('harness.plugins.promptSuggestions', 'Prompt suggestions'),
                    sub: t(
                      'spotlight.lodyAgent.pluginSuggestions',
                      'Follow-up ideas after each turn'
                    ),
                  },
                ] as const
              ).map((plugin) => (
                <div key={plugin.id} {...stylex.props(styles.miniCard)}>
                  <div {...stylex.props(styles.provText)}>
                    <span {...stylex.props(styles.provTitleRow)}>{plugin.name}</span>
                    <span {...stylex.props(styles.provSub)}>{plugin.sub}</span>
                  </div>
                  <Switch
                    checked={plugins[plugin.id]}
                    label={plugin.name}
                    onChange={(next) => {
                      setInteracted(true);
                      setPlugins((current) => ({ ...current, [plugin.id]: next }));
                    }}
                  />
                </div>
              ))}
            </motion.div>
          ) : null}

          {tab === 'devices' ? (
            <motion.div
              key="devices"
              {...stylex.props(styles.panelLayer, styles.twoColGrid)}
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={stageTransition}
            >
              {STAGE_DEVICES.map((device) => (
                <button
                  key={device.id}
                  type="button"
                  aria-pressed={device.id === deviceId}
                  {...stylex.props(
                    styles.miniCard,
                    device.id === deviceId && styles.autoCardActive
                  )}
                  onClick={() => {
                    setInteracted(true);
                    setDeviceId(device.id);
                  }}
                >
                  <div {...stylex.props(styles.miniCardLead)}>
                    <span {...stylex.props(styles.miniCardGlyph)}>
                      <DeviceGlyph kind={device.kind} size={16} />
                    </span>
                    <div {...stylex.props(styles.provText)}>
                      <span {...stylex.props(styles.provTitleRow)}>{device.name}</span>
                      <span {...stylex.props(styles.provSub)}>{device.os}</span>
                    </div>
                  </div>
                  <StatusDot status="live" />
                </button>
              ))}
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>
    </div>
  );
}

export interface LodyAgentSpotlightDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfigure: () => void;
}

export function LodyAgentSpotlightDialog({
  open,
  onOpenChange,
  onConfigure,
}: LodyAgentSpotlightDialogProps) {
  const { t } = useTranslation();

  return (
    <FeatureSpotlightDialog
      open={open}
      onOpenChange={onOpenChange}
      stageHeight={304}
      stage={({ paused }) => <LodyAgentSpotlightStage paused={paused} />}
      title={t('spotlight.lodyAgent.title', 'Meet Lody Agent')}
      description={t(
        'spotlight.lodyAgent.description',
        'Lody’s native built-in agent harness. Bring your existing model subscriptions or private gateways without installing external CLIs, uniting your paired devices, workspace MCP, and sandbox review.'
      )}
      dismissLabel={t('spotlight.lodyAgent.later', 'Later')}
      primaryActionLabel={t('spotlight.lodyAgent.configure', 'Set up Lody Agent')}
      closeLabel={t('common.close', 'Close')}
      onPrimaryAction={() => {
        onOpenChange(false);
        onConfigure();
      }}
    />
  );
}
