'use client';

import { useId, useState } from 'react';
import { SiteAnchor } from '@site/components/site-anchor';
import { LandingSectionHead } from './landing-section-head';

export type SyncDeviceId = 'macbook' | 'studio' | 'iphone' | 'linux' | 'android' | 'cloud';

export type RemoteSectionCopy = {
  eyebrow: string;
  title: string;
  body: string;
  docsLink: { href: string; label: string };
  diagram: {
    barTitle: string;
    liveStatus: string;
    engineName: string;
    unlimitedBadge: string;
    e2eeBadge: string;
    localFirstTag: string;
    syncedTag: string;
    ariaLabel: string;
    devices: Record<SyncDeviceId, { name: string; meta: string }>;
  };
  cliCommand: string;
  pillars: readonly [
    { title: string; body: string },
    { title: string; body: string },
    { title: string; body: string },
  ];
};

type HeroDeviceSpec = {
  id: SyncDeviceId;
  /** Center X, Y of the 120x56 device card inside the 640x460 SVG viewBox. */
  cx: number;
  cy: number;
  /** Cubic Bezier path from device edge into the sync engine center (320, 230). */
  path: string;
  /** Optional midpoint coordinates for a miniature E2EE lock badge on the artery. */
  lockAt?: readonly [number, number];
  /** Staggered animation timing so packets flow organically, never in lockstep. */
  beamClass: string;
};

const HERO_DEVICES: readonly HeroDeviceSpec[] = [
  {
    id: 'macbook',
    cx: 96,
    cy: 98,
    path: 'M 164 112 C 228 134, 258 178, 286 202',
    lockAt: [224, 152],
    beamClass: 'sync-svg__beam--1',
  },
  {
    id: 'studio',
    cx: 544,
    cy: 98,
    path: 'M 476 112 C 412 134, 382 178, 354 202',
    lockAt: [416, 152],
    beamClass: 'sync-svg__beam--2',
  },
  {
    id: 'iphone',
    cx: 82,
    cy: 230,
    path: 'M 150 230 C 196 230, 224 230, 270 230',
    beamClass: 'sync-svg__beam--3',
  },
  {
    id: 'linux',
    cx: 558,
    cy: 230,
    path: 'M 490 230 C 444 230, 416 230, 370 230',
    beamClass: 'sync-svg__beam--4',
  },
  {
    id: 'android',
    cx: 98,
    cy: 362,
    path: 'M 166 348 C 228 326, 260 282, 286 258',
    lockAt: [226, 308],
    beamClass: 'sync-svg__beam--5',
  },
  {
    id: 'cloud',
    cx: 542,
    cy: 362,
    path: 'M 474 348 C 412 326, 380 282, 354 258',
    lockAt: [414, 308],
    beamClass: 'sync-svg__beam--6',
  },
];

type HorizonSatellite = {
  id: string;
  x: number;
  y: number;
  /** Dashed extension tether toward the inner engine ring. */
  lineTo: readonly [number, number];
  glyph: 'tablet' | 'terminal' | 'watch' | 'container' | 'browser' | 'server';
};

const HORIZON_SATELLITES: readonly HorizonSatellite[] = [
  { id: 'sat-1', x: 192, y: 42, lineTo: [290, 184], glyph: 'tablet' },
  { id: 'sat-2', x: 448, y: 42, lineTo: [350, 184], glyph: 'terminal' },
  { id: 'sat-3', x: 26, y: 158, lineTo: [268, 214], glyph: 'watch' },
  { id: 'sat-4', x: 614, y: 158, lineTo: [372, 214], glyph: 'container' },
  { id: 'sat-5', x: 26, y: 302, lineTo: [268, 246], glyph: 'browser' },
  { id: 'sat-6', x: 614, y: 302, lineTo: [372, 246], glyph: 'server' },
  { id: 'sat-7', x: 192, y: 420, lineTo: [290, 276], glyph: 'terminal' },
  { id: 'sat-8', x: 448, y: 420, lineTo: [350, 276], glyph: 'container' },
];

const OUTER_STARS: readonly (readonly [number, number, number])[] = [
  [156, 26, 2],
  [484, 26, 2],
  [14, 98, 1.8],
  [626, 98, 1.8],
  [8, 230, 2],
  [632, 230, 2],
  [16, 366, 1.8],
  [624, 366, 1.8],
  [158, 438, 2],
  [482, 438, 2],
];

