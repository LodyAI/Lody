'use client';

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Check, Copy } from 'lucide-react';
import { Button } from '@lody/ui/button';
import * as stylex from '@stylexjs/stylex';
import { useWindowClipboard } from '@/lib/popup-window-context';
import { themeDuration, themeEasing, themeSpace } from '../style/theme-scale.stylex';

const styles = stylex.create({
  layout: { position: 'relative', flexShrink: 0 },
  accessibleLabel: {
    position: 'absolute',
    width: 1,
    height: 1,
    padding: 0,
    margin: -1,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
    borderWidth: 0,
  },
  glyph: {
    width: themeSpace[2],
    height: themeSpace[2],
    position: 'absolute',
    inset: 0,
    margin: 'auto',
    transitionProperty: 'all',
    transitionDuration: themeDuration[200],
    transitionTimingFunction: themeEasing['in-out'],
  },
  shown: { opacity: 1, filter: 'none', scale: '100% 100%' },
  hidden: { opacity: 0, filter: 'blur(var(--blur-xs, 4px))', scale: '75% 75%' },
});

export const CopyButton = ({
  value,
  className,
  xstyle,
  ...props
}: {
  value: string;
  className?: string;
  xstyle?: stylex.StyleXStyles;
} & React.ComponentProps<'button'>) => {
  const { t } = useTranslation();
  const { writeTextToClipboard } = useWindowClipboard();
  const [copied, setCopied] = useState(false);

  const handleCopy = async (e: React.MouseEvent<HTMLButtonElement>) => {
    if (!value) return;
    e.stopPropagation();
    if (!(await writeTextToClipboard(value))) return;
    setCopied(true);
    setTimeout(() => {
      setCopied(false);
    }, 2000);
  };

  return (
    <Button
      variant="ghost"
      data-state={copied ? 'copied' : 'not-copied'}
      size="small"
      {...props}
      xstyle={[styles.layout, xstyle]}
      className={className}
      onClick={handleCopy}
    >
      <span {...stylex.props(styles.accessibleLabel)}>{t('common.copy', 'Copy')}</span>
      <Check
        {...stylex.props(styles.glyph, copied ? styles.shown : styles.hidden)}
        aria-label={t('common.copied', 'Copied')}
      />
      <Copy
        {...stylex.props(styles.glyph, !copied ? styles.shown : styles.hidden)}
        aria-label={t('common.copy', 'Copy')}
      />
    </Button>
  );
};
