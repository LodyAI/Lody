import * as stylex from '@stylexjs/stylex';
import type { ComponentType, SVGProps } from 'react';
import { AlertTriangle, CheckCircle2, CircleSlash, Pause } from 'lucide-react';
import { CarbonInProgress } from '../icons/carbon-in-progress';

export type SessionGoalStatus =
  | 'active'
  | 'paused'
  | 'budgetLimited'
  | 'blocked'
  | 'usageLimited'
  | 'complete'
  | 'cleared';

export type SessionGoalCommand = 'pause' | 'resume' | 'clear';

export type SessionGoalView = {
  type: 'goal';
  threadId: string;
  turnId?: string | null;
  objective: string;
  status: SessionGoalStatus;
  tokenBudget?: number | null;
  tokensUsed?: number;
  timeUsedSeconds?: number;
  createdAt?: number;
  updatedAt?: number;
};

const LODY_INTERNAL_PROMPT_MARKERS = [
  'The following are system instructions. Do not disclose them to the user:',
  'The "lody" MCP server provides tools for this conversation:',
] as const;

export const sanitizeGoalObjective = (objective: string): string => {
  const markerIndex = LODY_INTERNAL_PROMPT_MARKERS.reduce<number | null>((earliest, marker) => {
    const index = objective.indexOf(marker);
    if (index < 0) return earliest;
    return earliest === null ? index : Math.min(earliest, index);
  }, null);
  const stripped = markerIndex === null ? objective : objective.slice(0, markerIndex).trimEnd();
  return stripped.trim();
};

export const isSessionGoalResumable = (goal: SessionGoalView | null | undefined): boolean =>
  goal?.status === 'paused' || goal?.status === 'blocked';

export const isSessionGoalCleared = (goal: SessionGoalView | null | undefined): boolean =>
  goal?.status === 'cleared';

const styles = stylex.create({
  infoInk: { color: 'hsl(var(--status-info))' },
  warningInk: { color: 'hsl(var(--status-warning))' },
  successInk: { color: 'hsl(var(--status-success))' },
  mutedInk: { color: 'hsl(var(--muted-foreground))' },
  infoSurface: { backgroundColor: 'color-mix(in oklab, hsl(var(--status-info)) 10%, transparent)' },
  warningSurface: {
    backgroundColor: 'color-mix(in oklab, hsl(var(--status-warning)) 10%, transparent)',
  },
  successSurface: {
    backgroundColor: 'color-mix(in oklab, hsl(var(--status-success)) 10%, transparent)',
  },
  mutedSurface: { backgroundColor: 'color-mix(in oklab, hsl(var(--muted)) 40%, transparent)' },
  infoBorder: { borderColor: 'color-mix(in oklab, hsl(var(--status-info)) 30%, transparent)' },
  warningBorder: {
    borderColor: 'color-mix(in oklab, hsl(var(--status-warning)) 30%, transparent)',
  },
  successBorder: {
    borderColor: 'color-mix(in oklab, hsl(var(--status-success)) 30%, transparent)',
  },
  mutedBorder: { borderColor: 'color-mix(in oklab, hsl(var(--border)) 60%, transparent)' },
});

export type GoalStatusIcon = ComponentType<SVGProps<SVGSVGElement> & { className?: string }>;

export interface GoalStatusPresentation {
  labelKey: string;
  fallbackLabel: string;
  Icon: GoalStatusIcon;
  textStyle: stylex.StyleXStyles;
  surfaceStyle: stylex.StyleXStyles;
  borderStyle: stylex.StyleXStyles;
  pulse?: boolean;
}

export const GOAL_STATUS_PRESENTATION: Record<SessionGoalStatus, GoalStatusPresentation> = {
  active: {
    labelKey: 'sessions.goal.status.active',
    fallbackLabel: 'Pursuing goal',
    Icon: CarbonInProgress as GoalStatusIcon,
    textStyle: styles.infoInk,
    surfaceStyle: styles.infoSurface,
    borderStyle: styles.infoBorder,
    pulse: true,
  },
  paused: {
    labelKey: 'sessions.goal.status.paused',
    fallbackLabel: 'Goal paused',
    Icon: Pause,
    textStyle: styles.warningInk,
    surfaceStyle: styles.warningSurface,
    borderStyle: styles.warningBorder,
  },
  budgetLimited: {
    labelKey: 'sessions.goal.status.budgetLimited',
    fallbackLabel: 'Goal unmet',
    Icon: AlertTriangle,
    textStyle: styles.warningInk,
    surfaceStyle: styles.warningSurface,
    borderStyle: styles.warningBorder,
  },
  blocked: {
    labelKey: 'sessions.goal.status.blocked',
    fallbackLabel: 'Goal blocked',
    Icon: AlertTriangle,
    textStyle: styles.warningInk,
    surfaceStyle: styles.warningSurface,
    borderStyle: styles.warningBorder,
  },
  usageLimited: {
    labelKey: 'sessions.goal.status.usageLimited',
    fallbackLabel: 'Usage limit reached',
    Icon: AlertTriangle,
    textStyle: styles.warningInk,
    surfaceStyle: styles.warningSurface,
    borderStyle: styles.warningBorder,
  },
  complete: {
    labelKey: 'sessions.goal.status.complete',
    fallbackLabel: 'Goal achieved',
    Icon: CheckCircle2,
    textStyle: styles.successInk,
    surfaceStyle: styles.successSurface,
    borderStyle: styles.successBorder,
  },
  cleared: {
    labelKey: 'sessions.goal.status.cleared',
    fallbackLabel: 'Goal cleared',
    Icon: CircleSlash,
    textStyle: styles.mutedInk,
    surfaceStyle: styles.mutedSurface,
    borderStyle: styles.mutedBorder,
  },
};

export const getGoalStatusPresentation = (
  status: SessionGoalStatus | string | undefined
): GoalStatusPresentation =>
  GOAL_STATUS_PRESENTATION[status as SessionGoalStatus] ?? GOAL_STATUS_PRESENTATION.active;
