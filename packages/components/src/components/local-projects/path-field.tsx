import { useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Check } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { popup } from '@lody/ui/popup/popup.tokens.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { withClassName } from '@/lib/stylex';
import { FolderGlyph } from './folder-glyph';
import { usePathSuggestions, type PathSuggestion } from './path-completion';
import type { RemoteDirectoryPickerController } from './use-remote-directory-picker';

const styles = stylex.create({
  root: {
    display: 'flex',
    alignItems: 'center',
    flexGrow: 1,
    flexBasis: '0%',
    gap: space[1],
    minWidth: 0,
    marginInlineStart: space[1],
  },
  field: { position: 'relative', flexGrow: 1, minWidth: 0 },
  icon: { width: '100%', height: '100%' },
  // Inside the dialog and under the field, so the field keeps the focus.
  suggestions: {
    position: 'absolute',
    insetInline: 0,
    top: `calc(100% + ${space[1]})`,
    zIndex: 1,
    boxSizing: 'border-box',
    maxHeight: '236px',
    margin: 0,
    padding: popup.inset,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    borderRadius: popup.radius,
    backgroundColor: popup.background,
    backgroundImage: popup.fillImage,
    boxShadow: popup.shadow,
    color: popup.label,
    fontSize: popup.text,
  },
  suggestion: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: popup.itemGap,
    height: popup.itemHeight,
    paddingInline: popup.itemPaddingX,
    borderRadius: popup.itemRadius,
    cursor: 'default',
    userSelect: 'none',
  },
  highlighted: {
    backgroundColor: popup.highlight,
    backgroundImage: popup.highlightImage,
  },
  name: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
});

/**
 * The address bar as text. It completes folder names as a shell does: Tab takes
 * the highlighted or first name and goes on into that folder, the arrows choose
 * another, and Enter opens the highlighted folder or else exactly what is typed.
 */
export function PathField({ controller: c }: { controller: RemoteDirectoryPickerController }) {
  const { t } = useTranslation();
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [dismissed, setDismissed] = useState(false);
  // The highlight belongs to the text it was made for; typing starts afresh.
  const [highlight, setHighlight] = useState<{ draft: string; index: number } | null>(null);
  const { suggestions, reading } = usePathSuggestions(c, c.pathTyped && !dismissed);
  const open = suggestions.length > 0;
  const index = open && highlight?.draft === c.pathDraft ? highlight.index : -1;
  const highlighted = suggestions[index];
  const optionId = (at: number) => `${listId}-${at}`;
  const goLabel = t('localProjects.add.go', 'Go');

  const highlightAt = (at: number) => {
    setHighlight({ draft: c.pathDraft, index: at });
    document.getElementById(optionId(at))?.scrollIntoView?.({ block: 'nearest' });
  };

  const complete = (suggestion: PathSuggestion) => c.setPathDraft(suggestion.draft);

  // A long path is read from its end, where the next name goes.
  useEffect(() => {
    const input = inputRef.current;
    if (input && c.pathTyped && input.selectionStart === input.value.length) {
      input.scrollLeft = input.scrollWidth;
    }
  }, [c.pathDraft, c.pathTyped]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Enter and the arrows belong to an input method while it is composing.
    if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    const take = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    switch (event.key) {
      case 'Enter':
        take();
        if (highlighted) c.navigate(highlighted.entry.absolutePath);
        else c.submitPath();
        return;
      case 'Escape':
        // Closes the names, then the text; only then does Escape reach the dialog.
        take();
        if (open) setDismissed(true);
        else c.cancelEditPath();
        return;
      case 'ArrowDown':
      case 'ArrowUp': {
        take();
        if (!open) {
          setDismissed(false);
          c.setPathDraft(c.pathDraft);
          return;
        }
        const last = suggestions.length - 1;
        if (event.key === 'ArrowDown') highlightAt(index >= last ? 0 : index + 1);
        else highlightAt(index <= 0 ? last : index - 1);
        return;
      }
      case 'Tab': {
        const first = suggestions[0];
        // The names are still on their way: leaving now would drop the text.
        if (event.shiftKey || (!first && !reading)) return;
        take();
        if (!first) return;
        if (highlighted) complete(highlighted);
        // Nothing typed for this level yet: show what Tab would take first.
        else if (/[\\/]$/.test(c.pathDraft)) highlightAt(0);
        else complete(first);
        return;
      }
      default:
    }
  };

  // From the Go button, where there are no names left to close.
  const onRootKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    c.cancelEditPath();
  };

  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget)) return;
    // Another window took the focus; it comes back to the same text.
    if (event.target.ownerDocument.activeElement === event.target) return;
    c.cancelEditPath();
  };

  return (
    <div {...stylex.props(styles.root)} onBlur={onBlur} onKeyDown={onRootKeyDown}>
      <div {...stylex.props(styles.field)}>
        <Input
          ref={inputRef}
          size="small"
          role="combobox"
          aria-label={t('localProjects.add.editPath', 'Edit path')}
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={highlighted ? optionId(index) : undefined}
          value={c.pathDraft}
          onChange={(event) => {
            setDismissed(false);
            c.setPathDraft(event.target.value);
          }}
          onFocus={(event) => {
            if (!c.pathTyped) event.target.select();
          }}
          onKeyDown={onKeyDown}
          placeholder={t('localProjects.add.pathPlaceholder', 'Type an absolute path')}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          autoFocus
        />
        {open ? (
          <div
            id={listId}
            role="listbox"
            aria-label={t('localProjects.explorer.folders', 'Folders')}
            // Pressing a name or the scrollbar leaves the focus in the field.
            onMouseDown={(event) => event.preventDefault()}
            {...withClassName(stylex.props(styles.suggestions), 'scrollbar-pro')}
          >
            {suggestions.map(({ entry }, at) => (
              <div
                key={entry.absolutePath}
                id={optionId(at)}
                role="option"
                aria-selected={at === index}
                onMouseMove={() => {
                  if (at !== index) setHighlight({ draft: c.pathDraft, index: at });
                }}
                onClick={() => c.navigate(entry.absolutePath)}
                {...stylex.props(styles.suggestion, at === index && styles.highlighted)}
              >
                <FolderGlyph git={entry.hints?.git === true} />
                <span {...stylex.props(styles.name)}>{entry.name}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="small"
        icon
        aria-label={goLabel}
        title={goLabel}
        onMouseDown={(event) => event.preventDefault()}
        onClick={c.submitPath}
      >
        <Check {...stylex.props(styles.icon)} />
      </Button>
    </div>
  );
}
