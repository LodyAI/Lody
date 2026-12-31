import { memo, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import type { DesktopComposerFooterBudget } from '@/lib/session-usage';
import { useDesktopComposerFooterBudget } from './use-desktop-composer-footer-budget';

/**
 * Isolates `useDesktopComposerFooterBudget` in a small leaf component so
 * container-width updates only re-render the footer strip and usage popover,
 * never the enclosing `ChatLanding` or `SessionChatInputArea` tree.
 */
export const DesktopComposerFooterStrip = memo(function DesktopComposerFooterStrip({
  enabled,
  rowStyle,
  controlsStyle,
  controls,
  renderUsage,
}: {
  enabled: boolean;
  rowStyle: stylex.StyleXStyles;
  controlsStyle: stylex.StyleXStyles;
  controls: ReactNode;
  renderUsage: (budget: DesktopComposerFooterBudget | undefined) => ReactNode;
}) {
  const footerBudget = useDesktopComposerFooterBudget(enabled);
  return (
    <div ref={enabled ? footerBudget.rowRef : undefined} {...stylex.props(rowStyle)}>
      <div ref={enabled ? footerBudget.controlsRef : undefined} {...stylex.props(controlsStyle)}>
        {controls}
      </div>
      {renderUsage(enabled ? footerBudget.budget : undefined)}
    </div>
  );
});
