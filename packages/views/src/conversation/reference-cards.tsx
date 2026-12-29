import type { ReactNode } from 'react';
import { FileCode2, MousePointer2 } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { cn } from '../lib/cn';
import { withClassName } from '../lib/stylex';
import { themeColors } from '../tokens/theme-colors.stylex';
import {
  themeDuration,
  themeEasing,
  themeFontSize,
  themeFontWeight,
  themeLineHeight,
  themeRadius,
  themeSpace,
} from '../tokens/theme-scale.stylex';

export function truncateCommentBody(body: string, maxLength = 72): string {
  const firstLine = body.split('\n')[0] ?? body;
  if (firstLine.length <= maxLength) return firstLine;
  return `${firstLine.slice(0, Math.max(1, maxLength - 1))}…`;
}

export type VisualAnnotationReferenceView = {
  body: string;
  anchor: {
    page: {
      pathname: string;
      url: string;
    };
    target: {
      tag: string;
      selector: string;
      text?: string;
    };
  };
};

export interface VisualAnnotationReferenceCardProps {
  reference: VisualAnnotationReferenceView;
  onClick?: () => void;
  className?: string;
  xstyle?: stylex.StyleXStyles;
}

export type CommentReferenceView = {
  path: string;
  lineNumber: number;
  commentBody: string;
};

export interface CommentReferenceCardProps {
  reference: CommentReferenceView;
  onClick?: () => void;
  renderFileIcon?: (filePath: string, className?: string) => ReactNode;
  className?: string;
  xstyle?: stylex.StyleXStyles;
}

const styles = stylex.create({
  card: {
    display: 'flex',
    width: '100%',
    maxWidth: '24rem',
    flexDirection: 'column',
    gap: themeSpace[1],
    borderRadius: themeRadius.lg,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: themeColors.border,
    paddingInline: themeSpace[3],
    paddingBlock: themeSpace[2],
    textAlign: 'left',
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    backgroundColor: {
      default: 'hsl(var(--muted) / 0.4)',
      '@media (hover: hover)': { ':hover': 'hsl(var(--muted) / 0.7)' },
    },
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
  },
  commentCard: {
    gap: themeSpace[0.5],
  },
  cardInteractive: { cursor: 'pointer' },
  cardStatic: { cursor: 'default' },
  heading: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[1.5],
    fontWeight: themeFontWeight.medium,
    color: themeColors.mutedForeground,
  },
  glyph: {
    width: themeSpace[3],
    height: themeSpace[3],
    flexShrink: 0,
  },
  truncate: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  preview: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'hsl(var(--foreground) / 0.75)',
  },
  commentPreview: {
    color: 'hsl(var(--foreground) / 0.7)',
  },
  selector: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily:
      'JetBrains Mono, SF Mono, Monaco, Inconsolata, Fira Code, Droid Sans Mono, Source Code Pro, monospace',
    fontSize: '10px',
    color: themeColors.mutedForeground,
  },
});

function getPageLabel(reference: VisualAnnotationReferenceView): string {
  const pathname = reference.anchor.page.pathname.trim();
  return pathname || reference.anchor.page.url;
}

function getFileNameFromPath(filePath: string): string {
  const parts = filePath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
}

export function VisualAnnotationReferenceCard({
  reference,
  onClick,
  className,
  xstyle,
}: VisualAnnotationReferenceCardProps) {
  const target = reference.anchor.target;
  const preview = truncateCommentBody(reference.body, 72);
  const targetText = target.text ? truncateCommentBody(target.text, 72) : undefined;

  return (
    <button
      type="button"
      onClick={onClick}
      {...withClassName(
        stylex.props(styles.card, onClick ? styles.cardInteractive : styles.cardStatic, xstyle),
        className
      )}
      title={reference.body}
    >
      <div {...stylex.props(styles.heading)}>
        <MousePointer2 {...stylex.props(styles.glyph)} />
        <span {...stylex.props(styles.truncate)}>
          {getPageLabel(reference)} · {target.tag.toLowerCase()}
        </span>
      </div>
      <div {...stylex.props(styles.preview)}>&ldquo;{preview}&rdquo;</div>
      {targetText ? (
        <div {...stylex.props(styles.selector)}>
          {target.selector} · {targetText}
        </div>
      ) : (
        <div {...stylex.props(styles.selector)}>{target.selector}</div>
      )}
    </button>
  );
}

export function CommentReferenceCard({
  reference,
  onClick,
  renderFileIcon,
  className,
  xstyle,
}: CommentReferenceCardProps) {
  const fileName = getFileNameFromPath(reference.path);
  const preview = truncateCommentBody(reference.commentBody, 60);
  const glyphClass = stylex.props(styles.glyph).className;

  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        stylex.props(
          styles.card,
          styles.commentCard,
          onClick ? styles.cardInteractive : styles.cardStatic,
          xstyle
        ).className,
        className
      )}
      title={reference.commentBody}
    >
      <div {...stylex.props(styles.heading)}>
        {renderFileIcon ? (
          renderFileIcon(reference.path, glyphClass)
        ) : (
          <FileCode2 {...stylex.props(styles.glyph)} />
        )}
        <span {...stylex.props(styles.truncate)}>
          {fileName}:{reference.lineNumber}
        </span>
      </div>
      <div {...stylex.props(styles.preview, styles.commentPreview)}>&ldquo;{preview}&rdquo;</div>
    </button>
  );
}
