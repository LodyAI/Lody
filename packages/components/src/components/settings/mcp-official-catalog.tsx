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
import { Popover } from '@lody/ui/popover';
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
  | { kind: 'ready'; toolCount: number; tools?: McpToolSummary[] }
  | { kind: 'authorization_required' }
  | { kind: 'waiting' }
  | { kind: 'failed' };

export type McpToolSummary = { name: string; description?: string };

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
  toolsHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    marginBottom: space[1.5],
  },
  toolsTitle: { fontSize: uiText.footnoteSize, fontWeight: 600, color: colors.label },
  toolsHint: { margin: 0, fontSize: uiText.footnoteSize, color: colors.secondaryLabel },
  toolsList: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    margin: 0,
    padding: 0,
    listStyle: 'none',
    maxHeight: '360px',
    overflowY: 'auto',
  },
  tool: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
  toolName: {
    fontFamily: 'var(--font-mono, ui-monospace, monospace)',
    fontSize: uiText.footnoteSize,
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  toolDescription: {
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
  },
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

/** The viewer's machines that have loaded the server, side by side; each names itself and its state on hover or focus. */
export function MachineStack({
  machines,
  command,
}: {
  machines: OfficialMcpMachineState[];
  command?: string;
}) {
  const { t } = useTranslation();
  const loaded = machines.filter((machine) => machine.state !== 'unknown');
  if (loaded.length === 0) return null;
  const shown = loaded.slice(0, MAX_MACHINES);
  const hidden = loaded.slice(MAX_MACHINES);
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
                {...stylex.props(styles.machine)}
              >
                <Monitor {...stylex.props(styles.machineGlyph)} aria-hidden="true" />
                <span
                  aria-hidden="true"
                  {...stylex.props(
                    styles.dot,
                    machine.state === 'ready' || machine.state === 'authorized'
                      ? styles.dotReady
                      : machine.state === 'unavailable'
                        ? styles.dotError
                        : styles.dotAttention
                  )}
                />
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
      return <McpToolsPopover count={local.toolCount} tools={local.tools} onRefresh={onCheck} />;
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

/**
 * "N tools" that opens, on hover or click, every tool's name and description
 * with a refresh action, so a row never grows a tool list of its own.
 */
export function McpToolsPopover({
  count,
  tools,
  refreshing = false,
  onRefresh,
}: {
  count: number;
  /** Absent when only the count is known, e.g. observed on another machine. */
  tools?: McpToolSummary[];
  refreshing?: boolean;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  const label = t('settings.mcp.official.tools', { count });
  return (
    <Popover.Root>
      <Popover.Trigger
        openOnHover
        delay={150}
        render={<Button type="button" size="small" variant="ghost" />}
      >
        {refreshing ? <Spinner size="small" aria-hidden="true" /> : null}
        {label}
      </Popover.Trigger>
      <Popover.Content align="end" width={440}>
        <div {...stylex.props(styles.toolsHead)}>
          <span {...stylex.props(styles.toolsTitle)}>{label}</span>
          <Button
            type="button"
            size="small"
            variant="ghost"
            disabled={refreshing}
            onClick={onRefresh}
          >
            {refreshing ? (
              <Spinner size="small" aria-hidden="true" />
            ) : (
              <RefreshCw {...stylex.props(catalog.iconSmall)} />
            )}
            {t('settings.mcp.tools.refresh')}
          </Button>
        </div>
        {tools === undefined ? (
          <p {...stylex.props(styles.toolsHint)}>{t('settings.mcp.tools.unlisted')}</p>
        ) : tools.length === 0 ? (
          <p {...stylex.props(styles.toolsHint)}>{t('settings.mcp.tools.empty')}</p>
        ) : (
          <ul {...stylex.props(styles.toolsList)} aria-label={t('settings.mcp.tools.label')}>
            {tools.map((tool) => (
              <li key={tool.name} {...stylex.props(styles.tool)}>
                <span {...stylex.props(styles.toolName)}>{tool.name}</span>
                {tool.description ? (
                  <span {...stylex.props(styles.toolDescription)}>{tool.description}</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Popover.Content>
    </Popover.Root>
  );
}
