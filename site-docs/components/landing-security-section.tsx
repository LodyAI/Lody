import { SiteAnchor } from '@site/components/site-anchor';
import { LandingSectionHead } from './landing-section-head';

export type SecuritySectionCopy = {
  eyebrow: string;
  badge: string;
  title: string;
  body: string;
  docsLink: { href: string; label: string };
  ledgerLink: { href: string; label: string };
  diagramTitle: string;
  diagramLabels: {
    deviceA: string;
    relay: string;
    relaySub: string;
    deviceB: string;
    ledgerTitle: string;
    verified: string;
  };
  pillars: readonly [
    { title: string; body: string },
    { title: string; body: string },
    { title: string; body: string },
  ];
};

function E2eeInspectorSlice({ labels }: { labels: SecuritySectionCopy['diagramLabels'] }) {
  return (
    <div className="ui-e2ee" aria-hidden="true">
      {/* Device-to-device encryption strip */}
      <div className="ui-e2ee__devices">
        <div className="ui-e2ee__node">
          <span className="ui-e2ee__node-kicker">OS Keychain</span>
          <span className="ui-e2ee__node-name">{labels.deviceA}</span>
          <span className="ui-e2ee__node-sub">Local key only</span>
        </div>

        <div className="ui-e2ee__relay">
          <span className="ui-e2ee__shield">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path
                d="M8 1.8 13.2 4v3.8c0 3.1-2.2 5.4-5.2 6.4-3-1-5.2-3.3-5.2-6.4V4L8 1.8Z"
                stroke="currentColor"
                strokeWidth="1.35"
                strokeLinejoin="round"
              />
              <path
                d="M5.8 8.1 7.3 9.6 10.4 6.4"
                stroke="currentColor"
                strokeWidth="1.35"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
          <span className="ui-mono-label ui-e2ee__cipher">0x9f4a…7b02</span>
          <span className="ui-e2ee__relay-sub">{labels.relaySub}</span>
        </div>

        <div className="ui-e2ee__node">
          <span className="ui-e2ee__node-kicker">Passkey ✓</span>
          <span className="ui-e2ee__node-name">{labels.deviceB}</span>
          <span className="ui-e2ee__node-sub">Recovery ready</span>
        </div>
      </div>

      {/* Signed permission ledger list */}
      <div className="ui-e2ee__ledger">
        <div className="ui-e2ee__ledger-head">
          <span className="ui-e2ee__ledger-title">{labels.ledgerTitle}</span>
          <span className="ui-pill ui-pill--green">{labels.verified}</span>
        </div>

        <div className="ui-e2ee__rows">
          <div className="ui-e2ee__row">
            <span className="ui-e2ee__kind">Genesis</span>
            <span className="ui-mono-label">owner_sig(4f8a…)</span>
            <span className="ui-e2ee__sig">ed25519 ✓</span>
          </div>
          <div className="ui-e2ee__row">
            <span className="ui-e2ee__kind">Member</span>
            <span className="ui-mono-label">grant(@bob, edit)</span>
            <span className="ui-e2ee__sig">hash_chain ✓</span>
          </div>
          <div className="ui-e2ee__row">
            <span className="ui-e2ee__kind">Device</span>
            <span className="ui-mono-label">pair(482 917)</span>
            <span className="ui-e2ee__sig">verified ✓</span>
          </div>
        </div>
      </div>

      <div className="ui-e2ee__foot">
        <span className="ui-e2ee__algos">
          <span>AES-256-GCM</span>
          <span>Ed25519</span>
        </span>
        <span>{labels.relay}</span>
      </div>
    </div>
  );
}

export function LandingSecuritySection({ copy }: { copy: SecuritySectionCopy }) {
  return (
    <section className="home-section home-security" aria-labelledby="home-security-title">
      <div className="home-shell">
        <div className="home-split">
          <div className="home-security__copy">
            <span className="home-status-pill">{copy.badge}</span>
            <LandingSectionHead
              eyebrow={copy.eyebrow}
              title={copy.title}
              titleId="home-security-title"
              body={copy.body}
              docsLink={copy.docsLink}
            />
            <p className="home-docs-link home-docs-link--secondary">
              <SiteAnchor href={copy.ledgerLink.href}>{copy.ledgerLink.label}</SiteAnchor>
              <span aria-hidden="true">→</span>
            </p>
            <ul className="home-list">
              {copy.pillars.map((pillar) => (
                <li className="home-list__item" key={pillar.title}>
                  <span className="home-list__title">{pillar.title}</span>
                  <span className="home-list__body">{pillar.body}</span>
                </li>
              ))}
            </ul>
          </div>

          <figure className="home-panel" data-glow="" data-inview="">
            <div className="home-panel__bar" aria-hidden="true">
              <span className="ui-traffic" />
              <span className="home-panel__title">{copy.diagramTitle}</span>
            </div>
            <E2eeInspectorSlice labels={copy.diagramLabels} />
          </figure>
        </div>
      </div>
    </section>
  );
}

export default LandingSecuritySection;
