import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { ease } from '@lody/ui/tokens/scales.stylex';

const STILL = '@media (prefers-reduced-motion: reduce)';
const LOOP = '4s';

// One loop shows the press that this step waits for: point, press, checked.
const point = stylex.keyframes({
  '0%, 12%': { transform: 'translate(16px, 14px)' },
  '30%': { transform: 'none' },
  '35%': { transform: 'translate(-1px, 2px)' },
  '40%, 84%': { transform: 'none' },
  '100%': { transform: 'translate(16px, 14px)' },
});
const press = stylex.keyframes({
  '0%, 31%': { opacity: 1 },
  '35%': { opacity: 0.6 },
  '41%, 100%': { opacity: 1 },
});
const tick = stylex.keyframes({
  '0%, 37%': { strokeDashoffset: 1, opacity: 0 },
  '38%': { strokeDashoffset: 1, opacity: 1 },
  '48%, 88%': { strokeDashoffset: 0, opacity: 1 },
  '96%, 100%': { strokeDashoffset: 0, opacity: 0 },
});
const wait = stylex.keyframes({ '0%, 60%, 100%': { opacity: 1 }, '30%': { opacity: 0.25 } });
const sweep = stylex.keyframes({
  '0%, 100%': { transform: 'translateY(-7px)' },
  '50%': { transform: 'translateY(7px)' },
});

const styles = stylex.create({
  loop: {
    animationDuration: LOOP,
    animationIterationCount: 'infinite',
    animationTimingFunction: ease.standard,
  },
  pointing: { animationName: { default: point, [STILL]: 'none' } },
  pressed: { animationName: { default: press, [STILL]: 'none' } },
  ticked: { strokeDasharray: 1, animationName: { default: tick, [STILL]: 'none' } },
  waiting: { animationName: { default: wait, [STILL]: 'none' }, animationDuration: '1.4s' },
  second: { animationDelay: '0.18s' },
  third: { animationDelay: '0.36s' },
  // The person decides here, so it shows what to do and then rests.
  scanning: {
    animationName: { default: sweep, [STILL]: 'none' },
    animationDuration: '2s',
    animationTimingFunction: 'ease-in-out',
    animationIterationCount: 3,
  },
  art: {
    display: 'block',
    flexShrink: 0,
    width: { default: 188, '@media (max-width: 520px)': 224 },
    maxWidth: '100%',
    height: 'auto',
    fill: colors.background,
    stroke: colors.gray,
    strokeWidth: 0.9,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
  },
  edge: { fill: colors.gray5 },
  surface: { fill: colors.secondaryBackground, stroke: colors.gray3 },
  detail: { fill: 'none', stroke: colors.gray3 },
  ink: { fill: colors.label, stroke: 'none' },
  cursor: { stroke: colors.label },
  mark: { fill: 'none', stroke: colors.background },
});

/** Modules of a small QR code: enough to be recognised, not scanned. */
const QR_DOTS = [
  [8, 1],
  [9, 3],
  [8, 5],
  [1, 8],
  [3, 9],
  [5, 8],
  [8, 8],
  [10, 9],
  [9, 11],
  [12, 8],
  [14, 10],
  [11, 12],
  [13, 13],
  [8, 14],
] as const;

function QrGlyph({ x, y, size }: { x: number; y: number; size: number }) {
  const unit = size / 15;
  return (
    <g transform={`translate(${x} ${y}) scale(${unit})`}>
      {[
        [0, 0],
        [10, 0],
        [0, 10],
      ].map(([cx, cy]) => (
        <g key={`${cx}:${cy}`} transform={`translate(${cx} ${cy})`}>
          <path d="M0 0h5v5h-5zM1 1v3h3v-3z" fillRule="evenodd" {...stylex.props(styles.ink)} />
          <rect x="1.9" y="1.9" width="1.2" height="1.2" {...stylex.props(styles.ink)} />
        </g>
      ))}
      {QR_DOTS.map(([cx, cy]) => (
        <rect
          key={`${cx}:${cy}`}
          x={cx}
          y={cy}
          width="1.4"
          height="1.4"
          {...stylex.props(styles.ink)}
        />
      ))}
    </g>
  );
}

