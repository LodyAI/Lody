/* Small display parts shared by the stage: agent marks, member avatars, status
   marks and template filling. Built on `@lody/ui`; nothing here imports the app. */

import * as stylex from '@stylexjs/stylex';
import { Check, GitMerge, GitPullRequest, Hand } from 'lucide-react';
import { Avatar } from '@lody/ui/avatar';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { LANDING_AGENTS } from '../landing-agents.generated';
import { STAGE_MEMBERS, type StageAgent, type StageRowStatus } from './scenario';

const MARKS = new Map(LANDING_AGENTS.map((agent) => [agent.id, agent]));

export function agentName(agent: StageAgent): string {
  return MARKS.get(agent)?.name ?? agent;
}

export function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => String(vars[key] ?? ''));
}

const styles = stylex.create({
  mark: {
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    color: colors.secondaryLabel,
  },
  markSize: (size: number) => ({ width: size, height: size }),
  status: {
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: 14,
    height: 14,
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 9999,
    backgroundColor: colors.accent,
  },
  warning: { color: colors.warning },
  success: { color: colors.success },
  merged: { color: 'hsl(262 70% 64%)' },
  muted: { color: colors.tertiaryLabel },
});

export function AgentMark({ agent, size = 12 }: { agent: StageAgent; size?: number }) {
  const mark = MARKS.get(agent);
  return (
    <span
      {...stylex.props(styles.mark, styles.markSize(size))}
      aria-hidden="true"
      // Registry marks are trusted build-time assets.
      dangerouslySetInnerHTML={{
        __html: mark?.svg.replace('<svg', `<svg width="${size}" height="${size}"`) ?? '',
      }}
    />
  );
}

export function MemberAvatar({
  member,
  size = 'mini',
}: {
  member: string;
  size?: 'mini' | 'small' | 'medium';
}) {
  const person = STAGE_MEMBERS[member];
  if (!person) return null;
  return (
    <Avatar.Root size={size} aria-label={person.name}>
      <Avatar.Fallback
        style={{ backgroundColor: `hsl(${person.hue} 55% 46%)`, color: 'hsl(0 0% 100%)' }}
      >
        {person.initials.slice(0, 1)}
      </Avatar.Fallback>
    </Avatar.Root>
  );
}

export function StatusMark({ status }: { status: StageRowStatus }) {
  return (
    <span {...stylex.props(styles.status)}>
      {status === 'running' ? (
        <Spinner size="small" label="Running" />
      ) : status === 'attention' ? (
        <Hand size={13} {...stylex.props(styles.warning)} />
      ) : status === 'unread' ? (
        <span {...stylex.props(styles.dot)} />
      ) : status === 'pr-open' ? (
        <GitPullRequest size={13} {...stylex.props(styles.success)} />
      ) : status === 'pr-merged' ? (
        <GitMerge size={13} {...stylex.props(styles.merged)} />
      ) : (
        <Check size={13} {...stylex.props(styles.muted)} />
      )}
    </span>
  );
}
