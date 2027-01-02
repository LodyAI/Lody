/*
 * First-run setup, on the device the harness is scoped to. The pane is
 * narrower than the design's three-column page, so the rails fold into one row above the card:
 * where you are, how far the path has gone, and the one decision in front of
 * you.
 *
 * Setup writes the selected device's defaults.
 */
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { AgentSelection } from '@/components/shared';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { ArrowLeft, ArrowRight, Minus, X } from 'lucide-react';

import type { MachineId } from '@lody/shared';
import { useScopedMcpDefaults } from '@/hooks/use-scoped-mcp-defaults';
import { useWorkspaceMcpCatalog } from '@/hooks/use-workspace-mcp-catalog';

import { AUTONOMY, providerRows } from './catalog';
import { useDeviceCapabilities } from './device-capabilities';
import {
  localizeAutonomy,
  ModelsPanel,
  PermissionsPanel,
  PluginsPanel,
  ProvidersPanel,
} from './panels';
import { Button, DrawnCheck, Kbd, NoticeBanner, Spinner, soft } from './primitives';
import { parts } from './parts';
import { panelStyles as panel } from './panels.styles';
import { useActiveDevice } from './machines';
import { useSessionDefaults } from './session-defaults';
import { useSorbetState, useSorbetTarget } from './sorbet';
import { deviceSetupStep, harness, storeMirrored, useHarness } from './store';
import { setupStyles as s } from './setup.styles';

const isTouchPrimaryDevice = (): boolean => {
  if (typeof navigator !== 'undefined' && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent)) {
    return true;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(pointer: coarse)').matches;
  }
  return false;
};

const isAppleDesktopPlatform = (): boolean =>
  typeof navigator !== 'undefined' &&
  !isTouchPrimaryDevice() &&
  /Mac/i.test(navigator.platform || navigator.userAgent);

const STEP_IDS = ['providers', 'models', 'plugins', 'permissions', 'review'] as const;
type StepId = (typeof STEP_IDS)[number];

function setupSteps(t: TFunction): { id: StepId; nav: string; title: string; lede: string }[] {
  return [
    {
      id: 'providers',
      nav: t('harness.setup.providersNav', 'Sign in to a provider'),
      title: t('harness.setup.providersTitle', 'Connect a model provider'),
      lede: t('harness.setup.providersLede', 'Sign in with a subscription or paste an API key.'),
    },
    {
      id: 'models',
      nav: t('harness.setup.modelsNav', 'Choose models'),
      title: t('harness.setup.modelsTitle', 'Pick a model for each role'),
      lede: t(
        'harness.setup.modelsLede',
        'We chose sensible defaults from what you connected. Change them any time.'
      ),
    },
    {
      id: 'plugins',
      nav: t('harness.setup.pluginsNav', 'Inject plugins'),
      title: t('harness.setup.pluginsTitle', 'Choose what the agent carries'),
      lede: t(
        'harness.setup.pluginsLede',
        'Everything here is injected into each session. Watch the context cost — less is often faster.'
      ),
    },
    {
      id: 'permissions',
      nav: t('harness.setup.permissionsNav', 'Set permissions'),
      title: t('harness.setup.permissionsTitle', 'Decide what it can do alone'),
      lede: t(
        'harness.setup.permissionsLede',
        'You can loosen this per device later, e.g. full auto on a cloud sandbox.'
      ),
    },
    {
      id: 'review',
      nav: t('harness.setup.reviewNav', 'Review and check'),
      title: t('harness.setup.reviewTitle', 'Check the harness'),
      lede: t(
        'harness.setup.reviewLede',
        'Review the device’s readiness before the first real session.'
      ),
    },
  ];
}

