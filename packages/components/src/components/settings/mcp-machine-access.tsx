import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Badge } from '@lody/ui/badge';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import type { ReactNode } from 'react';
import { CopyButton } from '@/ui/copy-button';
import { CollapsibleSection, Section } from './form-primitives';
import { settingsMaterial as material } from './material.stylex';
import type { McpAvailability, McpMachineState } from './mcp-row-state';

const styles = stylex.create({
  dot: {
    flexShrink: 0,
    width: '7px',
    height: '7px',
    borderRadius: '999px',
    backgroundColor: colors.tertiaryLabel,
  },
  dotReady: { backgroundColor: colors.success },
  dotAttention: { backgroundColor: colors.warning },
  dotError: { backgroundColor: colors.destructive },
  dotOffline: {
    backgroundColor: 'transparent',
    boxShadow: `inset 0 0 0 1.5px ${colors.tertiaryLabel}`,
  },
  /** One row's state on the selected machine: the line a reader looks for first. */
  here: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: 1.375,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  hereReady: { color: colors.success },
  hereAttention: { color: colors.warning },
  hereError: { color: colors.destructive },
  hereHint: { fontWeight: 400, color: colors.tertiaryLabel },
  headline: {
    margin: 0,
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: uiText.bodySize,
    lineHeight: 1.4,
    fontWeight: 500,
    color: colors.label,
  },
  current: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingBlock: space[3],
    paddingInline: space[3],
    borderRadius: '10px',
    backgroundColor: material.groupFill,
  },
  list: {
    display: 'flex',
    flexDirection: 'column',
    margin: 0,
    padding: 0,
    listStyle: 'none',
    borderRadius: '10px',
    backgroundColor: material.groupFill,
  },
  item: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    paddingBlock: space[2],
    paddingInline: space[3],
  },
  itemRuled: { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: colors.separator },
  head: { display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0 },
  name: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.bodySize,
    color: colors.label,
  },
  state: {
    marginInlineStart: 'auto',
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    flexShrink: 0,
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
  },
  reason: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: 1.4,
    color: colors.secondaryLabel,
  },
  command: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    paddingBlock: space[1],
    paddingInline: space[2],
    borderRadius: '6px',
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 5%)`,
  },
  code: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: 'var(--font-mono, ui-monospace, monospace)',
    fontSize: uiText.footnoteSize,
    color: colors.label,
  },
  note: { margin: 0, fontSize: uiText.captionSize, lineHeight: 1.4, color: colors.tertiaryLabel },
});

type Tone = 'ready' | 'attention' | 'error' | 'offline' | 'neutral';

export function mcpAvailabilityTone(state: McpAvailability): Tone {
  return availabilityTone(state);
}

function availabilityTone(state: McpAvailability): Tone {
  switch (state) {
    case 'available':
      return 'ready';
    case 'needs_sign_in':
    case 'expired':
    case 'waiting':
    case 'identity_unverified':
      return 'attention';
    case 'connection_failed':
      return 'error';
    case 'offline':
      return 'offline';
    default:
      return 'neutral';
  }
}

/** One machine's state for one service as a coloured dot; the label carries the meaning. */
export function McpAvailabilityDot({ state }: { state: McpAvailability }) {
  const tone = mcpAvailabilityTone(state);
  return (
    <span
      aria-hidden="true"
      data-mcp-availability={state}
      {...stylex.props(
        styles.dot,
        tone === 'ready' && styles.dotReady,
        tone === 'attention' && styles.dotAttention,
        tone === 'error' && styles.dotError,
        tone === 'offline' && styles.dotOffline
      )}
    />
  );
}

/**
 * The selected machine's state for one service, as the row's one status line.
 * A tool count appears only when this machine actually listed the tools.
 */
export function McpHereStatus({
  machine,
  hint,
}: {
  machine: McpMachineState;
  /** A few words on what to do next, e.g. where sign-in has to happen. */
  hint?: string;
}) {
  const { t } = useTranslation();
  const tone = availabilityTone(machine.state);
  return (
    <span
      data-mcp-here={machine.state}
      data-machine-id={machine.id}
      {...stylex.props(
        styles.here,
        tone === 'ready' && styles.hereReady,
        tone === 'attention' && styles.hereAttention,
        tone === 'error' && styles.hereError
      )}
    >
      <McpAvailabilityDot state={machine.state} />
      <span>
        {machine.state === 'available' && machine.toolCount !== undefined && !machine.local
          ? `${t('settings.mcp.availability.available')} · ${t('settings.mcp.official.tools', { count: machine.toolCount })}`
          : t(`settings.mcp.availability.${machine.state}`)}
      </span>
      {hint ? <span {...stylex.props(styles.hereHint)}>· {hint}</span> : null}
    </span>
  );
}

/** Remote states in which signing that machine in is the next step. */
const SIGN_IN_STATES: ReadonlySet<McpAvailability> = new Set([
  'needs_sign_in',
  'expired',
  'unchecked',
  'stale',
  'signed_in',
]);

/** Why a machine is in its state, in the reader's words. */
function reasonFor(machine: McpMachineState, t: ReturnType<typeof useTranslation>['t']): string {
  if (machine.state === 'not_reported')
    return machine.version
      ? t('settings.mcp.access.reason.not_reported_version', {
          machine: machine.name,
          version: machine.version,
        })
      : t('settings.mcp.access.reason.not_reported', { machine: machine.name });
  return t(`settings.mcp.access.reason.${machine.state}`, { machine: machine.name });
}

/**
 * Where another machine signs in: a command only when its daemon is known to
 * accept it, otherwise a sentence that says signing in here does not help.
 */
function RemoteSignIn({
  machine,
  signIn,
  localName,
}: {
  machine: McpMachineState;
  signIn?: 'oauth' | 'token';
  localName: string;
}) {
  const { t } = useTranslation();
  if (!signIn || machine.local || machine.state === 'available') return null;
  const remoteNeedsSignIn = SIGN_IN_STATES.has(machine.state);
  const command = remoteNeedsSignIn ? machine.signInCommand : undefined;
  if (command)
    return (
      <>
        <div {...stylex.props(styles.command)} data-mcp-remote-sign-in="command">
          <span {...stylex.props(styles.code)}>{command}</span>
          <CopyButton
            value={command}
            aria-label={t('settings.mcp.access.copyCommand', { machine: machine.name })}
          />
        </div>
        <p {...stylex.props(styles.note)}>
          {t('settings.mcp.access.remoteNotice', { machine: machine.name })}
        </p>
      </>
    );
  if (!remoteNeedsSignIn && machine.state !== 'not_reported') return null;
  return (
    <p {...stylex.props(styles.note)} data-mcp-remote-sign-in="none">
      {t(
        remoteNeedsSignIn
          ? 'settings.mcp.access.remoteNoCommand'
          : 'settings.mcp.access.remoteOnly',
        { machine: machine.name, local: localName }
      )}
    </p>
  );
}

/**
 * A service's detail, read from the machine the settings page is looking at:
 * that machine's result, why, and what can be done there first. Other
 * machines are a folded comparison, and this machine's own sign-in panel
 * (`localPanel`) leads only when this machine is the one selected; looking at
 * another machine, it sits with this machine's row in the comparison, because
 * signing in here never makes a service available there.
 */
export function McpMachineDetail({
  serverName,
  current,
  others,
  signIn,
  localPanel,
}: {
  serverName: string;
  current: McpMachineState | undefined;
  others: readonly McpMachineState[];
  /** Whether the service needs a sign-in or token at all. */
  signIn?: 'oauth' | 'token';
  /** This machine's sign-in and check controls. */
  localPanel?: ReactNode;
}) {
  const { t } = useTranslation();
  const localName =
    [current, ...others].find((machine) => machine?.local)?.name ??
    t('settings.mcp.access.thisMachine');
  const localOther = others.some((machine) => machine.local);
  return (
    <>
      {current ? (
        <Section
          title={t('settings.mcp.here.title', { machine: current.name })}
          hint={t('settings.mcp.here.scope')}
        >
          <div
            {...stylex.props(styles.current)}
            data-mcp-current-machine={current.id}
            data-mcp-availability={current.state}
          >
            <p {...stylex.props(styles.headline)}>
              <McpAvailabilityDot state={current.state} />
              <span>
                {t(`settings.mcp.here.${current.state}`, {
                  machine: current.name,
                  server: serverName,
                })}
              </span>
              {current.local ? <Badge>{t('settings.mcp.access.thisMachine')}</Badge> : null}
            </p>
            <p {...stylex.props(styles.reason)}>
              {current.state === 'available' && current.toolCount !== undefined
                ? t('settings.mcp.here.tools', {
                    machine: current.name,
                    count: current.toolCount,
                  })
                : reasonFor(current, t)}
            </p>
            <RemoteSignIn machine={current} signIn={signIn} localName={localName} />
          </div>
          {current.local ? localPanel : null}
        </Section>
      ) : current === undefined && localPanel ? (
        localPanel
      ) : null}
      {current && others.length > 0 ? (
        <CollapsibleSection
          title={t('settings.mcp.here.others')}
          count={others.length}
          defaultOpen={false}
        >
          <ul {...stylex.props(styles.list)} aria-label={t('settings.mcp.here.others')}>
            {others.map((machine, index) => (
              <li
                key={machine.id}
                data-machine-id={machine.id}
                data-mcp-availability={machine.state}
                {...stylex.props(styles.item, index > 0 && styles.itemRuled)}
              >
                <div {...stylex.props(styles.head)}>
                  <span {...stylex.props(styles.name)}>{machine.name}</span>
                  {machine.local ? <Badge>{t('settings.mcp.access.thisMachine')}</Badge> : null}
                  <span {...stylex.props(styles.state)}>
                    <McpAvailabilityDot state={machine.state} />
                    {machine.state === 'available' && machine.toolCount !== undefined
                      ? `${t('settings.mcp.availability.available')} · ${t('settings.mcp.official.tools', { count: machine.toolCount })}`
                      : t(`settings.mcp.availability.${machine.state}`)}
                  </span>
                </div>
                <p {...stylex.props(styles.reason)}>{reasonFor(machine, t)}</p>
                <RemoteSignIn machine={machine} signIn={signIn} localName={localName} />
              </li>
            ))}
          </ul>
          {localOther && localPanel ? localPanel : null}
        </CollapsibleSection>
      ) : null}
    </>
  );
}
