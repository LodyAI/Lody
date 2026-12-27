import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Plus, RefreshCw } from 'lucide-react';
import {
  officialMcpDescription,
  type OfficialMcpAuthentication,
  type OfficialMcpTemplate,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Popover } from '@lody/ui/popover';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import {
  corner,
  duration,
  ease,
  radius,
  space,
  text as uiText,
} from '@lody/ui/tokens/scales.stylex';
import { OfficialMcpIcon } from './mcp-official-icons';
import type { McpLocalState, McpToolSummary } from './mcp-row-state';
import { settingsCatalog as catalog } from './surface';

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
    paddingBlock: '10px',
    paddingInline: space[3],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: {
      default: `color-mix(in oklab, transparent, ${colors.label} 3.5%)`,
      '@media (hover: hover)': {
        ':hover': `color-mix(in oklab, transparent, ${colors.label} 6.5%)`,
      },
    },
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  head: { display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0 },
  identity: { display: 'flex', flexDirection: 'column', gap: '1px', flexGrow: 1, minWidth: 0 },
  publisher: {
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  description: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
  },
  status: {
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
    whiteSpace: 'nowrap',
  },
  statusError: { color: colors.destructive },
  toolsHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    marginBottom: space[1.5],
  },
  toolsTitle: {
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontWeight: 600,
    color: colors.label,
  },
  toolsHint: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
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
    lineHeight: uiText.footnoteLeading,
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  toolDescription: {
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
  },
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
              {officialMcpDescription(template, i18n.language)}
            </p>
          </article>
        );
      })}
    </div>
  );
}

/** One short word or one action for this machine: what the user would do next. */
export function LocalAction({
  local,
  signIn,
  onAuthorize,
  onCheck,
}: {
  local: McpLocalState;
  /** How the service signs in, when it is an official one. */
  signIn?: OfficialMcpAuthentication;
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
            signIn === 'token'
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
  onRefresh,
}: {
  count: number;
  /** Absent when only the count is known, e.g. observed on another machine. */
  tools?: McpToolSummary[];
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
        {label}
      </Popover.Trigger>
      <Popover.Content align="end" width={440}>
        <div {...stylex.props(styles.toolsHead)}>
          <span {...stylex.props(styles.toolsTitle)}>{label}</span>
          <Button type="button" size="small" variant="ghost" onClick={onRefresh}>
            <RefreshCw {...stylex.props(catalog.iconSmall)} />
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
