import { useState, type ReactNode } from 'react';
import { ChevronRight, Search } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { withClassName } from '../lib/stylex';
import { fuzzyMatch } from '../composer/fuzzy-match';

export { createFuzzyScoreOnly, scoreFuzzy, type FuzzyScore } from './vscode-fuzzy-score';

export type MentionCategoryItem = {
  id: string;
  label: string;
  description?: string;
  icon?: ReactNode;
  badge?: string;
  items: readonly MentionEntryItem[];
};

export type MentionEntryItem = {
  id: string;
  label: string;
  detail?: string;
  icon?: ReactNode;
  badge?: string;
};

export type SlashCommandEntry = {
  command: string;
  description: string;
  category?: string;
  badge?: string;
};

const styles = stylex.create({
  popup: {
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.popover,
    color: colors.label,
  },
  searchRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    paddingInline: space[3],
    paddingBlock: space[2],
    backgroundColor: colors.secondaryBackground,
  },
  searchInput: {
    width: '100%',
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.subheadlineSize,
    outlineStyle: 'none',
    '::placeholder': { color: colors.tertiaryLabel },
  },
  bodySplit: {
    display: 'grid',
    gridTemplateColumns: 'minmax(150px, 190px) 1fr',
    minHeight: '200px',
  },
  categoryCol: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    borderInlineEndWidth: '1px',
    borderInlineEndStyle: 'solid',
    borderInlineEndColor: colors.separator,
    padding: space[1.5],
    backgroundColor: colors.secondaryBackground,
  },
  itemsCol: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    padding: space[1.5],
  },
  row: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    width: '100%',
    borderWidth: 0,
    borderRadius: radius.small,
    paddingInline: space[2],
    paddingBlock: space[1.5],
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: colors.label,
    textAlign: 'left',
    fontSize: text.subheadlineSize,
    cursor: 'pointer',
  },
  rowActive: {
    backgroundColor: { default: colors.selectedFill, ':hover': colors.selectedFill },
  },
  rowLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  rowText: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
  },
  rowLabel: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: 500,
  },
  rowDetail: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.captionSize,
    color: colors.secondaryLabel,
  },
  monoCmd: {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontWeight: 600,
    fontSize: text.footnoteSize,
    color: colors.accent,
  },
  badge: {
    flexShrink: 0,
    borderRadius: radius.mini,
    backgroundColor: colors.wellBackground,
    paddingInline: space[1.5],
    paddingBlock: '2px',
    fontSize: '10px',
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  glyph14: { width: '14px', height: '14px', flexShrink: 0, color: colors.secondaryLabel },
});

export interface MentionMenuViewProps {
  categories: readonly MentionCategoryItem[];
  defaultCategoryId?: string;
  query?: string;
  onQueryChange?: (query: string) => void;
  onSelectItem?: (categoryId: string, item: MentionEntryItem) => void;
  searchPlaceholder?: string;
  className?: string;
}

export function MentionMenuView({
  categories,
  defaultCategoryId,
  query: controlledQuery,
  onQueryChange,
  onSelectItem,
  searchPlaceholder = '@ Search mentions...',
  className,
}: MentionMenuViewProps) {
  const [uncontrolledQuery, setUncontrolledQuery] = useState('');
  const [activeCategoryId, setActiveCategoryId] = useState(
    defaultCategoryId ?? categories[0]?.id ?? ''
  );

  const query = controlledQuery ?? uncontrolledQuery;
  const setQuery = (next: string) => {
    if (controlledQuery === undefined) setUncontrolledQuery(next);
    onQueryChange?.(next);
  };

  const activeCategory = categories.find((cat) => cat.id === activeCategoryId) ?? categories[0];

  const trimmed = query.trim().replace(/^[@$￥¥]+/u, '');
  const visibleItems = activeCategory
    ? trimmed
      ? activeCategory.items.filter((item) => {
          const score = fuzzyMatch(trimmed, `${item.label} ${item.detail ?? ''}`);
          return score !== null;
        })
      : activeCategory.items
    : [];

  return (
    <div {...withClassName(stylex.props(styles.popup), className)}>
      <div {...stylex.props(styles.searchRow)}>
        <Search {...stylex.props(styles.glyph14)} aria-hidden="true" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={searchPlaceholder}
          {...stylex.props(styles.searchInput)}
        />
      </div>

      <div {...stylex.props(styles.bodySplit)}>
        <div {...stylex.props(styles.categoryCol)} role="tablist">
          {categories.map((cat) => {
            const isActive = cat.id === activeCategory?.id;
            return (
              <button
                key={cat.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => setActiveCategoryId(cat.id)}
                {...stylex.props(styles.row, isActive && styles.rowActive)}
              >
                <span {...stylex.props(styles.rowLeft)}>
                  {cat.icon}
                  <span {...stylex.props(styles.rowLabel)}>{cat.label}</span>
                </span>
                <ChevronRight {...stylex.props(styles.glyph14)} aria-hidden="true" />
              </button>
            );
          })}
        </div>

        <div {...stylex.props(styles.itemsCol)}>
          {visibleItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => activeCategory && onSelectItem?.(activeCategory.id, item)}
              {...stylex.props(styles.row)}
            >
              <span {...stylex.props(styles.rowLeft)}>
                {item.icon}
                <span {...stylex.props(styles.rowText)}>
                  <span {...stylex.props(styles.rowLabel)}>{item.label}</span>
                  {item.detail ? (
                    <span {...stylex.props(styles.rowDetail)}>{item.detail}</span>
                  ) : null}
                </span>
              </span>
              {item.badge ? <span {...stylex.props(styles.badge)}>{item.badge}</span> : null}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export interface SlashCommandMenuViewProps {
  commands: readonly SlashCommandEntry[];
  query?: string;
  onQueryChange?: (query: string) => void;
  onSelectCommand?: (command: SlashCommandEntry) => void;
  searchPlaceholder?: string;
  className?: string;
}

export function SlashCommandMenuView({
  commands,
  query: controlledQuery,
  onQueryChange,
  onSelectCommand,
  searchPlaceholder = '/ Search commands...',
  className,
}: SlashCommandMenuViewProps) {
  const [uncontrolledQuery, setUncontrolledQuery] = useState('');
  const query = controlledQuery ?? uncontrolledQuery;
  const setQuery = (next: string) => {
    if (controlledQuery === undefined) setUncontrolledQuery(next);
    onQueryChange?.(next);
  };

  const trimmed = query.trim().replace(/^\//, '');
  const visible = trimmed
    ? commands.filter((cmd) => {
        const score = fuzzyMatch(trimmed, `${cmd.command} ${cmd.description}`);
        return score !== null;
      })
    : commands;

  return (
    <div {...withClassName(stylex.props(styles.popup), className)}>
      <div {...stylex.props(styles.searchRow)}>
        <Search {...stylex.props(styles.glyph14)} aria-hidden="true" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={searchPlaceholder}
          {...stylex.props(styles.searchInput)}
        />
      </div>
      <div {...stylex.props(styles.itemsCol)}>
        {visible.map((cmd) => (
          <button
            key={cmd.command}
            type="button"
            onClick={() => onSelectCommand?.(cmd)}
            {...stylex.props(styles.row)}
          >
            <span {...stylex.props(styles.rowText)}>
              <span {...stylex.props(styles.monoCmd)}>{cmd.command}</span>
              <span {...stylex.props(styles.rowDetail)}>{cmd.description}</span>
            </span>
            {cmd.badge ? <span {...stylex.props(styles.badge)}>{cmd.badge}</span> : null}
          </button>
        ))}
      </div>
    </div>
  );
}
