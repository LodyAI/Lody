import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text as type } from '@lody/ui/tokens/scales.stylex';

const styles = stylex.create({
  list: {
    margin: 0,
    listStyleType: 'none',
    padding: 0,
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    alignContent: 'space-around',
    gap: space[3],
    fontSize: type.bodySize,
    lineHeight: type.bodyLeading,
    color: colors.label,
    textWrap: 'pretty',
  },
  item: {
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    gap: space[2],
    overflowWrap: 'anywhere',
  },
  marker: {
    display: 'grid',
    placeItems: 'center',
    height: type.bodyLeading,
    width: type.bodyLeading,
    backgroundColor: `color-mix(in oklab, ${colors.label} 10%, transparent)`,
    borderRadius: radius.full,
    fontSize: type.subheadlineSize,
    fontWeight: 500,
  },
  title: { fontWeight: 500 },
  detail: {
    display: 'block',
    marginTop: space[1],
    color: colors.secondaryLabel,
    fontSize: type.subheadlineSize,
    lineHeight: type.subheadlineLeading,
  },
});

export function E2eeGuideSteps({
  steps,
}: {
  steps: readonly (string | { title: string; detail: ReactNode })[];
}) {
  return (
    <ol role="list" {...stylex.props(styles.list)}>
      {steps.map((step, index) => (
        <li key={index} {...stylex.props(styles.item)}>
          <span aria-hidden="true" {...stylex.props(styles.marker)}>
            {index + 1}
          </span>
          {typeof step === 'string' ? (
            <span>{step}</span>
          ) : (
            <span>
              <span {...stylex.props(styles.title)}>{step.title}</span>
              <span {...stylex.props(styles.detail)}>{step.detail}</span>
            </span>
          )}
        </li>
      ))}
    </ol>
  );
}
