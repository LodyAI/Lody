import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Monitor, Plus, RefreshCw, Settings, Trash2 } from 'lucide-react';
import type {
  McpMachineReadinessState,
  OfficialMcpLocale,
  OfficialMcpTemplate,
  WorkspaceMcpServerMeta,
} from '@lody/shared';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { Switch } from '@lody/ui/switch';
import { Tooltip } from '@lody/ui/tooltip';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import { OfficialMcpIcon } from './mcp-official-icons';
import { settingsMaterial as material } from './material.stylex';
import { settingsCatalog as catalog, settingsSurface as surface } from './surface';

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

export type OfficialMcpCardModel = {
  template: OfficialMcpTemplate;
  entry?: WorkspaceMcpServerMeta;
  local: OfficialMcpLocalState;
  machines: OfficialMcpMachineState[];
};

const MAX_MACHINES = 4;

const styles = stylex.create({
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 240px), 1fr))',
    gap: space[3],
  },
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    padding: space[3],
    marginInline: 0,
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
    minHeight: '2.6em',
  },
  footer: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    marginTop: 'auto',
    minHeight: '28px',
  },
  spacer: { flexGrow: 1 },
  defaultLabel: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[1.5],
    fontSize: uiText.footnoteSize,
    color: colors.tertiaryLabel,
    cursor: 'pointer',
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

export function OfficialMcpCatalog({
  cards,
  onAdd,
  onConfigure,
  onAuthorize,
  onCheck,
  onToggleDefault,
  onRemove,
}: {
  cards: OfficialMcpCardModel[];
  onAdd: (template: OfficialMcpTemplate) => void;
  onConfigure: (entry: WorkspaceMcpServerMeta) => void;
  onAuthorize: (entry: WorkspaceMcpServerMeta) => void;
  onCheck: (entry: WorkspaceMcpServerMeta) => void;
  onToggleDefault: (entry: WorkspaceMcpServerMeta, enabled: boolean) => void;
  onRemove: (entry: WorkspaceMcpServerMeta) => void;
}) {
  return (
    <Tooltip.Provider delay={200}>
      <div {...stylex.props(styles.grid)} data-testid="mcp-official-catalog">
        {cards.map((card) => (
          <OfficialMcpCard
            key={card.template.id}
            card={card}
            onAdd={() => onAdd(card.template)}
            onConfigure={() => card.entry && onConfigure(card.entry)}
            onAuthorize={() => card.entry && onAuthorize(card.entry)}
            onCheck={() => card.entry && onCheck(card.entry)}
            onToggleDefault={(enabled) => card.entry && onToggleDefault(card.entry, enabled)}
            onRemove={() => card.entry && onRemove(card.entry)}
          />
        ))}
      </div>
    </Tooltip.Provider>
  );
}

export function OfficialMcpCard({
  card,
  onAdd,
  onConfigure,
  onAuthorize,
  onCheck,
  onToggleDefault,
  onRemove,
}: {
  card: OfficialMcpCardModel;
  onAdd: () => void;
  onConfigure: () => void;
  onAuthorize: () => void;
  onCheck: () => void;
  onToggleDefault: (enabled: boolean) => void;
  onRemove: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { template, entry, local, machines } = card;
  const description =
    template.description[i18n.language as OfficialMcpLocale] ?? template.description.en;

  return (
    <article
      {...stylex.props(surface.card, styles.card)}
      data-testid={`mcp-official-${template.id}`}
      data-added={entry ? 'true' : 'false'}
    >
      <div {...stylex.props(styles.head)}>
        <OfficialMcpIcon template={template} />
        <div {...stylex.props(styles.identity)}>
          <span {...stylex.props(catalog.titleLine)}>
            <span {...stylex.props(catalog.name)}>{entry?.name ?? template.name}</span>
            {template.authentication === 'none' ? null : (
              <Badge>{t(`settings.mcp.official.auth.${template.authentication}`)}</Badge>
            )}
          </span>
          <span {...stylex.props(styles.publisher)}>{template.publisher}</span>
        </div>
        {entry ? (
          <label
            {...stylex.props(styles.defaultLabel)}
            title={t('settings.mcp.form.defaultEnabledHint')}
          >
            {t('settings.mcp.default')}
            <Switch
              checked={entry.enabledByDefault === true}
              aria-label={t('settings.mcp.defaultToggle', { name: entry.name })}
              onCheckedChange={onToggleDefault}
            />
          </label>
        ) : null}
      </div>
      <p {...stylex.props(styles.description)}>{description}</p>

      <div {...stylex.props(styles.footer)}>
        {entry ? (
          <>
            <MachineStack
              machines={machines}
              command={
                template.authentication === 'none'
                  ? undefined
                  : `lody mcp auth ${template.authentication === 'token' ? 'token' : 'login'} ${entry.id}`
              }
            />
            <span {...stylex.props(styles.spacer)} />
            <LocalAction
              local={local}
              tokenTemplate={template.authentication === 'token'}
              onAuthorize={onAuthorize}
              onCheck={onCheck}
            />
            <Button
              type="button"
              size="small"
              variant="ghost"
              icon
              aria-label={t('settings.mcp.authentication.settings')}
              onClick={onConfigure}
            >
              <Settings {...stylex.props(catalog.icon)} />
            </Button>
            <Button
              type="button"
              variant="ghost"
              aria-label={t('common.remove')}
              size="small"
              icon
              tone="destructive"
              onClick={onRemove}
            >
              <Trash2 {...stylex.props(catalog.icon)} />
            </Button>
          </>
        ) : (
          <>
            <span {...stylex.props(styles.spacer)} />
            <Button type="button" size="small" variant="secondary" onClick={onAdd}>
              <Plus {...stylex.props(catalog.icon)} />
              {t('settings.mcp.official.add')}
            </Button>
          </>
        )}
      </div>
    </article>
  );
}

/** The viewer's machines side by side; each names itself and its state on hover or focus. */
function MachineStack({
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
function LocalAction({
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
