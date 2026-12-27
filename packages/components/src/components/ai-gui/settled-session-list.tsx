import { useId, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { CheckCircle2, ChevronDown, ChevronUp } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { button } from '@lody/ui/button/button.tokens.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { control, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  SessionSettledMetaSchema,
  type MessageContent,
  type SessionHistoryParsed,
  type SessionId,
  type SessionSettledMeta,
  type SessionSettledSourceSession,
  type SessionSettledTarget,
} from '@lody/shared';

import { AgentIcon } from '@/components/icons/agent-icon';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import { withClassName } from '@/lib/stylex';
import { themeColors } from '../../style/theme-colors.stylex';
import { themeFontSize, themeFontWeight, themeSpace } from '../../style/theme-scale.stylex';
import {
  useCreatedSessionIdentity,
  useOperationTargetTitle,
} from './created-session-operation-card';
import { styles as taskStyles } from './subagent-task-panel.stylex';

export const SETTLED_SESSION_COLLAPSE_LIMIT = 5;

export const parseSessionSettledMeta = (meta: unknown): SessionSettledMeta | null => {
  const parsed = SessionSettledMetaSchema.safeParse(meta);
  return parsed.success ? parsed.data : null;
};

/** Deduplicate settled targets by sessionId while preserving order and keeping the latest snapshot. */
export const deduplicateSettledTargets = (
  targets: readonly SessionSettledTarget[]
): SessionSettledTarget[] => {
  const result: SessionSettledTarget[] = [];
  const indexById = new Map<SessionId, number>();
  for (const target of targets) {
    const existingIndex = indexById.get(target.sessionId);
    if (existingIndex !== undefined) {
      result[existingIndex] = { ...result[existingIndex], ...target };
    } else {
      indexById.set(target.sessionId, result.length);
      result.push(target);
    }
  }
  return result;
};

/**
 * Pure parent-side settled-session system rows may coalesce across consecutive
 * system turns, just like `operation_progress` groups. Child-side (`sourceSession`)
 * and self-settled rows keep their own inline notice presentation.
 */
export function getSettledSessionGroup(
  message: SessionHistoryParsed,
  currentSessionId: SessionId
): SessionSettledTarget[] | null {
  if (message.role !== 'system' || message.items.length === 0) return null;
  const targets: SessionSettledTarget[] = [];
  for (const item of message.items) {
    if (item.type !== 'system_notice' || item.name !== 'session_settled') return null;
    const meta = parseSessionSettledMeta(item.meta);
    if (!meta || meta.sourceSession) return null;
    if (meta.targets.some((target) => target.sessionId === currentSessionId)) return null;
    targets.push(...meta.targets);
  }
  const deduped = deduplicateSettledTargets(targets);
  return deduped.length > 0 ? deduped : null;
}

/** Whether a single history item renders as a bordered settled-sessions card rather than an inline divider. */
export const isSettledSessionCardItem = (
  item: MessageContent,
  currentSessionId: SessionId
): boolean => {
  if (item.type !== 'system_notice' || item.name !== 'session_settled') return false;
  const meta = parseSessionSettledMeta(item.meta);
  if (!meta || meta.sourceSession) return false;
  return meta.targets.some((target) => target.sessionId !== currentSessionId);
};

