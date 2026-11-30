import type { ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Plus, RefreshCw, Settings, Trash2 } from 'lucide-react';
import type {
  McpMachineReadinessState,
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
};

export type OfficialMcpCardModel = {
  template: OfficialMcpTemplate;
  entry?: WorkspaceMcpServerMeta;
  local: OfficialMcpLocalState;
  machines: OfficialMcpMachineState[];
};

const styles = stylex.create({
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 260px), 1fr))',
    gap: space[3],
  },
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    padding: space[3],
    marginInline: 0,
  },
  head: { display: 'flex', alignItems: 'flex-start', gap: space[2], minWidth: 0 },
  identity: { display: 'flex', flexDirection: 'column', gap: '2px', flexGrow: 1, minWidth: 0 },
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
  status: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
  },
  statusLine: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    columnGap: space[1.5],
    rowGap: space[1],
    minWidth: 0,
  },
  statusLabel: { flexGrow: 1, flexBasis: '10em', minWidth: 0 },
  dot: { flexShrink: 0, width: '6px', height: '6px', borderRadius: '999px' },
  dotReady: { backgroundColor: colors.success },
  dotAttention: { backgroundColor: colors.warning },
  dotError: { backgroundColor: colors.destructive },
  dotIdle: { backgroundColor: colors.tertiaryLabel },
  footer: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    marginTop: 'auto',
    flexWrap: 'wrap',
  },
  spacer: { flexGrow: 1 },
  defaultLabel: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: uiText.footnoteSize,
    color: colors.secondaryLabel,
    cursor: 'pointer',
  },
  machineList: { display: 'flex', flexDirection: 'column', gap: '2px' },
});

const dotStyle = (tone: 'ready' | 'attention' | 'error' | 'idle') =>
  tone === 'ready'
    ? styles.dotReady
    : tone === 'attention'
      ? styles.dotAttention
      : tone === 'error'
        ? styles.dotError
        : styles.dotIdle;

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
    <Tooltip.Provider delay={250}>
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
  const { t } = useTranslation();
  const { template, entry, local, machines } = card;
  const description = t(`settings.mcp.official.templates.${template.id}`, {
    defaultValue: template.description,
  });
  const authLabel = t(`settings.mcp.official.auth.${template.authentication}`);
  const ready = machines.filter((machine) => machine.state === 'ready').length;
  const tokenTemplate = template.authentication === 'token';

  return (
    <article
      {...stylex.props(surface.card, styles.card)}
      data-testid={`mcp-official-${template.id}`}
      data-added={entry ? 'true' : 'false'}
    >
      <div {...stylex.props(styles.head)}>
        <OfficialMcpIcon templateId={template.id} />
        <div {...stylex.props(styles.identity)}>
          <span {...stylex.props(catalog.titleLine)}>
            <span {...stylex.props(catalog.name)}>{entry?.name ?? template.name}</span>
            <Badge>{authLabel}</Badge>
          </span>
          <span {...stylex.props(styles.publisher)}>{template.publisher}</span>
        </div>
      </div>
      <p {...stylex.props(styles.description)}>{description}</p>

      {entry ? (
        <div {...stylex.props(styles.status)} aria-live="polite">
          <LocalStatus
            local={local}
            tokenTemplate={tokenTemplate}
            onAuthorize={onAuthorize}
            onCheck={onCheck}
          />
          {machines.length > 0 ? (
            <Tooltip.Root>
              <Tooltip.Trigger
                render={
                  <span {...stylex.props(styles.statusLine)} tabIndex={0}>
                    <span
                      {...stylex.props(
                        styles.dot,
                        dotStyle(
                          ready === machines.length ? 'ready' : ready > 0 ? 'attention' : 'idle'
                        )
                      )}
                    />
                    {t('settings.mcp.official.machines', {
                      ready,
                      total: machines.length,
                      count: machines.length,
                    })}
                  </span>
                }
              />
              <Tooltip.Content side="bottom">
                <span {...stylex.props(styles.machineList)}>
                  {machines.map((machine) => (
                    <span key={machine.id}>
                      {machine.name}: {t(`settings.mcp.official.machineState.${machine.state}`)}
                      {machine.toolCount !== undefined && machine.state === 'ready'
                        ? ` · ${t('settings.mcp.official.tools', { count: machine.toolCount })}`
                        : ''}
                    </span>
                  ))}
                  {template.authentication !== 'none' && ready < machines.length ? (
                    <span>
                      {t(
                        tokenTemplate
                          ? 'settings.mcp.official.remoteTokenHint'
                          : 'settings.mcp.official.remoteLoginHint',
                        {
                          command: `lody mcp auth ${tokenTemplate ? 'token' : 'login'} ${entry.id}`,
                        }
                      )}
                    </span>
                  ) : null}
                </span>
              </Tooltip.Content>
            </Tooltip.Root>
          ) : null}
        </div>
      ) : null}

      <div {...stylex.props(styles.footer)}>
        {entry ? (
          <>
            <label
              {...stylex.props(styles.defaultLabel)}
              title={t('settings.mcp.form.defaultEnabledHint')}
            >
              <Switch
                checked={entry.enabledByDefault === true}
                aria-label={t('settings.mcp.defaultToggle', { name: entry.name })}
                onCheckedChange={onToggleDefault}
              />
              {t('settings.mcp.default')}
            </label>
            <span {...stylex.props(styles.spacer)} />
            <Button type="button" size="small" variant="ghost" onClick={onConfigure}>
              <Settings {...stylex.props(catalog.icon)} />
              {t('settings.mcp.authentication.settings')}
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

function LocalStatus({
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
  const line = (
    tone: 'ready' | 'attention' | 'error' | 'idle',
    label: string,
    action?: ReactNode
  ) => (
    <span {...stylex.props(styles.statusLine)}>
      <span {...stylex.props(styles.dot, dotStyle(tone))} />
      <span {...stylex.props(styles.statusLabel)}>{label}</span>
      {action}
    </span>
  );
  switch (local.kind) {
    case 'unavailable':
      return line('idle', t('settings.mcp.official.local.unavailable'));
    case 'checking':
      return line('idle', t('settings.mcp.official.local.checking'), <Spinner size="small" />);
    case 'waiting':
      return line('attention', t('settings.mcp.authentication.waiting'));
    case 'ready':
      return line(
        'ready',
        t('settings.mcp.official.local.ready', { count: local.toolCount }),
        <Button
          type="button"
          size="small"
          variant="ghost"
          icon
          aria-label={t('settings.mcp.tools.discover')}
          onClick={onCheck}
        >
          <RefreshCw {...stylex.props(catalog.iconSmall)} />
        </Button>
      );
    case 'authorization_required':
      return line(
        'attention',
        t(
          tokenTemplate
            ? 'settings.mcp.official.local.tokenRequired'
            : 'settings.mcp.official.local.authorizationRequired'
        ),
        <Button type="button" size="small" variant="secondary" onClick={onAuthorize}>
          {t(
            tokenTemplate
              ? 'settings.mcp.official.addToken'
              : 'settings.mcp.authentication.authorize'
          )}
        </Button>
      );
    case 'failed':
      return line(
        'error',
        t('settings.mcp.official.local.failed'),
        <Button type="button" size="small" variant="ghost" onClick={onCheck}>
          {t('settings.mcp.official.retry')}
        </Button>
      );
    case 'unchecked':
      return line(
        'idle',
        t('settings.mcp.official.local.unchecked'),
        <Button type="button" size="small" variant="ghost" onClick={onCheck}>
          {t('settings.mcp.authentication.check')}
        </Button>
      );
  }
}