function DeviceGlyph({ id }: { id: SyncDeviceId }) {
  switch (id) {
    case 'macbook':
      return (
        <g
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <rect x="-9.5" y="-6.5" width="19" height="12.5" rx="2" />
          <path d="M -12 8.5 H 12" />
        </g>
      );
    case 'studio':
      return (
        <g
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <rect x="-9" y="-6" width="18" height="12" rx="3" />
          <path d="M -4.5 2 H 0.5" />
          <circle cx="4.5" cy="2" r="0.9" fill="currentColor" stroke="none" />
        </g>
      );
    case 'iphone':
      return (
        <g
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <rect x="-5.5" y="-9.5" width="11" height="19" rx="2.6" />
          <path d="M -2 -6.6 H 2" strokeWidth="1.3" />
        </g>
      );
    case 'linux':
      return (
        <g
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <rect x="-9.5" y="-8" width="19" height="7" rx="1.8" />
          <rect x="-9.5" y="1.5" width="19" height="7" rx="1.8" />
          <circle cx="-5.5" cy="-4.5" r="0.9" fill="currentColor" stroke="none" />
          <circle cx="-5.5" cy="5" r="0.9" fill="currentColor" stroke="none" />
          <path d="M 1 -4.5 H 6 M 1 5 H 6" />
        </g>
      );
    case 'android':
      return (
        <g
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <rect x="-6" y="-9.5" width="12" height="19" rx="2.2" />
          <circle cx="0" cy="-6.6" r="0.9" fill="currentColor" stroke="none" />
          <path d="M -2.5 6.5 H 2.5" strokeWidth="1.2" />
        </g>
      );
    case 'cloud':
      return (
        <g
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <path d="M -5.5 6.5 H 6 A 4 4 0 0 0 6.5 -1.4 A 5.5 5.5 0 0 0 -4.1 -3.1 A 4.4 4.4 0 0 0 -5.5 6.5 Z" />
        </g>
      );
  }
}

function SatelliteGlyph({ glyph }: { glyph: HorizonSatellite['glyph'] }) {
  switch (glyph) {
    case 'tablet':
      return (
        <rect
          x="-4.5"
          y="-3.5"
          width="9"
          height="7"
          rx="1.2"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.2"
        />
      );
    case 'terminal':
      return (
        <path
          d="M -3.5 -2.2 L -1 0 L -3.5 2.2 M 0.5 2.2 H 3.8"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );
    case 'watch':
      return (
        <g fill="none" stroke="currentColor" strokeWidth="1.2">
          <rect x="-3" y="-3.5" width="6" height="7" rx="1.8" />
          <path d="M -1.5 -5.5 H 1.5 M -1.5 5.5 H 1.5" strokeLinecap="round" />
        </g>
      );
    case 'container':
      return (
        <path
          d="M 0 -4.8 L 4.3 -2.3 V 2.3 L 0 4.8 L -4.3 2.3 V -2.3 Z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.15"
          strokeLinejoin="round"
        />
      );
    case 'browser':
      return (
        <g fill="none" stroke="currentColor" strokeWidth="1.15">
          <circle cx="0" cy="0" r="4.3" />
          <path d="M -4.2 0 H 4.2 M 0 -4.2 C 1.8 -2 1.8 2 0 4.2" />
        </g>
      );
    case 'server':
      return (
        <g fill="none" stroke="currentColor" strokeWidth="1.15">
          <rect x="-4.3" y="-4" width="8.6" height="3.2" rx="0.9" />
          <rect x="-4.3" y="0.8" width="8.6" height="3.2" rx="0.9" />
        </g>
      );
  }
}

