'use client';

/**
 * LandingAgentBanner — every ACP agent as a static monochrome logo matrix.
 * Glyphs are currentColor SVGs, so light/dark ink needs no per-theme asset.
 */

import { LANDING_AGENTS } from './landing-agents.generated';

export function LandingAgentBanner({ label }: { label: string }) {
  return (
    <ul className="home-agents" aria-label={label}>
      {LANDING_AGENTS.map((agent) => (
        <li className="home-agents__tile" key={agent.id} data-glow="">
          <span
            className="home-agents__glyph"
            aria-hidden="true"
            // Registry marks are trusted build-time assets inlined by
            // scripts/generate-landing-agents.mjs, not user input.
            dangerouslySetInnerHTML={{ __html: agent.svg }}
          />
          <span className="home-agents__name">{agent.name}</span>
        </li>
      ))}
    </ul>
  );
}

export default LandingAgentBanner;
