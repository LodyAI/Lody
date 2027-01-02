import * as stylex from '@stylexjs/stylex';

const styles = stylex.create({
  glyph: { display: 'block', flexShrink: 0, width: '18px', height: '18px' },
  // An icon's own colours, as a file icon has: the folder blue every file
  // manager uses, which reads on both the light and the dark surface.
  back: { fill: 'hsl(209 62% 51%)' },
  front: { fill: 'hsl(207 78% 65%)' },
  mark: { stroke: 'hsl(210 60% 24%)' },
  hidden: { opacity: 0.55 },
});

/** A filled folder, marked with a branch when the folder is a Git repository. */
export function FolderGlyph({ git = false, hidden = false }: { git?: boolean; hidden?: boolean }) {
  return (
    <svg
      viewBox="0 0 18 18"
      fill="none"
      aria-hidden="true"
      {...stylex.props(styles.glyph, hidden && styles.hidden)}
    >
      <path
        {...stylex.props(styles.back)}
        d="M1 4.25C1 3.28 1.78 2.5 2.75 2.5h3.4c.46 0 .9.18 1.23.5l1.02 1c.2.2.48.3.76.3h6.09c.97 0 1.75.78 1.75 1.75V9H1V4.25Z"
      />
      <path
        {...stylex.props(styles.front)}
        d="M1 7.5C1 6.67 1.67 6 2.5 6h13c.83 0 1.5.67 1.5 1.5v6.25c0 .97-.78 1.75-1.75 1.75H2.75C1.78 15.5 1 14.72 1 13.75V7.5Z"
      />
      {git ? (
        <g {...stylex.props(styles.mark)} strokeWidth="1.1" strokeLinecap="round">
          <circle cx="7" cy="8.6" r="1" />
          <circle cx="7" cy="13" r="1" />
          <circle cx="11" cy="9.4" r="1" />
          <path d="M7 9.7v2.2M11 10.5c0 1-1 1.3-2 1.4-.9.1-1.7.2-1.9.5" />
        </g>
      ) : null}
    </svg>
  );
}
