import * as stylex from '@stylexjs/stylex';
import { ChevronDown } from 'lucide-react';
import { Children, createContext, isValidElement, useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { duration, ease, space, text } from '@lody/ui/tokens/scales.stylex';

/** Only Home folds completed work. Recovery and key delivery always show every result. */
export const HomeSetupRows = createContext<'remaining' | 'all' | null>(null);

const styles = stylex.create({
  root: { color: colors.label, textWrap: 'pretty' },
  home: { paddingInline: space[3] },
  header: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1],
    paddingBlock: space[1],
  },
  // On a very narrow phone the buttons take a line of their own before the title is crushed.
  title: {
    margin: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '8rem',
    minWidth: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 600,
    overflowWrap: 'anywhere',
  },
  buttons: { display: 'flex', alignItems: 'center', gap: space[1], marginInlineStart: 'auto' },
  chevron: {
    transitionProperty: 'transform',
    transitionDuration: duration.regular,
    transitionTimingFunction: ease.standard,
  },
  open: { transform: 'rotate(180deg)' },
  rows: { margin: 0, padding: 0, listStyleType: 'none' },
});

/** A titled Home checklist, or a standalone panel of workspace results and choices. */
export function E2eeSetupList({
  title,
  children,
  onHide,
  startsExpanded = false,
  testId,
}: {
  title?: string;
  children: ReactNode;
  onHide?: () => void;
  /** Shows finished lines until the person folds them. Read once, when the list appears. */
  startsExpanded?: boolean;
  testId: string;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [expanded, setExpanded] = useState(startsExpanded);
  const completed = onHide
    ? Children.toArray(children).filter(
        (row) => isValidElement<{ done?: boolean }>(row) && row.props.done
      ).length
    : 0;
  return (
    <section
      aria-label={title}
      data-testid={testId}
      {...stylex.props(styles.root, !!title && styles.home)}
    >
      {title && (
        <header {...stylex.props(styles.header)}>
          <h2 {...stylex.props(styles.title)}>{title}</h2>
          <div {...stylex.props(styles.buttons)}>
            {completed > 0 && (
              <Button
                size="small"
                variant="ghost"
                aria-controls={id}
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
              >
                {t('e2ee.setup.completed', { count: completed })}
                <ChevronDown
                  size={14}
                  aria-hidden="true"
                  {...stylex.props(styles.chevron, expanded && styles.open)}
                />
              </Button>
            )}
            {onHide && (
              <Button size="small" variant="ghost" data-testid={`${testId}-hide`} onClick={onHide}>
                {t('e2ee.setup.hide')}
              </Button>
            )}
          </div>
        </header>
      )}
      <HomeSetupRows.Provider value={!title ? null : completed && !expanded ? 'remaining' : 'all'}>
        <ul id={id} {...stylex.props(styles.rows)}>
          {children}
        </ul>
      </HomeSetupRows.Provider>
    </section>
  );
}
