import { memo } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  formatAgentAuthorModelDisplayName,
  getAgentRoleEmoji,
  type AgentMessageAuthor,
  type ExternalMessageAuthor,
  type BotProfile,
  type SessionId,
} from '@lody/shared';
import { MessageSquare } from 'lucide-react';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import { Popover } from '@/ui/armed-overlays';
import { AgentIcon, AGENT_BRAND_ICONS } from '@/components/icons/agent-icon';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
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
  inlineGlyph: { width: '14px', height: '14px', flexShrink: 0 },
  botTriggerButton: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.full,
    backgroundColor: 'transparent',
    cursor: 'pointer',
    transitionProperty: 'opacity',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
    ':hover': { opacity: 0.85 },
    boxShadow: { default: null, ':focus-visible': 'none' },
  },
  botAvatarFrame: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    borderRadius: radius.full,
    overflow: 'hidden',
    backgroundColor: colors.secondaryBackground,
    userSelect: 'none',
  },
  botAvatarMini: { width: '14px', height: '14px' },
  botAvatarSmall: { width: '20px', height: '20px' },
  botAvatarMedium: { width: '24px', height: '24px' },
  botAvatarLarge: { width: space[8], height: space[8] },
  botAvatarCover: {
    display: 'block',
    width: '100%',
    height: '100%',
    objectFit: 'cover',
    userSelect: 'none',
  },
  botAvatarContain: {
    display: 'block',
    width: '100%',
    height: '100%',
    objectFit: 'contain',
    userSelect: 'none',
  },
  popoverHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
  },
  agentRow: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
  },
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

const BOT_AVATAR_SIZE_STYLES = {
  mini: styles.botAvatarMini,
  small: styles.botAvatarSmall,
  medium: styles.botAvatarMedium,
  large: styles.botAvatarLarge,
} as const;

export function BotAuthorAvatar({
  avatarUrl,
  size = 'large',
}: {
  avatarUrl?: string | null;
  size?: keyof typeof BOT_AVATAR_SIZE_STYLES;
}) {
  const src = avatarUrl?.trim() || coordinatorIdleAvatarUrl;
  const isCustom = Boolean(avatarUrl?.trim());
  return (
    <span
      {...stylex.props(styles.botAvatarFrame, BOT_AVATAR_SIZE_STYLES[size])}
      data-bot-author-avatar={isCustom ? 'custom' : 'default'}
      aria-hidden="true"
    >
      <img
        src={src}
        alt=""
        draggable={false}
        {...stylex.props(isCustom ? styles.botAvatarCover : styles.botAvatarContain)}
      />
    </span>
  );
}

/** Snapshot-only leaf: no Session, Provider or Role catalog subscriptions. */
export const MessageAuthorIdentity = memo(function MessageAuthorIdentity({
  author,
  botProfile,
  onNavigateSession,
}: {
  author: AgentMessageAuthor;
  botProfile?: BotProfile | null;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
}) {
  const { t } = useTranslation();
  const contextNavigate = useSessionLinkNavigator();
  const navigate = onNavigateSession ?? contextNavigate;
  const name = botProfile?.name ?? author.role?.name ?? author.name;
  const modelDisplayName = author.model
    ? formatAgentAuthorModelDisplayName(author.model)
    : undefined;
  const BrandIcon = author.brandId ? AGENT_BRAND_ICONS[author.brandId] : undefined;
  const unknownIcon = <span>{Array.from(author.name)[0] ?? '?'}</span>;
  const agentGlyph = BrandIcon ? (
    <BrandIcon className={stylex.props(botProfile ? styles.inlineGlyph : styles.glyph).className} />
  ) : author.cliType && author.agentType ? (
    <AgentIcon
      cliType={author.cliType}
      agentType={author.agentType}
      fallback={unknownIcon}
      className={stylex.props(botProfile ? styles.inlineGlyph : styles.glyph).className}
    />
  ) : (
    unknownIcon
  );
  const icon = author.role ? getAgentRoleEmoji(author.role) : agentGlyph;
  return (
    <Popover.Root>
      <Popover.Trigger
        render={
          botProfile ? (
            <button
              type="button"
              {...stylex.props(styles.botTriggerButton)}
              aria-label={t('sessions.messageAuthor.details', 'View sender: {{name}}', { name })}
              data-message-author-bot="true"
            >
              <BotAuthorAvatar avatarUrl={botProfile.avatarUrl} size="large" />
            </button>
          ) : (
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
          )
        }
      />
      <Popover.Content>
        <div {...stylex.props(styles.details)}>
          {botProfile ? (
            <div {...stylex.props(styles.popoverHeader)}>
              <BotAuthorAvatar avatarUrl={botProfile.avatarUrl} size="medium" />
              <strong {...stylex.props(styles.title)}>{botProfile.name}</strong>
            </div>
          ) : (
            <strong {...stylex.props(styles.title)}>{name}</strong>
          )}
          {botProfile ? (
            <>
              {author.role ? (
                <span>
                  {t('sessions.messageAuthor.role', 'Role: {{role}}', {
                    role: `${getAgentRoleEmoji(author.role)} ${author.role.name}`,
                  })}
                </span>
              ) : null}
              <span {...stylex.props(styles.agentRow)}>
                {agentGlyph}
                <span>
                  {t('sessions.messageAuthor.agent', 'Agent: {{agent}}', {
                    agent: author.name,
                  })}
                </span>
              </span>
            </>
          ) : author.role ? (
            <span {...stylex.props(styles.muted)}>{author.name}</span>
          ) : null}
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
