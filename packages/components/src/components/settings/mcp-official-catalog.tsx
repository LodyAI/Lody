import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Monitor, Plus, RefreshCw } from 'lucide-react';
import type {
  McpMachineReadinessState,
  OfficialMcpLocale,
  OfficialMcpTemplate,
  WorkspaceMcpServerMeta,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { Tooltip } from '@lody/ui/tooltip';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import { OfficialMcpIcon } from './mcp-official-icons';
import { settingsMaterial as material } from './material.stylex';
import { settingsCatalog as catalog } from './surface';

export type OfficialMcpLocalState =
  | { kind: 'unavailable' }
  | { kind: 'unchecked' }
  | { kind: 'checking' }
  | { kind: 'ready'; toolCount: number }
  | { kind: 'authorization_required' }
  | { kind: 'waiting' }
  | { kind: 'failed' };

export type OfficialMcpMachineState = {
  id: string;
  name: string;
  state: McpMachineReadinessState | 'unknown';
  toolCount?: number;
  /** The machine this window's daemon runs on. */
  local?: boolean;
};

const MAX_MACHINES = 3;

const styles = stylex.create({
  grid: {
    display: 'grid',
    gridTemplateColumns: {
      default: 'repeat(3, minmax(0, 1fr))',
      '@media (max-width: 760px)': 'repeat(2, minmax(0, 1fr))',
      '@media (max-width: 520px)': 'minmax(0, 1fr)',
    },
    gap: space[2],
  },
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    paddingBlock: space[2],
    paddingInline: space[3],
    borderRadius: '10px',
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 4%)`,
  },
  head: { display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0 },
  identity: { display: 'flex', flexDirection: 'column', gap: '1px', flexGrow: 1, minWidth: 0 },
  publisher: { fontSize: uiText.footnoteSize, color: colors.tertiaryLabel },
  description: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
  },
  machines: { display: 'flex', alignItems: 'center', gap: '2px' },
  machine: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '22px',
    height: '22px',
    borderRadius: '6px',
    color: colors.secondaryLabel,
    cursor: 'default',
    outline: 'none',
    boxShadow: { default: 'none', ':focus-visible': `0 0 0 2px ${colors.accent}` },
  },
  machineUnknown: { color: colors.tertiaryLabel, opacity: 0.55 },
  machineGlyph: { width: '16px', height: '16px' },
  dot: {
    position: 'absolute',
    insetInlineEnd: '1px',
    insetBlockEnd: '2px',
    width: '6px',
    height: '6px',
    borderRadius: '999px',
    boxShadow: `0 0 0 1.5px ${material.groupFill}`,
  },
  dotReady: { backgroundColor: colors.success },
  dotAttention: { backgroundColor: colors.warning },
  dotError: { backgroundColor: colors.destructive },
  more: {
    marginInlineStart: '2px',
    fontSize: uiText.footnoteSize,
    color: colors.tertiaryLabel,
  },
  status: { fontSize: uiText.footnoteSize, color: colors.secondaryLabel, whiteSpace: 'nowrap' },
  statusError: { color: colors.destructive },
  tip: { display: 'flex', flexDirection: 'column', gap: '2px', maxWidth: '280px' },
  tipHint: { opacity: 0.75 },
});

/**
 * The official services as compact cards for the add dialog. A service already
 * in the workspace offers its editor instead of a second copy.
 */
export function OfficialMcpGallery({
  templates,
  added,
  onAdd,
  onOpen,
}: {
  templates: readonly OfficialMcpTemplate[];
  /** The workspace entry made from each template, by template id. */
  added: ReadonlyMap<string, WorkspaceMcpServerMeta>;
  onAdd: (template: OfficialMcpTemplate) => void;
  onOpen: (entry: WorkspaceMcpServerMeta) => void;
}) {
  const { t, i18n } = useTranslation();
  return (
    <div {...stylex.props(styles.grid)} data-testid="mcp-official-catalog">
      {templates.map((template) => {
        const entry = added.get(template.id);
        return (
          <article
            key={template.id}
            {...stylex.props(styles.card)}
            data-testid={`mcp-official-${template.id}`}
            data-added={entry ? 'true' : 'false'}
          >
            <div {...stylex.props(styles.head)}>
              <OfficialMcpIcon template={template} size={28} />
              <div {...stylex.props(styles.identity)}>
                <span {...stylex.props(catalog.name)}>{template.name}</span>
                {template.authentication === 'none' ? null : (
                  <span {...stylex.props(styles.publisher)}>
                    {t(`settings.mcp.official.auth.${template.authentication}`)}
                  </span>
                )}
              </div>
              {entry ? (
                <Button type="button" size="small" variant="ghost" onClick={() => onOpen(entry)}>
                  {t('settings.mcp.official.added')}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="small"
                  variant="secondary"
                  onClick={() => onAdd(template)}
                >
                  <Plus {...stylex.props(catalog.icon)} />
                  {t('settings.mcp.official.add')}
                </Button>
              )}
            </div>
            <p {...stylex.props(styles.description)}>
              {template.description[i18n.language as OfficialMcpLocale] ?? template.description.en}
            </p>
          </article>
        );
      })}
    </div>
  );
}

/** The viewer's machines side by side; each names itself and its state on hover or focus. */
export function MachineStack({
  machines,
  command,
}: {
  machines: OfficialMcpMachineState[];
  command?: string;
}) {
  const { t } = useTranslation();
  if (machines.length === 0) return null;
  const shown = machines.slice(0, MAX_MACHINES);
  const hidden = machines.slice(MAX_MACHINES);
  return (
    <span
      role="group"
      {...stylex.props(styles.machines)}
      aria-label={t('settings.mcp.official.machinesLabel')}
    >
      {shown.map((machine) => (
        <Tooltip.Root key={machine.id}>
          <Tooltip.Trigger
            render={
              <span
                tabIndex={0}
                aria-label={`${machine.name}: ${t(`settings.mcp.official.machineState.${machine.state}`)}`}
                data-machine-state={machine.state}
                {...stylex.props(
                  styles.machine,
                  machine.state === 'unknown' && styles.machineUnknown
                )}
              >
                <Monitor {...stylex.props(styles.machineGlyph)} aria-hidden="true" />
                {machine.state === 'unknown' ? null : (
                  <span
                    aria-hidden="true"
                    {...stylex.props(
                      styles.dot,
                      machine.state === 'ready'
                        ? styles.dotReady
                        : machine.state === 'unavailable'
                          ? styles.dotError
                          : styles.dotAttention
                    )}
                  />
                )}
              </span>
            }
          />
          <Tooltip.Content side="top">
            <MachineTip machine={machine} command={command} />
          </Tooltip.Content>
        </Tooltip.Root>
      ))}
      {hidden.length > 0 ? (
        <Tooltip.Root>
          <Tooltip.Trigger
            render={
              <span
                tabIndex={0}
                aria-label={hidden
                  .map(
                    (machine) =>
                      `${machine.name}: ${t(`settings.mcp.official.machineState.${machine.state}`)}`
                  )
                  .join(', ')}
                {...stylex.props(styles.more)}
              >
                +{hidden.length}
              </span>
            }
          />
          <Tooltip.Content side="top">
            <span {...stylex.props(styles.tip)}>
              {hidden.map((machine) => (
                <span key={machine.id}>
                  {machine.name} · {t(`settings.mcp.official.machineState.${machine.state}`)}
                </span>
              ))}
            </span>
          </Tooltip.Content>
        </Tooltip.Root>
      ) : null}
    </span>
  );
}

function MachineTip({ machine, command }: { machine: OfficialMcpMachineState; command?: string }) {
  const { t } = useTranslation();
  const state = t(`settings.mcp.official.machineState.${machine.state}`);
  const tools =
    machine.state === 'ready' && machine.toolCount !== undefined
      ? ` · ${t('settings.mcp.official.tools', { count: machine.toolCount })}`
      : '';
  return (
    <span {...stylex.props(styles.tip)}>
      <span>
        {machine.name}
        {machine.local ? ` (${t('settings.mcp.official.thisMachine')})` : ''}
      </span>
      <span>
        {state}
        {tools}
      </span>
      {command && !machine.local && machine.state !== 'ready' && machine.state !== 'authorized' ? (
        <span {...stylex.props(styles.tipHint)}>
          {t('settings.mcp.official.runOnMachine', { command })}
        </span>
      ) : null}
    </span>
  );
}

/** One short word or one action for this machine: what the user would do next. */
export function LocalAction({
  local,
  tokenTemplate,
  onAuthorize,
  onCheck,
}: {
  local: OfficialMcpLocalState;
  tokenTemplate: boolean;
  onAuthorize: () => void;
  onCheck: () => void;
}) {
  const { t } = useTranslation();
  switch (local.kind) {
    case 'unavailable':
      return null;
    case 'checking':
      return <Spinner size="small" aria-label={t('common.loading')} />;
    case 'waiting':
      return <span {...stylex.props(styles.status)}>{t('settings.mcp.official.waiting')}</span>;
    case 'ready':
      return (
        <Button
          type="button"
          size="small"
          variant="ghost"
          title={t('settings.mcp.tools.discover')}
          onClick={onCheck}
        >
          {t('settings.mcp.official.tools', { count: local.toolCount })}
          <RefreshCw {...stylex.props(catalog.iconSmall)} />
        </Button>
      );
    case 'authorization_required':
      return (
        <Button type="button" size="small" variant="secondary" onClick={onAuthorize}>
          {t(
            tokenTemplate
              ? 'settings.mcp.official.addToken'
              : 'settings.mcp.authentication.authorize'
          )}
        </Button>
      );
    case 'failed':
      return (
        <Button type="button" size="small" variant="ghost" tone="destructive" onClick={onCheck}>
          {t('settings.mcp.official.retry')}
        </Button>
      );
    case 'unchecked':
      return (
        <Button type="button" size="small" variant="ghost" onClick={onCheck}>
          {t('settings.mcp.authentication.check')}
        </Button>
      );
  }
}
