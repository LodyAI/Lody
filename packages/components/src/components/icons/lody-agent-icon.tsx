import { forwardRef, type SVGProps } from 'react';
import rawSvg from '@/assets/lody-agent.svg?raw';

const jellyfishSvg = rawSvg
  .replaceAll('fill="#E2E8F0"', 'fill="currentColor"')
  .replace(/<svg[^>]*>/, '')
  .replace(/<\/svg>\s*$/, '');
const markup = { __html: jellyfishSvg };

/**
 * The Lody Agent jellyfish mark as a settings-nav glyph: same artwork
 * `AgentIcon` renders for sorbet sessions, sized to the em box the lucide
 * siblings occupy. The inner markup is a compile-time constant interned in
 * this module object, so React never reparses it. Fill-only artwork, so
 * lucide's stroke props do not apply.
 */
export const LodyAgentIcon = forwardRef<SVGSVGElement, SVGProps<SVGSVGElement>>(
  function LodyAgentIcon({ className, style, ...props }, ref) {
    return (
      <svg
        ref={ref}
        width="1em"
        height="1em"
        viewBox="0 0 512 512"
        className={className}
        style={{ verticalAlign: '-0.125em', ...style }}
        aria-hidden="true"
        {...props}
        dangerouslySetInnerHTML={markup}
      />
    );
  }
);