export function E2eeCameraPermissionArt() {
  return (
    <svg {...stylex.props(styles.art)} viewBox="0 0 240 164" aria-hidden="true" focusable="false">
      <g transform="matrix(1 -.25 0 1 60 27)">
        <rect x="4" y="2" width="70" height="130" rx="12" {...stylex.props(styles.edge)} />
        <rect width="70" height="130" rx="12" />
        <rect x="4" y="4" width="62" height="122" rx="9" {...stylex.props(styles.surface)} />
        <path d="M27 10h16m-19 110h22" />
        <path d="M12 24l-3 3 3 3" fill="none" />
        <path d="M25 27h20M12 41h46M12 49h35M12 96h46M12 104h29" {...stylex.props(styles.detail)} />
      </g>
      <g transform="matrix(1 -.25 0 1 78 86)">
        <rect x="2" y="3" width="118" height="38" rx="8" {...stylex.props(styles.edge)} />
        <rect width="118" height="38" rx="8" />
        <path d="M12 13h4l2-3h8l2 3h4q2 0 2 2v11q0 2-2 2H12q-2 0-2-2V15q0-2 2-2Z" />
        <circle cx="22" cy="20" r="5" />
        <path d="M42 17h24m-24 6h17" {...stylex.props(styles.detail)} />
        <rect x="78" y="10" width="31" height="18" rx="9" {...stylex.props(styles.ink)} />
        <circle cx="100" cy="19" r="7" stroke="none" />
        <path d="m98 23 16 12-8 1 5 10-5 2-5-10-6 6Z" {...stylex.props(styles.cursor)} />
      </g>
    </svg>
  );
}

/** What the other computer shows right now: its code to scan, or the Allow button to press. */
export function E2eeOtherScreenArt({ showing }: { showing: 'code' | 'allow' }) {
  return (
    <svg
      {...stylex.props(styles.art)}
      viewBox="0 0 240 164"
      aria-hidden="true"
      focusable="false"
      data-e2ee-art={`computer-${showing}`}
    >
      <g transform="matrix(1 .35 -.12 1 73 6)">
        <path d="M1 2Q3-2 7-2h104q5 0 5 5v67l-3 4H1Z" {...stylex.props(styles.edge)} />
        <rect width="114" height="76" rx="5" />
        <rect x="4" y="4" width="106" height="67" rx="2" {...stylex.props(styles.surface)} />
        <path
          d="M5 12h104M24 12v58M10 8h1m3 0h1m3 0h1M10 19h9m-9 6h6m-6 6h8"
          {...stylex.props(styles.detail)}
        />
        <rect x="34" y="16" width="46" height="46" rx="4" />
        {showing === 'code' ? (
          <QrGlyph x={41} y={23} size={32} />
        ) : (
          <>
            <rect x="40" y="23" width="8" height="13" rx="2" />
            <path d="M53 27h19m-19 5h12" {...stylex.props(styles.detail)} />
            <rect
              x="40"
              y="43"
              width="34"
              height="13"
              rx="3"
              {...stylex.props(styles.ink, styles.loop, styles.pressed)}
            />
            <path
              d="m53 49 3 3 5-6"
              pathLength={1}
              {...stylex.props(styles.mark, styles.loop, styles.ticked)}
              strokeWidth="1.7"
            />
          </>
        )}
      </g>
      <g transform="matrix(1 .35 -.92 .52 64 82)">
        <path d="M0 56l5 6q2 2 6 2h102q5 0 5-5V9l-5-8Z" {...stylex.props(styles.edge)} />
        <rect width="114" height="60" rx="4" />
        <g {...stylex.props(styles.detail)}>
          {[6, 13, 20, 27].map((y) => (
            <g key={y} transform={`translate(9 ${y})`}>
              <rect width="96" height="5.5" rx="1" />
              <path d="M8 0v5.5M16 0v5.5M24 0v5.5M72 0v5.5M80 0v5.5M88 0v5.5" />
              {y !== 27 && <path d="M32 0v5.5M40 0v5.5M48 0v5.5M56 0v5.5M64 0v5.5" />}
            </g>
          ))}
          <rect x="39" y="37" width="36" height="18" rx="2" />
        </g>
      </g>
      <g transform="matrix(1 -.46 0 1 194 74)">
        <path d="M2 70l-4-4q-2-2-2-6V2q0-6 6-6h24q4 0 6 2l3 3Z" {...stylex.props(styles.edge)} />
        <rect width="37" height="72" rx="6" />
        <rect x="3" y="3" width="31" height="66" rx="4" {...stylex.props(styles.surface)} />
        <path d="M15 7h7m-10 58h13" />
        {showing === 'code' ? (
          <>
            <path d="M8 32v-6h6m9 0h6v6m0 9v6h-6m-9 0H8v-6" fill="none" />
            <path d="M8 36.5h21" fill="none" {...stylex.props(styles.scanning)} />
          </>
        ) : (
          <g strokeWidth="3">
            <path d="M12 36h.1" {...stylex.props(styles.loop, styles.waiting)} />
            <path d="M18.5 36h.1" {...stylex.props(styles.loop, styles.waiting, styles.second)} />
            <path d="M25 36h.1" {...stylex.props(styles.loop, styles.waiting, styles.third)} />
          </g>
        )}
      </g>
      {showing === 'allow' && (
        <path
          d="m134 82 15 9-7 1 4 8-4 2-4-8-5 5Z"
          {...stylex.props(styles.cursor, styles.loop, styles.pointing)}
          strokeWidth="1.4"
        />
      )}
    </svg>
  );
}
