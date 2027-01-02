import { useRef, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import {
  ArrowUpRight,
  ChevronDown,
  Circle,
  Eraser,
  Highlighter,
  MessageSquarePlus,
  Minus,
  MousePointer2,
  Pen,
  Redo2,
  Square,
  SquareSlash,
  Trash2,
  Type,
  Undo2,
  X,
} from 'lucide-react';
import { Button } from '@lody/ui/button';
import { Popover } from '@lody/ui/popover';
import { Spinner } from '@lody/ui/spinner';
import { Tooltip } from '@lody/ui/tooltip';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { ANNOTATION_PALETTE, type AnnotationTool, type EraserSizeLevel } from './types';
import type { UnifiedAnnotationController } from './use-unified-annotation';

const ERASER_LEVELS: readonly { level: EraserSizeLevel; dotPx: number; label: string }[] = [
  { level: 1, dotPx: 6, label: 'XS' },
  { level: 2, dotPx: 9, label: 'S' },
  { level: 3, dotPx: 12, label: 'M' },
  { level: 4, dotPx: 16, label: 'L' },
  { level: 5, dotPx: 20, label: 'XL' },
];

const styles = stylex.create({
  root: {
    display: 'flex',
    flex: '0 0 auto',
    alignItems: 'center',
    minHeight: '38px',
    width: '100%',
    boxSizing: 'border-box',
    gap: space[1],
    paddingInline: space[2],
    paddingBlock: space[1],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    backgroundColor: colors.background,
    color: colors.label,
    overflowX: 'auto',
    scrollbarWidth: 'none',
  },
  floating: {
    width: 'auto',
    maxWidth: 'calc(100vw - 32px)',
    borderBottomWidth: 0,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: `${shadow.popover}, inset 0 0 0 1px ${colors.separator}`,
  },
  group: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '2px',
    flexShrink: 0,
  },
  divider: {
    width: '1px',
    height: '16px',
    marginInline: space[1],
    backgroundColor: colors.separator,
    flexShrink: 0,
  },
  spacer: {
    flex: '1 1 auto',
    minWidth: space[1],
  },
  swatchRing: {
    width: '14px',
    height: '14px',
    borderRadius: '9999px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'color-mix(in oklab, currentColor 28%, transparent)',
    flexShrink: 0,
  },
  swatchGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(4, 24px)',
    gap: space[1.5],
    padding: space[2],
  },
  swatchOption: {
    width: '24px',
    height: '24px',
    borderRadius: '9999px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'color-mix(in oklab, currentColor 20%, transparent)',
    cursor: 'pointer',
    padding: 0,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  swatchOptionSelected: {
    boxShadow: `0 0 0 2px ${colors.elevatedBackground}, 0 0 0 3.5px ${colors.accent}`,
  },
  customColorRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingInline: space[2],
    paddingBottom: space[2],
    paddingTop: space[1],
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    fontSize: text.captionSize,
    color: colors.secondaryLabel,
  },
  colorInput: {
    width: '24px',
    height: '20px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    cursor: 'pointer',
  },
  eraserRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    padding: space[1.5],
  },
  eraserOption: {
    width: '28px',
    height: '28px',
    borderRadius: radius.small,
    borderWidth: 0,
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.secondaryBackground,
    },
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: colors.label,
  },
  eraserOptionSelected: {
    backgroundColor: colors.secondaryBackground,
    boxShadow: `inset 0 0 0 1px ${colors.accent}`,
  },
  eraserDot: {
    borderRadius: '9999px',
    backgroundColor: 'currentColor',
  },
  eraserChevronBtn: {
    paddingInline: '2px',
    minWidth: '16px',
  },
  pinBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '16px',
    height: '16px',
    paddingInline: '4px',
    borderRadius: '9999px',
    fontSize: '11px',
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
    backgroundColor: 'color-mix(in oklab, currentColor 16%, transparent)',
  },
  submitButton: {
    flexShrink: 0,
    whiteSpace: 'nowrap',
  },
});

export interface UnifiedAnnotationToolbarProps {
  readonly controller: UnifiedAnnotationController;
  /** Optional leading host controls (e.g. compact PDF page/zoom or title). */
  readonly leadingSlot?: ReactNode;
  /** Optional trailing overflow controls (e.g. More menu). */
  readonly trailingSlot?: ReactNode;
  /** Floating pill style for full-screen overlays, or docked strip replacing a panel header. */
  readonly variant?: 'header' | 'floating';
  /** Called when the user clicks "Add to chat". */
  readonly onSubmit?: () => void | Promise<void>;
  readonly submitting?: boolean;
  readonly submitLabel?: string;
  /** Called when closing the annotation toolbar (unsent draft stays preserved). */
  readonly onClose: () => void;
  readonly allowCommentPin?: boolean;
  readonly className?: string;
}

