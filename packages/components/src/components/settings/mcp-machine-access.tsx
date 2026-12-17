import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Badge } from '@lody/ui/badge';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import { CopyButton } from '@/ui/copy-button';
import { Section } from './form-primitives';
import { settingsMaterial as material } from './material.stylex';
import type { McpAvailability, McpMachineState } from './mcp-row-state';

const MAX_SUMMARY_MACHINES = 3;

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
  summary: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space[3],
    rowGap: '2px',
    minWidth: 0,
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
  },
  summaryItem: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    minWidth: 0,
    whiteSpace: 'nowrap',
  },
  summaryName: {
    color: colors.label,
    maxWidth: '12em',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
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

/** "Mac · Available   Tonbo · Needs sign-in", inside a row's body; it is text, never a control. */
export function McpMachineSummary({ machines }: { machines: readonly McpMachineState[] }) {
  const { t } = useTranslation();
  if (machines.length === 0) return null;
  const shown = machines.slice(0, MAX_SUMMARY_MACHINES);
  const hidden = machines.length - shown.length;
  return (
    <span {...stylex.props(styles.summary)} aria-label={t('settings.mcp.access.summaryLabel')}>
      {shown.map((machine) => (
        <span key={machine.id} {...stylex.props(styles.summaryItem)} data-machine-id={machine.id}>
          <McpAvailabilityDot state={machine.state} />
          <span {...stylex.props(styles.summaryName)}>{machine.name}</span>
          <span>{t(`settings.mcp.availability.${machine.state}`)}</span>
        </span>
      ))}
      {hidden > 0 ? (
        <span {...stylex.props(styles.summaryItem)}>
          {t('settings.mcp.access.more', { count: hidden })}
        </span>
      ) : null}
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

/**
 * Every machine of the viewer's that could run this service: its name, whether
 * it is this machine, its state with the evidence behind it, and what can be
 * done about it from here. Signing in on this machine happens in the section
 * below; another machine signs in on itself, because its credentials must
 * never leave it. A command is shown only when that machine's daemon is known
 * to accept it; otherwise the row says where sign-in has to happen.
 */
export function McpMachineAccessList({
  machines,
  signIn,
}: {
  machines: readonly McpMachineState[];
  /** Whether the service needs a sign-in or token at all. */
  signIn?: 'oauth' | 'token';
}) {
  const { t } = useTranslation();
  if (machines.length === 0) return null;
  const localName = machines.find((machine) => machine.local)?.name;
  return (
    <Section title={t('settings.mcp.access.title')} hint={t('settings.mcp.access.hint')}>
      <ul {...stylex.props(styles.list)} aria-label={t('settings.mcp.access.title')}>
        {machines.map((machine, index) => {
          const remoteNeedsSignIn =
            Boolean(signIn) && !machine.local && SIGN_IN_STATES.has(machine.state);
          const command = remoteNeedsSignIn ? machine.signInCommand : undefined;
          const remoteOnly =
            Boolean(signIn) && !machine.local && machine.state !== 'available' && !command;
          const reason =
            machine.state === 'not_reported'
              ? machine.version
                ? t('settings.mcp.access.reason.not_reported_version', {
                    machine: machine.name,
                    version: machine.version,
                  })
                : t('settings.mcp.access.reason.not_reported', { machine: machine.name })
              : t(`settings.mcp.access.reason.${machine.state}`, { machine: machine.name });
          return (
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
              <p {...stylex.props(styles.reason)}>
                {reason}
                {machine.local && signIn && machine.state !== 'available'
                  ? ` ${t('settings.mcp.access.signInHere')}`
                  : ''}
              </p>
              {remoteOnly ? (
                <p {...stylex.props(styles.note)} data-mcp-remote-sign-in="none">
                  {t(
                    remoteNeedsSignIn
                      ? 'settings.mcp.access.remoteNoCommand'
                      : 'settings.mcp.access.remoteOnly',
                    {
                      machine: machine.name,
                      local: localName ?? t('settings.mcp.access.thisMachine'),
                    }
                  )}
                </p>
              ) : null}
              {command ? (
                <>
                  <div {...stylex.props(styles.command)} data-mcp-remote-sign-in="command">
                    <span {...stylex.props(styles.code)}>{command}</span>
                    <CopyButton
                      value={command}
                      aria-label={t('settings.mcp.access.copyCommand', {
                        machine: machine.name,
                      })}
                    />
                  </div>
                  <p {...stylex.props(styles.note)}>
                    {t('settings.mcp.access.remoteNotice', { machine: machine.name })}
                  </p>
                </>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}
