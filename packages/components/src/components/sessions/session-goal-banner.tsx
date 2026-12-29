import { memo } from 'react';
import type { SessionGoalCommand, SessionGoalMessage } from '@lody/shared';
import {
  GoalActionButton,
  SessionGoalBanner as PureSessionGoalBanner,
  formatTokensCompact,
} from '@lody/views/session-goal-banner';
import { useIsMobile } from '@/hooks/use-mobile';

export { GoalActionButton, formatTokensCompact };

export type SessionGoalBannerCommandHandler = (
  command: SessionGoalCommand,
  goal: SessionGoalMessage
) => void;

export interface SessionGoalBannerProps {
  goal: SessionGoalMessage | null | undefined;
  commands?: readonly SessionGoalCommand[];
  pendingCommand?: SessionGoalCommand | null;
  onGoalCommand?: SessionGoalBannerCommandHandler;
  onDismiss?: (goal: SessionGoalMessage) => void;
}

export const SessionGoalBanner = memo(function SessionGoalBanner(props: SessionGoalBannerProps) {
  const isMobile = useIsMobile();
  return <PureSessionGoalBanner {...props} isMobile={isMobile} />;
});

SessionGoalBanner.displayName = 'SessionGoalBanner';
