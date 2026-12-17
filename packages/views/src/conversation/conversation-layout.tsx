import type { HTMLAttributes } from 'react';
import * as stylex from '@stylexjs/stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { cn } from '../lib/cn';

/**
 * Shared geometry for the conversation's repeated inner columns. The virtual
 * scroller and full-bleed bands stay full-width; each region centers its content
 * with these styles so avatars, prose, context and composer share one edge.
 */
export const conversationColumnStyles = stylex.create({
  base: { marginInline: 'auto', width: '100%' },
  capped: {
    maxWidth: {
      default: 'calc(48rem + 28px)',
      '@media (min-width: 640px)': 'calc(48rem + 36px)',
    },
    paddingInline: { default: '14px', '@media (min-width: 640px)': '18px' },
  },
  wide: { paddingInline: '14px' },
  wideDesktop: {
    '@media (min-width: 640px)': { paddingInline: `calc(${space[8]} * 2)` },
  },
});

export interface ConversationColumnViewProps extends HTMLAttributes<HTMLDivElement> {
  wide?: boolean;
  xstyle?: stylex.StyleXStyles;
}

/** Pure centered conversation column controlled by an explicit `wide` prop. */
export function ConversationColumnView({
  wide = false,
  className,
  xstyle,
  style,
  ...props
}: ConversationColumnViewProps) {
  const sx = stylex.props(
    conversationColumnStyles.base,
    wide && conversationColumnStyles.wide,
    xstyle,
    wide ? conversationColumnStyles.wideDesktop : conversationColumnStyles.capped
  );
  return (
    <div
      data-slot="conversation-column"
      className={cn(sx.className, className)}
      style={sx.style ? { ...sx.style, ...style } : style}
      {...props}
    />
  );
}