const styles = stylex.create({
  headerStatic: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    width: '100%',
    height: control.small,
    margin: 0,
    paddingInline: button.paddingXSmall,
    fontFamily: 'inherit',
    fontSize: button.text,
    lineHeight: 1.35,
    fontVariantNumeric: 'tabular-nums',
    textAlign: 'start',
    userSelect: 'none',
    color: colors.secondaryLabel,
    cursor: 'default',
  },
  headerGlyphSettled: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
    color: colors.success,
    transform: 'translateY(-0.5px)',
  },
  headerText: {
    display: 'inline-flex',
    alignItems: 'center',
  },
  listCollapsed: {
    minWidth: 0,
    overflowY: 'visible',
  },
  listExpanded: {
    minWidth: 0,
  },
  cardRoot: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', minWidth: 0 },
  rowLine: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    width: '100%',
    minWidth: 0,
    lineHeight: 1,
  },
  title: {
    flexGrow: 1,
    flexShrink: 1_000_000,
    minWidth: '2em',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.label,
    textAlign: 'start',
    fontWeight: 400,
    lineHeight: 1.35,
  },
  detail: {
    minWidth: 0,
    flexShrink: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.tertiaryLabel,
    fontSize: '0.92em',
    lineHeight: 1.35,
    marginInlineEnd: space[1.5],
  },
  agent: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    flexShrink: 1,
    minWidth: '3em',
    maxWidth: '45%',
    marginInlineStart: 'auto',
    color: colors.secondaryLabel,
    lineHeight: 1,
  },
  agentIcon: {
    width: '13px',
    height: '13px',
    flexShrink: 0,
    transform: 'translateY(-0.5px)',
  },
  agentEmoji: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: '14px',
    height: '14px',
    fontSize: text.subheadlineSize,
    lineHeight: 1,
  },
  agentName: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    lineHeight: 1.35,
  },
  // Mirrors `taskStyles.panel`'s bottom `paddingBlock: space[1]` (4px) so the
  // bottom toggle row sits optically centered between the hairline and card edge.
  footerToggleWrap: {
    display: 'grid',
    minWidth: 0,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    paddingTop: space[1],
  },
  footerToggleInner: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[1],
    width: '100%',
    color: colors.secondaryLabel,
    fontWeight: 400,
    lineHeight: 1.35,
  },
  footerChevron: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
    transform: 'translateY(-0.5px)',
  },
  footerText: {
    display: 'inline-flex',
    alignItems: 'center',
  },
  // Inline dashed notice — mirrors `session_fork_origin` in `view.tsx`.
  noticeRow: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[3],
    paddingBlock: themeSpace[4],
    fontSize: themeFontSize.xs,
    lineHeight: '1.333',
    color: 'hsl(var(--muted-foreground) / 0.75)',
  },
  dashedRule: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '24px',
    minWidth: '24px',
    height: '1px',
  },
  noticeSourceRow: {
    display: 'inline-flex',
    minWidth: 0,
    alignItems: 'center',
    gap: themeSpace[1.5],
  },
  noticeGlyph: {
    width: '13px',
    height: '13px',
    flexShrink: 0,
    color: colors.success,
    transform: 'translateY(-0.5px)',
  },
  noticeText: {
    flexShrink: 0,
    lineHeight: 1.3,
  },
  noticeButton: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: themeFontWeight.medium,
    color: themeColors.mutedForeground,
    backgroundColor: 'transparent',
    borderWidth: 0,
    padding: 0,
    fontSize: 'inherit',
    lineHeight: 1.3,
    cursor: { default: 'pointer', ':disabled': 'default' },
    textUnderlineOffset: '4px',
    ':hover': {
      color: themeColors.foreground,
      textDecorationLine: 'underline',
    },
    ':disabled': {
      color: themeColors.mutedForeground,
      textDecorationLine: 'none',
    },
  },
});

function SettledSessionRow({
  target,
  onNavigateSession,
}: {
  target: SessionSettledTarget;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
}) {
  const { t } = useTranslation();
  const title = useOperationTargetTitle(target.sessionId, target.title);
  const identity = useCreatedSessionIdentity(target.sessionId);
  const agentName = identity ? (identity.roleName ?? identity.providerName) : null;
  const agentDescription = identity
    ? identity.roleName
      ? t('sessions.openedBy.agentRoleOnProvider', '{{role}} (Agent Role) · {{provider}}', {
          role: identity.roleName,
          provider: identity.providerName,
        })
      : identity.providerName
    : null;
  const deferredLabel = target.deferred
    ? t('sessions.settledHistory.deferred', 'Settles on completion')
    : null;

  return (
    <div data-settled-session-row={target.sessionId} {...stylex.props(styles.cardRoot)}>
      <Button
        variant="ghost"
        size="small"
        disabled={!onNavigateSession}
        title={agentDescription ? `${agentDescription}\n${title}` : title}
        aria-label={`${t('sessions.openedBy.viewSession', 'View session')}: ${
          agentDescription ? `${agentDescription} · ${title}` : title
        }`}
        onClick={
          onNavigateSession ? () => onNavigateSession({ sessionId: target.sessionId }) : undefined
        }
      >
        <span {...stylex.props(styles.rowLine)}>
          {/* An empty mark column: titles share the header text's rail and the
              sent/created rows' rail without repeating the header's check per row. */}
          <span aria-hidden="true" {...stylex.props(taskStyles.mark)} />
          <span {...stylex.props(styles.title)}>{title}</span>
          {deferredLabel ? (
            <span title={deferredLabel} {...stylex.props(styles.detail)}>
              {deferredLabel}
            </span>
          ) : null}
          {identity && agentName ? (
            <span
              data-settled-session-agent={identity.roleName ? 'role' : 'provider'}
              {...stylex.props(styles.agent)}
            >
              {identity.roleEmoji ? (
                <span aria-hidden="true" {...stylex.props(styles.agentEmoji)}>
                  {identity.roleEmoji}
                </span>
              ) : (
                <AgentIcon
                  cliType={identity.cliType}
                  agentType={identity.agentType}
                  brandId={identity.brandId}
                  env={identity.env}
                  className={stylex.props(styles.agentIcon).className}
                />
              )}
              <span {...stylex.props(styles.agentName)}>{agentName}</span>
            </span>
          ) : null}
        </span>
      </Button>
    </div>
  );
}

