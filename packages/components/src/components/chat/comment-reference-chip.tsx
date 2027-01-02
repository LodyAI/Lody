'use client';

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import type { CommentReferencePayload } from '@lody/shared';
import { truncateCommentBody } from '@lody/shared';
import { FileIcon } from '@/components/icons/file-icons';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius } from '@lody/ui/tokens/scales.stylex';
import {
  themeFontSize,
  themeFontWeight,
  themeLineHeight,
  themeRadius,
  themeSpace,
} from '../../style/theme-scale.stylex';

export interface CommentReferenceChipItem {
  /** Stable local ID for key / removal */
  localId: string;
  /** The comment reference payload */
  reference: CommentReferencePayload;
}

interface CommentReferenceChipProps {
  item: CommentReferenceChipItem;
  onRemove?: (localId: string) => void;
  onClick?: (reference: CommentReferencePayload) => void;
  revealRemoveOnClick?: boolean;
  className?: string;
}

const styles = stylex.create({
  chip: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[0.5],
    maxWidth: 'calc(var(--spacing) * 64)',
    borderRadius: radius.medium,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.wellBackground,
    paddingInline: themeSpace[2.5],
    paddingBlock: themeSpace[1.5],
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
  },
  /** A chip that answers a click: the pointer's fill, and the colour move with it. */
  chipInteractive: {
    cursor: 'pointer',
    backgroundColor: { default: colors.wellBackground, ':hover': colors.hoverFill },
    transitionProperty:
      'color, background-color, border-color, text-decoration-color, fill, stroke',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  head: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[1.5],
    color: colors.secondaryLabel,
  },
  fileIcon: { width: themeSpace[3], height: themeSpace[3], flexShrink: 0 },
  fileName: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: themeFontWeight.medium,
  },
  remove: {
    marginLeft: 'auto',
    display: 'flex',
    height: themeSpace[4],
    width: themeSpace[4],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.xs,
    color: { default: colors.tertiaryLabel, ':hover': colors.secondaryLabel },
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
    },
    transitionProperty: 'opacity',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
    pointerEvents: {
      default: 'none',
      '@media (hover: hover)': { default: null, ':is(:where(.group\\/chip):hover *)': 'auto' },
    },
    opacity: {
      default: 0,
      '@media (hover: hover)': { default: null, ':is(:where(.group\\/chip):hover *)': 1 },
    },
  },
  removeVisible: { pointerEvents: 'auto', opacity: 1 },
  removeGlyph: { width: themeSpace[3], height: themeSpace[3] },
  preview: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.label,
  },
});

function getFileNameFromPath(filePath: string): string {
  const parts = filePath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
}

export function CommentReferenceChip({
  item,
  onRemove,
  onClick,
  revealRemoveOnClick = false,
  className,
}: CommentReferenceChipProps) {
  const { t } = useTranslation();
  const { reference } = item;
  const fileName = getFileNameFromPath(reference.path);
  const preview = truncateCommentBody(reference.commentBody, 40);
  const [removeVisible, setRemoveVisible] = useState(false);
  const isInteractive = Boolean(onClick || (revealRemoveOnClick && onRemove));

  const handleChipClick = () => {
    if (revealRemoveOnClick && onRemove && !removeVisible) {
      setRemoveVisible(true);
      return;
    }
    setRemoveVisible(false);
    onClick?.(reference);
  };

  const chipStyle = stylex.props(styles.chip, isInteractive && styles.chipInteractive);
  const chipClassName = ['group/chip', chipStyle.className, className].filter(Boolean).join(' ');
  const removeStyle = stylex.props(styles.remove, removeVisible && styles.removeVisible);
  const removeClassName = removeStyle.className;

  return (
    <div
      data-comment-ref
      className={chipClassName}
      style={chipStyle.style}
      onClick={isInteractive ? handleChipClick : undefined}
    >
      <div {...stylex.props(styles.head)}>
        <FileIcon filePath={reference.path} className={stylex.props(styles.fileIcon).className} />
        <span {...stylex.props(styles.fileName)}>
          {fileName}:{reference.lineNumber}
        </span>
        {onRemove && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRemove(item.localId);
            }}
            className={removeClassName}
            style={removeStyle.style}
            aria-label={t('chat.references.removeComment', 'Remove comment reference')}
          >
            <X className={stylex.props(styles.removeGlyph).className} />
          </button>
        )}
      </div>
      <div {...stylex.props(styles.preview)}>&ldquo;{preview}&rdquo;</div>
    </div>
  );
}
