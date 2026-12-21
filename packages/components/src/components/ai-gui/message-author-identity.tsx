import { memo } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import {
  formatAgentAuthorModelDisplayName,
  getAgentRoleEmoji,
  type AgentMessageAuthor,
  type ExternalMessageAuthor,
  type SessionId,
} from '@lody/shared';
import { MessageSquare } from 'lucide-react';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import { Popover } from '@/ui/armed-overlays';
import { AgentIcon, AGENT_BRAND_ICONS } from '@/components/icons/agent-icon';
import { useSessionLinkNavigator } from './session-link-context';

const styles = stylex.create({
  icon: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: space[6],
    height: space[6],
    fontSize: text.titleSize,
  },
  glyph: { width: '1em', height: '1em' },
  details: {
    display: 'grid',
    gap: space[1],
    maxWidth: '20em',
    overflowWrap: 'anywhere',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  title: { fontSize: text.subheadlineSize, lineHeight: text.subheadlineLeading, fontWeight: 600 },
  muted: { color: colors.secondaryLabel, fontSize: text.captionSize },
});

/** Snapshot-only leaf: no Session, Provider or Role catalog subscriptions. */
export const MessageAuthorIdentity = memo(function MessageAuthorIdentity({
  author,
  onNavigateSession,
}: {
  author: AgentMessageAuthor;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
}) {
  const { t } = useTranslation();
  const contextNavigate = useSessionLinkNavigator();
  const navigate = onNavigateSession ?? contextNavigate;
  const name = author.role?.name ?? author.name;
  const modelDisplayName = author.model
    ? formatAgentAuthorModelDisplayName(author.model)
    : undefined;
  const BrandIcon = author.brandId ? AGENT_BRAND_ICONS[author.brandId] : undefined;
  const unknownIcon = <span>{Array.from(author.name)[0] ?? '?'}</span>;
  const icon = author.role ? (
    getAgentRoleEmoji(author.role)
  ) : BrandIcon ? (
    <BrandIcon className={stylex.props(styles.glyph).className} />
  ) : author.cliType && author.agentType ? (
    <AgentIcon
      cliType={author.cliType}
      agentType={author.agentType}
      fallback={unknownIcon}
      className={stylex.props(styles.glyph).className}
    />
  ) : (
    unknownIcon
  );
  return (
    <Popover.Root>
      <Popover.Trigger
        render={
          <Button
            variant="ghost"
            size="small"
            icon
            aria-label={t('sessions.messageAuthor.details', 'View sender: {{name}}', { name })}
          >
            <span {...stylex.props(styles.icon)} aria-hidden="true">
              {icon}
            </span>
          </Button>
        }
      />
      <Popover.Content>
        <div {...stylex.props(styles.details)}>
          <strong {...stylex.props(styles.title)}>{name}</strong>
          {author.role ? <span {...stylex.props(styles.muted)}>{author.name}</span> : null}
          {author.model && modelDisplayName ? (
            <span title={modelDisplayName !== author.model.id ? author.model.id : undefined}>
              {t(
                author.model.source === 'runtime'
                  ? 'sessions.messageAuthor.model'
                  : 'sessions.messageAuthor.configuredModel',
                author.model.source === 'runtime'
                  ? 'Model: {{model}}'
                  : 'Configured model: {{model}}',
                { model: modelDisplayName }
              )}
            </span>
          ) : null}
          {author.reasoningEffort ? (
            <span>
              {t('sessions.messageAuthor.reasoning', 'Reasoning: {{value}}', {
                value: author.reasoningEffort,
              })}
            </span>
          ) : null}
          {author.fastMode !== undefined ? (
            <span>
              {t('sessions.messageAuthor.fast', 'Fast mode: {{value}}', {
                value: t(
                  author.fastMode ? 'sessions.messageAuthor.on' : 'sessions.messageAuthor.off',
                  author.fastMode ? 'On' : 'Off'
                ),
              })}
            </span>
          ) : null}
          {author.planMode !== undefined ? (
            <span>
              {t('sessions.messageAuthor.plan', 'Plan mode: {{value}}', {
                value: t(
                  author.planMode ? 'sessions.messageAuthor.on' : 'sessions.messageAuthor.off',
                  author.planMode ? 'On' : 'Off'
                ),
              })}
            </span>
          ) : null}
          {navigate ? (
            <Button
              variant="link"
              size="mini"
              onClick={() => navigate({ sessionId: author.sessionId as SessionId })}
            >
              {t('sessions.messageAuthor.source', 'Open source conversation')}
            </Button>
          ) : null}
        </div>
      </Popover.Content>
    </Popover.Root>
  );
});

type ExternalAuthorTranslator = {
  (
    key: 'sessions.messageAuthor.fromExternal',
    defaultValue: 'From {{source}}',
    options: { source: string }
  ): string;
  (key: 'sessions.messageAuthor.externalMessage', defaultValue: 'External message'): string;
};

export function formatExternalAuthorOrigin(
  t: ExternalAuthorTranslator,
  author: Pick<ExternalMessageAuthor, 'source' | 'label' | 'artifact'>
): {
  hasExplicitLabel: boolean;
  sourceName: string;
  originLabel: string;
  sourceWithArtifact: string;
  originWithArtifact: string;
} {
  const explicitLabel = author.label?.trim() || undefined;
  const sourceName =
    explicitLabel ?? t('sessions.messageAuthor.externalMessage', 'External message');
  const originLabel = explicitLabel
    ? t('sessions.messageAuthor.fromExternal', 'From {{source}}', {
        source: explicitLabel,
      })
    : sourceName;
  return {
    hasExplicitLabel: Boolean(explicitLabel),
    sourceName,
    originLabel,
    sourceWithArtifact: author.artifact ? `${sourceName} · ${author.artifact}` : sourceName,
    originWithArtifact: author.artifact ? `${originLabel} · ${author.artifact}` : originLabel,
  };
}

/** External-host inputs show their own origin/artifact popover and never fetch or expose human profiles. */
export const ExternalMessageAuthorIdentity = memo(function ExternalMessageAuthorIdentity({
  author,
}: {
  author: ExternalMessageAuthor;
}) {
  const { t } = useTranslation();
  const { hasExplicitLabel, sourceName, originLabel } = formatExternalAuthorOrigin(t, author);

  return (
    <Popover.Root>
      <Popover.Trigger
        render={
          <Button
            variant="ghost"
            size="small"
            icon
            aria-label={
              hasExplicitLabel
                ? t('sessions.messageAuthor.externalDetails', 'View external source: {{source}}', {
                    source: sourceName,
                  })
                : t(
                    'sessions.messageAuthor.externalDefaultDetails',
                    'View external message details'
                  )
            }
          >
            <span {...stylex.props(styles.icon)} aria-hidden="true">
              <MessageSquare className={stylex.props(styles.glyph).className} strokeWidth={1.75} />
            </span>
          </Button>
        }
      />
      <Popover.Content>
        <div {...stylex.props(styles.details)}>
          <strong {...stylex.props(styles.title)}>{originLabel}</strong>
          {author.artifact ? (
            <span {...stylex.props(styles.muted)}>
              {t('sessions.messageAuthor.externalArtifact', 'Artifact: {{artifact}}', {
                artifact: author.artifact,
              })}
            </span>
          ) : null}
        </div>
      </Popover.Content>
    </Popover.Root>
  );
});