export interface SetupProps {
  onSkip?: () => void;
  onFinish?: (target: AgentSelection) => Promise<void> | void;
}
export function Setup({ onSkip, onFinish }: SetupProps = {}) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const state = useHarness();
  const sorbet = useSorbetState();
  const { device } = useActiveDevice();
  const activeDeviceId = device?.id ?? state.activeDevice;
  const steps = setupSteps(t);
  const rawStep = deviceSetupStep(state, activeDeviceId);
  const step = Number.isInteger(rawStep) ? Math.max(0, Math.min(rawStep, steps.length - 1)) : 0;
  const [dir, setDir] = useState(1);
  const checks = useSetupChecks();
  const [reviewRevealed, setReviewRevealed] = useState(false);
  const ready = checks.every((check) => check.required === false || check.ok);
  const current = steps[step]!;
  const foot = useFootShape();

  const publishedTarget = useSorbetTarget();
  const connectedCount = Object.keys(sorbet.credentials).length;
  const availableModelsCount = sorbet.models.length;
  const connected = connectedCount > 0 || availableModelsCount > 0;
  const answered = sorbet.status === 'ready' || storeMirrored(sorbet);
  const canContinue =
    current.id === 'providers'
      ? !!publishedTarget && connected && answered
      : current.id === 'review'
        ? reviewRevealed && ready && !!publishedTarget
        : true;
  // The later steps only tune defaults, so a machine that can already answer a
  // message goes straight to one.
  const canSkipAhead = current.id === 'providers' && canContinue && ready;
  const opensChat = current.id === 'review' || canSkipAhead;

  const go = (next: number) => {
    setDir(next > step ? 1 : -1);
    harness.step(Math.max(0, Math.min(steps.length - 1, next)), activeDeviceId);
  };

  const opening = useRef(false);
  const [openError, setOpenError] = useState(false);
  const advance = async () => {
    if (!canContinue || opening.current) return;
    if (opensChat && publishedTarget) {
      opening.current = true;
      setOpenError(false);
      try {
        await onFinish?.({
          machineId: publishedTarget.machineId,
          agentId: publishedTarget.configId,
        });
        harness.finish(activeDeviceId);
      } catch {
        setOpenError(true);
      } finally {
        opening.current = false;
      }
    } else go(step + 1);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void advance();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  useEffect(() => {
    if (current.id !== 'review') setReviewRevealed(false);
  }, [current.id]);

  return (
    <div {...stylex.props(s.setup)}>
      <div {...stylex.props(s.meta)}>
        <div {...stylex.props(s.count)}>
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.span
              key={step}
              initial={reducedMotion ? false : { y: 10 * dir, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={reducedMotion ? undefined : { y: -10 * dir, opacity: 0 }}
              transition={soft}
            >
              {step + 1}
            </motion.span>
          </AnimatePresence>
          <i {...stylex.props(s.countTotal)}>/ {steps.length}</i>
        </div>

        <ol
          {...stylex.props(s.segments)}
          aria-label={t('harness.setup.progressAria', 'Setup progress')}
        >
          {steps.map((item, index) => (
            <li
              key={item.id}
              title={item.nav}
              {...stylex.props(s.segment, index <= step && s.segmentReached)}
            />
          ))}
        </ol>

        <span {...stylex.props(s.stepname)}>{current.nav}</span>

        {onSkip ? (
          <span style={{ marginInlineStart: 'auto' }}>
            <Button size="sm" variant="ghost" onClick={onSkip}>
              {t('harness.setup.skip', 'Skip for now')}
            </Button>
          </span>
        ) : null}
      </div>

      <main {...stylex.props(s.center)}>
        <div ref={foot.card} {...stylex.props(s.card)}>
          <span {...stylex.props(s.corner, s.cornerTopStart)} aria-hidden="true" />
          <span {...stylex.props(s.corner, s.cornerTopEnd)} aria-hidden="true" />
          <span {...stylex.props(s.corner, s.cornerBottomStart)} aria-hidden="true" />
          <span {...stylex.props(s.corner, s.cornerBottomEnd)} aria-hidden="true" />
          <div {...stylex.props(s.body)}>
            <div {...stylex.props(s.bodyInner)}>
              <AnimatePresence mode="popLayout" initial={false} custom={dir}>
                <motion.div
                  key={current.id}
                  custom={dir}
                  initial={reducedMotion ? false : { opacity: 0, x: 18 * dir }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={reducedMotion ? undefined : { opacity: 0, x: -18 * dir }}
                  transition={soft}
                >
                  <header {...stylex.props(s.head)}>
                    <h2 {...stylex.props(s.title)}>{current.title}</h2>
                    <p {...stylex.props(s.lede)}>{current.lede}</p>
                    {openError ? (
                      <NoticeBanner tone="danger" role="alert">
                        {t('lodyAgentSetting.openChatFailed', 'Could not open chat. Try again.')}
                      </NoticeBanner>
                    ) : null}
                  </header>
                  {current.id === 'providers' ? <ProvidersPanel /> : null}
                  {current.id === 'models' ? <ModelsPanel /> : null}
                  {current.id === 'plugins' ? <PluginsPanel /> : null}
                  {current.id === 'permissions' ? <PermissionsPanel /> : null}
                  {current.id === 'review' ? (
                    <Review
                      onEdit={go}
                      onChecked={() => setReviewRevealed(true)}
                      deviceName={
                        device
                          ? !device.name.trim() || device.unnamed
                            ? t('harness.devices.unnamed', 'Unnamed device')
                            : device.name
                          : undefined
                      }
                    />
                  ) : null}
                </motion.div>
              </AnimatePresence>
            </div>
          </div>
          <footer {...stylex.props(s.foot)}>
            <svg {...stylex.props(s.footClipDefs)} aria-hidden="true">
              <defs>
                <clipPath id={foot.clipId} clipPathUnits="userSpaceOnUse">
                  {foot.path ? <path d={foot.path} /> : null}
                </clipPath>
              </defs>
            </svg>
            <span aria-hidden="true" {...stylex.props(s.footFill, foot.docked && s.footFillAway)} />
            <span
              ref={foot.fill}
              aria-hidden="true"
              {...stylex.props(s.footFill, !foot.docked && s.footFillAway)}
              style={foot.path ? { clipPath: `url(#${foot.clipId})` } : undefined}
            />
            {step > 0 ? (
              <Button variant="ghost" onClick={() => go(step - 1)}>
                <ArrowLeft size={14} /> {t('harness.setup.back', 'Back')}
              </Button>
            ) : (
              <span {...stylex.props(s.footHint)}>
                {connectedCount > 0
                  ? t('harness.setup.connectedCount', '{{count}} connected', {
                      count: connectedCount,
                    })
                  : availableModelsCount > 0
                    ? availableModelsCount === 1
                      ? t('harness.providers.modelsCountOne', '{{count}} model', { count: 1 })
                      : t('harness.providers.modelsCountMany', '{{count}} models', {
                          count: availableModelsCount,
                        })
                    : storeMirrored(sorbet)
                      ? t('harness.setup.hintMirrored', 'Read-only view · connect on that machine')
                      : answered || sorbet.status === 'no-agent'
                        ? t('harness.setup.hintConnectOne', 'Connect one to continue')
                        : t(
                            'harness.setup.hintUnreadable',
                            'This app cannot read this machine’s connections'
                          )}
              </span>
            )}
            <span {...stylex.props(s.footActions)}>
              {canSkipAhead ? (
                <Button variant="ghost" onClick={() => go(step + 1)}>
                  {t('harness.setup.customize', 'Adjust defaults')}
                </Button>
              ) : null}
              <Button variant="primary" onClick={() => void advance()} disabled={!canContinue}>
                {opensChat
                  ? t('lodyAgentSetting.openChat', 'Open chat')
                  : t('harness.setup.continue', 'Continue')}
                {opensChat || isTouchPrimaryDevice() ? (
                  <ArrowRight size={14} />
                ) : (
                  <Kbd>{isAppleDesktopPlatform() ? '⌘↵' : 'Ctrl+↵'}</Kbd>
                )}
              </Button>
            </span>
          </footer>
        </div>
      </main>
    </div>
  );
}

/**
 * The footer's two outlines: `docked` once the bar rests on the card's bottom
 * edge, and the path that clips it to the card's own bottom corners.
 */
function useFootShape() {
  const card = useRef<HTMLDivElement | null>(null);
  const fill = useRef<HTMLSpanElement | null>(null);
  const [docked, setDocked] = useState(false);
  const [box, setBox] = useState<{ w: number; h: number; r: number } | null>(null);
  const clipId = `setup-foot-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;

  useLayoutEffect(() => {
    const dock = () => {
      const cardEl = card.current;
      const fillEl = fill.current;
      if (!cardEl || !fillEl) return;
      const gap = cardEl.getBoundingClientRect().bottom - fillEl.getBoundingClientRect().bottom;
      const nextDocked = gap <= 0.5;
      setDocked((prev) => (prev === nextDocked ? prev : nextDocked));
    };
    const shape = () => {
      const cardEl = card.current;
      const fillEl = fill.current;
      if (!cardEl || !fillEl) return;
      const rect = fillEl.getBoundingClientRect();
      const r = Number.parseFloat(getComputedStyle(cardEl).borderBottomLeftRadius);
      const nextBox = Number.isFinite(r)
        ? { w: Math.round(rect.width), h: Math.round(rect.height), r }
        : null;
      setBox((prev) =>
        prev && nextBox && prev.w === nextBox.w && prev.h === nextBox.h && prev.r === nextBox.r
          ? prev
          : nextBox
      );
    };
    dock();
    shape();
    const observer = new ResizeObserver(() => {
      shape();
      dock();
    });
    if (card.current) observer.observe(card.current);
    if (fill.current) observer.observe(fill.current);
    window.addEventListener('scroll', dock, { capture: true, passive: true });
    window.addEventListener('resize', dock);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', dock, true);
      window.removeEventListener('resize', dock);
    };
  }, []);

  return { card, fill, docked, clipId, path: box ? footClipPath(box) : null };
}

function footClipPath({ w, h, r }: { w: number; h: number; r: number }) {
  const round = (value: number) => Math.round(value * 100) / 100;
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  if (!radius) return `M0 0H${round(w)}V${round(h)}H0Z`;
  return [
    'M0 0',
    `H${round(w)}`,
    `V${round(h - radius)}`,
    `A${round(radius)} ${round(radius)} 0 0 1 ${round(w - radius)} ${round(h)}`,
    `H${round(radius)}`,
    `A${round(radius)} ${round(radius)} 0 0 1 0 ${round(h - radius)}`,
    'Z',
  ].join('');
}

/**
 * What the review step can confirm from data the page has. A check the harness
 * could not read is `unknown`, never a failure: the machine may be set up
 * behind a store this app cannot reach.
 */
type SetupCheck = { id: string; label: string; ok: boolean; unknown?: boolean; required?: boolean };

function useSetupChecks(): SetupCheck[] {
  const { t } = useTranslation();
  const sorbet = useSorbetState();
  const { device } = useActiveDevice();
  const target = useSorbetTarget();
  const capabilities = useDeviceCapabilities();
  const { synced } = useWorkspaceMcpCatalog();
  const defaults = useSessionDefaults();
  const modelReady =
    capabilities.models.length > 0 &&
    (!defaults.values.mainModel ||
      capabilities.models.some((model) => model.id === defaults.values.mainModel));
  const answered = sorbet.status === 'ready' || storeMirrored(sorbet);
  return [
    {
      id: 'online',
      label: t('harness.review.checkOnline', 'Device online'),
      ok: device?.status === 'online',
    },
    {
      id: 'agent',
      label: t('harness.review.checkAgent', 'Lody Agent set up on this device'),
      ok: !!target,
    },
    answered
      ? {
          id: 'provider',
          label: t('harness.review.checkProvider', 'A provider is connected'),
          ok: Object.keys(sorbet.credentials).length > 0 || sorbet.models.length > 0,
        }
      : {
          id: 'provider-readable',
          label: t(
            'harness.review.checkProviderReadable',
            'Provider connections readable from this app'
          ),
          ok: false,
          unknown: true,
        },
    answered
      ? {
          id: 'models',
          label: t('harness.review.checkModels', 'Models available'),
          ok: modelReady,
        }
      : {
          id: 'models-readable',
          label: t('harness.review.checkModelsReadable', 'Models readable from this app'),
          ok: false,
          unknown: true,
        },
    {
      id: 'mcp',
      label: t('harness.review.checkMcp', 'Workspace MCP servers read'),
      ok: synced,
      required: false,
    },
  ];
}

function Review({
  onEdit,
  onChecked,
  deviceName,
}: {
  onEdit: (step: number) => void;
  onChecked: () => void;
  deviceName?: string;
}) {
  const { t } = useTranslation();
  const sorbet = useSorbetState();
  const { device } = useActiveDevice();
  const capabilities = useDeviceCapabilities();
  const defaults = useSessionDefaults();
  const { servers } = useWorkspaceMcpCatalog();
  const mcpDefaults = useScopedMcpDefaults(servers, device ? (device.id as MachineId) : null);
  const checks = useSetupChecks();
  const [at, setAt] = useState(0);

  useEffect(() => {
    if (at > checks.length) return;
    if (at === checks.length) {
      onChecked();
      return;
    }
    const timer = window.setTimeout(() => setAt((index) => index + 1), at === 0 ? 300 : 160);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at]);

  const activeProviderIds = new Set([
    ...Object.keys(sorbet.credentials),
    ...sorbet.models.map((model) => model.providerId),
  ]);
  const providers = [
    ...providerRows(
      sorbet.authenticationMethods,
      [...activeProviderIds],
      sorbet.customs.map((custom) => custom.id)
    )
      .filter((p) => activeProviderIds.has(p.id))
      .map((p) => p.name.trim() || t('lodyAgentConnections.unnamedProvider', 'Unnamed provider')),
    ...sorbet.customs
      .filter((c) => activeProviderIds.has(c.id))
      .map((c) => c.name.trim() || t('lodyAgentConnections.unnamedEndpoint', 'Unnamed endpoint')),
  ];
  const providersValue = providers.length
    ? providers.join(', ')
    : sorbet.status === 'ready' || storeMirrored(sorbet)
      ? t('harness.review.noneConnected', 'None connected')
      : t('harness.review.notReadable', 'Not readable from this app');
  const agentDefaultLabel = t('harness.review.agentDefault', 'Agent default');
  const modelName = (id: string | undefined) =>
    capabilities.models.find((m) => m.id === id)?.name ?? id ?? agentDefaultLabel;
  const effort = capabilities.effortOption?.options.find(
    (option) => option.value === defaults.values.effort
  )?.name;
  const attached = servers.filter((server) => mcpDefaults.isDefaultEnabled(server.id)).length;
  const failed = checks.filter(
    (check) => check.required !== false && !check.ok && !check.unknown
  ).length;
  const unknown = checks.filter((check) => check.unknown === true).length;
  const done = at >= checks.length;
  const targetDevice = deviceName ?? t('harness.review.yourDevice', 'your device');

  const autonomyEntry = AUTONOMY.find((a) => a.id === defaults.values.autonomy);
  const autonomyTitle = autonomyEntry
    ? localizeAutonomy(autonomyEntry.id, t).title
    : agentDefaultLabel;

  const rows = [
    { step: 0, label: t('harness.nav.providers', 'Providers'), value: providersValue },
    {
      step: 1,
      label: t('harness.nav.models', 'Models'),
      value: effort
        ? t('harness.review.modelWithEffort', '{{model}} · {{effort}} effort', {
            model: modelName(defaults.values.mainModel),
            effort,
          })
        : modelName(defaults.values.mainModel),
    },
    {
      step: 2,
      label: t('harness.nav.plugins', 'Plugins'),
      value: servers.length
        ? servers.length > 1
          ? t(
              'harness.review.mcpAttachedMany',
              '{{attached}} of {{total}} MCP servers attached by default',
              { attached, total: servers.length }
            )
          : t(
              'harness.review.mcpAttachedOne',
              '{{attached}} of {{total}} MCP server attached by default',
              { attached, total: servers.length }
            )
        : t('harness.review.noMcpServers', 'No MCP servers in this workspace'),
    },
    {
      step: 3,
      label: t('harness.nav.permissions', 'Permissions'),
      value: autonomyTitle,
    },
  ];

  return (
    <div {...stylex.props(parts.panel)}>
      <dl {...stylex.props(panel.summary)}>
        {rows.map((row, index) => (
          <div
            key={row.step}
            {...stylex.props(panel.summaryRow, index > 0 && panel.summaryRowRuled)}
          >
            <dt {...stylex.props(panel.summaryTerm)}>{row.label}</dt>
            <dd {...stylex.props(panel.summaryValue)}>
              <bdi dir="auto">{row.value}</bdi>
            </dd>
            <button type="button" {...stylex.props(parts.link)} onClick={() => onEdit(row.step)}>
              {t('common.edit', 'Edit')}
            </button>
          </div>
        ))}
      </dl>

      <div {...stylex.props(panel.checks, done && !failed && !unknown && panel.checksDone)}>
        <div {...stylex.props(panel.checksHead)}>
          {!done ? (
            <>
              <Spinner size={13} />{' '}
              {t('harness.review.checkingDevice', 'Checking {{device}}', { device: targetDevice })}
            </>
          ) : failed ? (
            <>
              {t('harness.review.toFixOnDevice', '{{count}} to fix on {{device}}', {
                count: failed,
                device: targetDevice,
              })}
            </>
          ) : unknown ? (
            <>
              {t(
                'harness.review.checkedPartialOnDevice',
                'Checked what this app can see on {{device}}',
                { device: targetDevice }
              )}
            </>
          ) : (
            <>
              <span {...stylex.props(panel.checksOk)}>
                <DrawnCheck size={11} />
              </span>
              {t('harness.review.readyOnDevice', 'Ready on {{device}}', { device: targetDevice })}
            </>
          )}
          <span {...stylex.props(panel.checksCount)}>
            {checks.slice(0, at).filter((check) => check.ok).length}/{checks.length}
          </span>
        </div>
        <ul {...stylex.props(panel.checksList)}>
          {checks.map((check, index) => {
            const shown = index < at;
            const ok = shown && check.ok;
            const isUnknown =
              shown && !check.ok && (check.unknown === true || check.required === false);
            return (
              <li key={check.id} {...stylex.props(panel.checkRow, ok && panel.checkRowDone)}>
                <span {...stylex.props(panel.checkIcon, ok && panel.checkIconDone)}>
                  {ok ? (
                    <DrawnCheck size={10} />
                  ) : isUnknown ? (
                    <Minus size={10} />
                  ) : shown ? (
                    <X size={10} />
                  ) : index === at ? (
                    <Spinner size={11} />
                  ) : null}
                </span>
                {check.label}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
