'use client';

import { LandingSectionHead } from './landing-section-head';

/**
 * Landing — same control plane in the terminal.
 * For people, scripts, and external systems — not only agent-to-agent MCP.
 */

export type CliSectionCopy = {
  title: string;
  body: string;
  /** Shell prompt glyph, e.g. `$`. */
  prompt: string;
  lines: readonly {
    /** Optional `#` caption rendered above the command (where it runs). */
    caption?: string;
    /** Full command string after the prompt. */
    cmd: string;
  }[];
};

export function LandingCliSection({ copy }: { copy: CliSectionCopy }) {
  return (
    <section className="home-section home-cli" aria-labelledby="home-cli-title">
      <div className="home-shell home-split">
        <LandingSectionHead
          index="04"
          title={copy.title}
          titleId="home-cli-title"
          body={copy.body}
        />

        <div
          className="home-panel home-cli__terminal"
          role="img"
          aria-label={copy.title}
          data-glow=""
        >
          <div className="home-panel__bar" aria-hidden="true">
            <span className="home-panel__dots" />
            <span>lody</span>
          </div>
          <pre className="home-cli__body">
            <code>
              {copy.lines.map((line) => (
                <span key={line.cmd} className="home-cli__group">
                  {line.caption ? (
                    <span className="home-cli__caption"># {line.caption}</span>
                  ) : null}
                  <span className="home-cli__line">
                    <span className="home-cli__prompt">{copy.prompt}</span>
                    <span className="home-cli__cmd">{line.cmd}</span>
                  </span>
                </span>
              ))}
              <span className="home-cli__line">
                <span className="home-cli__prompt">{copy.prompt}</span>
                <span className="home-cli__cursor" />
              </span>
            </code>
          </pre>
        </div>
      </div>
    </section>
  );
}

export default LandingCliSection;