export function SettledSessionList({
  targets,
  onNavigateSession,
}: {
  targets: readonly SessionSettledTarget[];
  onNavigateSession?: (target: SessionNavigationTarget) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const deduped = deduplicateSettledTargets(targets);
  if (deduped.length === 0) return null;

  const overflowing = deduped.length > SETTLED_SESSION_COLLAPSE_LIMIT;
  const visibleTargets =
    overflowing && !expanded ? deduped.slice(0, SETTLED_SESSION_COLLAPSE_LIMIT) : deduped;
  const countLabel = t('sessions.settledHistory.count', {
    count: deduped.length,
    defaultValue: deduped.length === 1 ? 'Settled {{count}} session' : 'Settled {{count}} sessions',
  });
  const ToggleIcon = expanded ? ChevronUp : ChevronDown;
  const toggleLabel = expanded
    ? t('sessions.settledHistory.showLess', 'Show less')
    : t('sessions.settledHistory.showMore', 'Show more');

  return (
    <div data-settled-session-list="" {...stylex.props(taskStyles.panel)}>
      <div {...stylex.props(styles.headerStatic)}>
        <CheckCircle2 aria-hidden="true" {...stylex.props(styles.headerGlyphSettled)} />
        <span {...stylex.props(styles.headerText)}>{countLabel}</span>
      </div>
      <div
        id={id}
        {...withClassName(
          stylex.props(taskStyles.rows, expanded ? styles.listExpanded : styles.listCollapsed),
          expanded ? 'scrollbar-pro' : undefined
        )}
        data-vaul-no-drag=""
        tabIndex={expanded && overflowing ? 0 : undefined}
        role="region"
        aria-label={countLabel}
      >
        {visibleTargets.map((target, index) => (
          <div key={target.sessionId} {...stylex.props(index > 0 && taskStyles.rowRuled)}>
            <SettledSessionRow target={target} onNavigateSession={onNavigateSession} />
          </div>
        ))}
      </div>
      {overflowing ? (
        <div {...stylex.props(styles.footerToggleWrap)}>
          <Button
            variant="ghost"
            size="mini"
            fontSize={button.text}
            aria-expanded={expanded}
            aria-controls={id}
            onClick={() => setExpanded((value) => !value)}
          >
            <span {...stylex.props(styles.footerToggleInner)}>
              <ToggleIcon aria-hidden="true" {...stylex.props(styles.footerChevron)} />
              <span {...stylex.props(styles.footerText)}>{toggleLabel}</span>
            </span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function DashedRule() {
  return (
    <div
      {...stylex.props(styles.dashedRule)}
      style={{
        backgroundImage:
          'repeating-linear-gradient(to right, hsl(var(--border)) 0 4px, transparent 4px 7px)',
      }}
    />
  );
}

export function SessionSettledInlineNotice({
  sourceSession,
  onNavigateSession,
}: {
  sourceSession?: SessionSettledSourceSession;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
}) {
  const { t } = useTranslation();

  if (sourceSession) {
    return (
      <SessionSettledByParentNotice
        sourceSession={sourceSession}
        onNavigateSession={onNavigateSession}
      />
    );
  }

  return (
    <div data-session-settled-notice="self" {...stylex.props(styles.noticeRow)}>
      <DashedRule />
      <span {...stylex.props(styles.noticeSourceRow)}>
        <CheckCircle2 aria-hidden="true" {...stylex.props(styles.noticeGlyph)} />
        <span {...stylex.props(styles.noticeText)}>
          {t('sessions.settledHistory.selfSettled', 'Marked as settled')}
        </span>
      </span>
      <DashedRule />
    </div>
  );
}

function SessionSettledByParentNotice({
  sourceSession,
  onNavigateSession,
}: {
  sourceSession: SessionSettledSourceSession;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
}) {
  const { t } = useTranslation();
  const parentTitle = useOperationTargetTitle(sourceSession.sessionId, sourceSession.title);
  const prefix = t('sessions.settledHistory.settledByPrefix', 'Marked as settled by').trim();
  const suffix = t('sessions.settledHistory.settledBySuffix', '').trim();

  return (
    <div data-session-settled-notice="by-parent" {...stylex.props(styles.noticeRow)}>
      <DashedRule />
      <span {...stylex.props(styles.noticeSourceRow)}>
        <CheckCircle2 aria-hidden="true" {...stylex.props(styles.noticeGlyph)} />
        {prefix ? <span {...stylex.props(styles.noticeText)}>{prefix}</span> : null}
        <button
          type="button"
          title={parentTitle}
          disabled={!onNavigateSession}
          {...stylex.props(styles.noticeButton)}
          onClick={
            onNavigateSession
              ? () => onNavigateSession({ sessionId: sourceSession.sessionId })
              : undefined
          }
        >
          {parentTitle}
        </button>
        {suffix ? <span {...stylex.props(styles.noticeText)}>{suffix}</span> : null}
      </span>
      <DashedRule />
    </div>
  );
}