function ToolButton({
  active,
  label,
  onClick,
  disabled,
  children,
}: {
  readonly active?: boolean;
  readonly label: string;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        render={
          <Button
            type="button"
            size="mini"
            variant={active ? 'secondary' : 'ghost'}
            icon
            aria-label={label}
            aria-pressed={active}
            disabled={disabled}
            onClick={onClick}
          >
            {children}
          </Button>
        }
      />
      <Tooltip.Content side="bottom">{label}</Tooltip.Content>
    </Tooltip.Root>
  );
}

export function UnifiedAnnotationToolbar({
  controller,
  leadingSlot,
  trailingSlot,
  variant = 'header',
  onSubmit,
  submitting = false,
  submitLabel,
  onClose,
  allowCommentPin = true,
  className,
}: UnifiedAnnotationToolbarProps) {
  const { t } = useTranslation();
  const colorInputRef = useRef<HTMLInputElement>(null);

  const tools: readonly {
    id: AnnotationTool;
    label: string;
    icon: ReactNode;
  }[] = [
    ...(allowCommentPin
      ? [
          {
            id: 'comment' as const,
            label: t('sessions.annotation.tool.comment', 'Comment pin'),
            icon: <MessageSquarePlus size={15} aria-hidden />,
          },
        ]
      : []),
    {
      id: 'select',
      label: t('sessions.annotation.tool.select', 'Select, move or resize'),
      icon: <MousePointer2 size={15} aria-hidden />,
    },
    {
      id: 'pen',
      label: t('sessions.annotation.tool.pen', 'Freehand draw'),
      icon: <Pen size={15} aria-hidden />,
    },
    {
      id: 'highlight',
      label: t('sessions.annotation.tool.highlight', 'Highlight'),
      icon: <Highlighter size={15} aria-hidden />,
    },
    {
      id: 'arrow',
      label: t('sessions.annotation.tool.arrow', 'Arrow'),
      icon: <ArrowUpRight size={15} aria-hidden />,
    },
    {
      id: 'line',
      label: t('sessions.annotation.tool.line', 'Line'),
      icon: <Minus size={15} aria-hidden />,
    },
    {
      id: 'rectangle',
      label: t('sessions.annotation.tool.rectangle', 'Rectangle'),
      icon: <Square size={15} aria-hidden />,
    },
    {
      id: 'ellipse',
      label: t('sessions.annotation.tool.ellipse', 'Ellipse'),
      icon: <Circle size={15} aria-hidden />,
    },
    {
      id: 'text',
      label: t('sessions.annotation.tool.text', 'Handwritten label'),
      icon: <Type size={15} aria-hidden />,
    },
    {
      id: 'cover',
      label: t('sessions.annotation.tool.cover', 'Cover up (redact)'),
      icon: <SquareSlash size={15} aria-hidden />,
    },
  ];

  const clearLabel =
    controller.selectedMarkId || controller.activePinId
      ? t('sessions.annotation.deleteSelected', 'Delete selected mark')
      : t('sessions.annotation.clearAll', 'Clear drawing');

  const resolvedSubmitLabel =
    submitLabel ?? t('sessions.fileViewer.selection.addToChat', 'Add to chat');
  const pinCount = controller.state.pins.length;

  return (
    <Tooltip.Provider delay={300}>
      <div
        role="toolbar"
        aria-label={t('sessions.annotation.toolbar', 'Annotation tools')}
        data-lody-annotation-toolbar="true"
        className={[
          stylex.props(styles.root, variant === 'floating' && styles.floating).className,
          className,
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {leadingSlot ? (
          <>
            <div {...stylex.props(styles.group)}>{leadingSlot}</div>
            <span {...stylex.props(styles.divider)} aria-hidden="true" />
          </>
        ) : null}

        <div {...stylex.props(styles.group)} role="group" aria-label="Markup tools">
          {tools.map((item) => (
            <ToolButton
              key={item.id}
              active={controller.tool === item.id}
              label={item.label}
              onClick={() => controller.setTool(item.id)}
            >
              {item.icon}
            </ToolButton>
          ))}

          {/* Eraser + 5-size popover */}
          <ToolButton
            active={controller.tool === 'eraser'}
            label={t('sessions.annotation.tool.eraser', 'Eraser')}
            onClick={() => controller.setTool('eraser')}
          >
            <Eraser size={15} aria-hidden />
          </ToolButton>
          <Popover.Root>
            <Popover.Trigger
              render={
                <Button
                  type="button"
                  size="mini"
                  variant="ghost"
                  xstyle={styles.eraserChevronBtn}
                  aria-label={t('sessions.annotation.eraserSize', 'Eraser size')}
                >
                  <ChevronDown size={12} aria-hidden />
                </Button>
              }
            />
            <Popover.Content side="bottom" align="center" sideOffset={6}>
              <div
                {...stylex.props(styles.eraserRow)}
                role="radiogroup"
                aria-label={t('sessions.annotation.eraserSize', 'Eraser size')}
              >
                {ERASER_LEVELS.map((item) => (
                  <button
                    key={item.level}
                    type="button"
                    role="radio"
                    aria-checked={controller.eraserSize === item.level}
                    aria-label={t('sessions.annotation.eraserSizeOption', 'Eraser size {{size}}', {
                      size: item.label,
                    })}
                    {...stylex.props(
                      styles.eraserOption,
                      controller.eraserSize === item.level && styles.eraserOptionSelected
                    )}
                    onClick={() => {
                      controller.setEraserSize(item.level);
                      controller.setTool('eraser');
                    }}
                  >
                    <span
                      {...stylex.props(styles.eraserDot)}
                      style={{ width: item.dotPx, height: item.dotPx }}
                    />
                  </button>
                ))}
              </div>
            </Popover.Content>
          </Popover.Root>
        </div>

        <span {...stylex.props(styles.divider)} aria-hidden="true" />

        {/* Color picker popover */}
        <div {...stylex.props(styles.group)}>
          <Popover.Root>
            <Popover.Trigger
              render={
                <Button
                  type="button"
                  size="mini"
                  variant="ghost"
                  icon
                  aria-label={t('sessions.annotation.color', 'Ink color')}
                  title={t('sessions.annotation.color', 'Ink color')}
                >
                  <span
                    {...stylex.props(styles.swatchRing)}
                    style={{ backgroundColor: controller.color }}
                  />
                </Button>
              }
            />
            <Popover.Content side="bottom" align="center" sideOffset={6}>
              <div
                {...stylex.props(styles.swatchGrid)}
                role="radiogroup"
                aria-label={t('sessions.annotation.colorPalette', 'Ink color palette')}
              >
                {ANNOTATION_PALETTE.map((swatch) => {
                  const selected = controller.color.toLowerCase() === swatch.value.toLowerCase();
                  return (
                    <button
                      key={swatch.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-label={swatch.label}
                      {...stylex.props(
                        styles.swatchOption,
                        selected && styles.swatchOptionSelected
                      )}
                      style={{ backgroundColor: swatch.value }}
                      onClick={() => controller.setColor(swatch.value)}
                    />
                  );
                })}
              </div>
              <label {...stylex.props(styles.customColorRow)}>
                <span>{t('sessions.annotation.customColor', 'Custom')}</span>
                <input
                  ref={colorInputRef}
                  type="color"
                  aria-label={t('sessions.annotation.customColor', 'Custom color')}
                  value={/^#[0-9a-fA-F]{6}$/.test(controller.color) ? controller.color : '#e5484d'}
                  onChange={(event) => controller.setColor(event.currentTarget.value)}
                  {...stylex.props(styles.colorInput)}
                />
              </label>
            </Popover.Content>
          </Popover.Root>

          <ToolButton
            label={t('sessions.annotation.undo', 'Undo')}
            disabled={!controller.canUndo}
            onClick={controller.undo}
          >
            <Undo2 size={15} aria-hidden />
          </ToolButton>
          <ToolButton
            label={t('sessions.annotation.redo', 'Redo')}
            disabled={!controller.canRedo}
            onClick={controller.redo}
          >
            <Redo2 size={15} aria-hidden />
          </ToolButton>
          <ToolButton
            label={clearLabel}
            disabled={!controller.hasContent}
            onClick={controller.deleteSelectedOrClear}
          >
            <Trash2 size={15} aria-hidden />
          </ToolButton>
        </div>

        <span {...stylex.props(styles.spacer)} />

        {trailingSlot ? <div {...stylex.props(styles.group)}>{trailingSlot}</div> : null}

        <div {...stylex.props(styles.group)}>
          {onSubmit ? (
            <Button
              type="button"
              size="mini"
              variant={controller.hasUnsentChanges ? 'solid' : 'secondary'}
              disabled={submitting || !controller.hasUnsentChanges}
              xstyle={styles.submitButton}
              onClick={() => void onSubmit()}
            >
              {submitting ? <Spinner size="small" /> : null}
              <span>{resolvedSubmitLabel}</span>
              {pinCount > 0 ? <span {...stylex.props(styles.pinBadge)}>{pinCount}</span> : null}
            </Button>
          ) : null}

          <ToolButton
            label={t('sessions.annotation.close', 'Close annotation tools')}
            onClick={onClose}
          >
            <X size={15} aria-hidden />
          </ToolButton>
        </div>
      </div>
    </Tooltip.Provider>
  );
}
