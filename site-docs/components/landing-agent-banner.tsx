'use client';

/**
 * LandingAgentBanner — every ACP agent as a static monochrome logo matrix.
 * Glyphs are currentColor SVGs, so light/dark ink needs no per-theme asset.
 */

import { LANDING_AGENTS } from './landing-agents.generated';

export function LandingAgentBanner({
  label,
  excludeIds,
}: {
  label: string;
  excludeIds?: readonly string[];
}) {
  const excluded = excludeIds?.length ? new Set(excludeIds) : null;
  const agents = excluded
    ? LANDING_AGENTS.filter((agent) => !excluded.has(agent.id))
    : LANDING_AGENTS;

  return (
    <ul className="home-agents" aria-label={label}>
      {agents.map((agent) => (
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