function SyncConstellationSvg({
  diagram,
  activeId,
  onSelect,
}: {
  diagram: RemoteSectionCopy['diagram'];
  activeId: SyncDeviceId;
  onSelect: (id: SyncDeviceId) => void;
}) {
  const uid = useId().replace(/:/g, '');
  const coreGlowId = `sync-glow-${uid}`;
  const hubGradId = `sync-hub-${uid}`;

  return (
    <svg className="sync-svg" viewBox="0 0 640 460" role="img" aria-label={diagram.ariaLabel}>
      <defs>
        <radialGradient id={coreGlowId} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="hsl(var(--ui-green))" stopOpacity="0.16" />
          <stop offset="48%" stopColor="hsl(var(--ui-blue))" stopOpacity="0.08" />
          <stop offset="100%" stopColor="hsl(var(--ui-blue))" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={hubGradId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="hsl(var(--landing-surface-2))" />
          <stop offset="100%" stopColor="hsl(var(--landing-surface-1))" />
        </linearGradient>
      </defs>

      {/* Ambient radial depth behind the sync core (pure SVG gradient, zero blur filter) */}
      <circle cx="320" cy="230" r="186" fill={`url(#${coreGlowId})`} />

      {/* Precision orbital grid rings representing scalable multi-device mesh */}
      <circle className="sync-svg__orbit sync-svg__orbit--outer" cx="320" cy="230" r="208" />
      <circle className="sync-svg__orbit sync-svg__orbit--mid" cx="320" cy="230" r="144" />

      {/* Expanding live sync pulse waves */}
      <circle className="sync-svg__wave sync-svg__wave--1" cx="320" cy="230" r="52" />
      <circle className="sync-svg__wave sync-svg__wave--2" cx="320" cy="230" r="52" />

      {/* Distant constellation dots suggesting unbounded device reach */}
      {OUTER_STARS.map(([x, y, r], idx) => (
        <circle className="sync-svg__star" cx={x} cy={y} r={r} key={idx} />
      ))}

      {/* Outer horizon satellite tethers & miniature device nodes */}
      <g className="sync-svg__horizon">
        {HORIZON_SATELLITES.map((sat) => (
          <g key={sat.id}>
            <line
              className="sync-svg__horizon-line"
              x1={sat.x}
              y1={sat.y}
              x2={sat.lineTo[0]}
              y2={sat.lineTo[1]}
            />
            <g transform={`translate(${sat.x}, ${sat.y})`}>
              <circle className="sync-svg__sat-bg" cx="0" cy="0" r="11.5" />
              <g className="sync-svg__sat-glyph">
                <SatelliteGlyph glyph={sat.glyph} />
              </g>
            </g>
          </g>
        ))}
      </g>

      {/* Curved fiber-optic sync arteries + bidirectional encrypted sync beams */}
      <g>
        {HERO_DEVICES.map((device) => {
          const isActive = device.id === activeId;
          return (
            <g key={device.id}>
              <path
                className={`sync-svg__rail${isActive ? ' sync-svg__rail--active' : ''}`}
                d={device.path}
              />
              <path
                className={`sync-svg__beam sync-svg__beam--in ${device.beamClass}${isActive ? ' sync-svg__beam--focus' : ''}`}
                d={device.path}
                pathLength={100}
              />
              <path
                className={`sync-svg__beam sync-svg__beam--out ${device.beamClass}`}
                d={device.path}
                pathLength={100}
              />
              {device.lockAt ? (
                <g transform={`translate(${device.lockAt[0]}, ${device.lockAt[1]})`}>
                  <circle className="sync-svg__lock-bg" cx="0" cy="0" r="9" />
                  <g
                    className="sync-svg__lock-icon"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.25"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <rect x="-3.4" y="-0.6" width="6.8" height="5" rx="1.2" />
                    <path d="M -2 -0.6 V -2.4 A 2 2 0 0 1 2 -2.4 V -0.6" />
                  </g>
                </g>
              ) : null}
            </g>
          );
        })}
      </g>

      {/* Center Sync Engine Core */}
      <g className="sync-svg__core">
        <g className="sync-svg__ring-cw">
          <circle className="sync-svg__core-ring" cx="320" cy="230" r="74" />
        </g>

        <rect
          className="sync-svg__hub-outer"
          x="270"
          y="180"
          width="100"
          height="100"
          rx="25"
          fill={`url(#${hubGradId})`}
        />
        <rect className="sync-svg__hub-inner" x="277" y="187" width="86" height="86" rx="19" />

        {/* Lody jellyfish emblem at the heart of the sync engine */}
        <image
          href="/landing/icon-transparent.png"
          x="295"
          y="196"
          width="50"
          height="50"
          preserveAspectRatio="xMidYMid meet"
        />

        <text className="sync-svg__hub-label" x="320" y="263" textAnchor="middle">
          {diagram.engineName}
        </text>
      </g>

      {/* Top badge: Infinite device scale */}
      <g transform="translate(320, 34)">
        <rect className="sync-svg__pill-bg" x="-92" y="-14" width="184" height="28" rx="14" />
        <text className="sync-svg__pill-text" x="0" y="4" textAnchor="middle">
          ∞ {diagram.unlimitedBadge}
        </text>
      </g>

      {/* Bottom badge: End-to-End Encrypted sync */}
      <g transform="translate(320, 424)">
        <rect
          className="sync-svg__pill-bg sync-svg__pill-bg--e2ee"
          x="-98"
          y="-14"
          width="196"
          height="28"
          rx="14"
        />
        <text
          className="sync-svg__pill-text sync-svg__pill-text--e2ee"
          x="0"
          y="4"
          textAnchor="middle"
        >
          {diagram.e2eeBadge}
        </text>
      </g>

      {/* 6 Interactive Hero Device Nodes */}
      {HERO_DEVICES.map((device) => {
        const meta = diagram.devices[device.id];
        const isActive = device.id === activeId;
        const x = device.cx - 68;
        const y = device.cy - 28;
        return (
          <g
            key={device.id}
            className={`sync-svg__device${isActive ? ' sync-svg__device--active' : ''}`}
            transform={`translate(${x}, ${y})`}
            role="button"
            tabIndex={0}
            aria-pressed={isActive}
            aria-label={`${meta.name} ${meta.meta}`}
            onMouseEnter={() => onSelect(device.id)}
            onFocus={() => onSelect(device.id)}
            onClick={() => onSelect(device.id)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onSelect(device.id);
              }
            }}
          >
            <rect className="sync-svg__device-card" x="0" y="0" width="136" height="56" rx="14" />
            <rect
              className="sync-svg__device-icon-bg"
              x="10"
              y="13"
              width="30"
              height="30"
              rx="8"
            />
            <g className="sync-svg__device-glyph" transform="translate(25, 28)">
              <DeviceGlyph id={device.id} />
            </g>
            <circle className="sync-svg__device-dot" cx="125" cy="12" r="2.7" />
            <text className="sync-svg__device-name" x="47" y="26">
              {meta.name}
            </text>
            <text className="sync-svg__device-meta" x="47" y="41">
              {meta.meta}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export function LandingRemoteSection({ copy }: { copy: RemoteSectionCopy }) {
  const [activeDeviceId, setActiveDeviceId] = useState<SyncDeviceId>('macbook');
  const activeDevice = copy.diagram.devices[activeDeviceId];

  return (
    <section className="home-section home-remote home-cli" aria-labelledby="home-remote-title">
      <div className="home-shell">
        <div className="home-sync__layout">
          <div className="home-sync__head">
            <LandingSectionHead
              align="center"
              eyebrow={copy.eyebrow}
              title={copy.title}
              titleId="home-remote-title"
              body={copy.body}
              docsLink={copy.docsLink}
            />
          </div>

          <figure className="home-panel home-sync__panel" data-glow="" data-inview="">
            <div className="home-panel__bar">
              <span className="ui-traffic" aria-hidden="true" />
              <span className="home-panel__title">{copy.diagram.barTitle}</span>
              <span className="ui-pill ui-pill--green ui-panel__status">
                <span className="ui-dot ui-dot--green ui-motion-pulse" />
                {copy.diagram.liveStatus}
              </span>
            </div>

            <div className="home-sync__stage">
              <SyncConstellationSvg
                diagram={copy.diagram}
                activeId={activeDeviceId}
                onSelect={setActiveDeviceId}
              />
            </div>

            <div className="home-sync__foot">
              <div className="home-sync__badges">
                <span className="ui-pill ui-pill--subtle">{copy.diagram.localFirstTag}</span>
                <span className="home-sync__active-note">
                  <span className="ui-dot ui-dot--green" aria-hidden="true" />
                  <span>{activeDevice.name}</span>
                  <span className="home-sync__active-state">{copy.diagram.syncedTag}</span>
                </span>
              </div>
              <code className="home-sync__cmd">
                <span className="home-sync__cmd-prompt" aria-hidden="true">
                  $
                </span>
                <span>{copy.cliCommand}</span>
              </code>
            </div>
          </figure>

          <ul className="home-sync__pillars">
            {copy.pillars.map((pillar) => (
              <li className="home-sync__pillar" key={pillar.title}>
                <h3 className="home-sync__pillar-title">{pillar.title}</h3>
                <p className="home-sync__pillar-body">{pillar.body}</p>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

export default LandingRemoteSection;
