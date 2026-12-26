import { useEffect, useState, type RefObject } from 'react';
import * as stylex from '@stylexjs/stylex';
import { buttonPaletteTheme } from '@lody/ui/button/button.tokens.stylex';
import { darkShadowTheme, darkSheenTheme } from '@lody/ui/tokens/colors.stylex';
import { ensureShareThemeScopes } from '@/components/share-theme-scope';
import { productDarkPalette } from '@/lib/vscode-theme/lody-ui-palette.stylex';
import { nightPaper } from './paper.stylex';

/** Everything inside is at night, paper and buttons, whatever the app around it looks like. */
export function atNight(...styles: readonly stylex.StyleXStyles[]) {
  ensureShareThemeScopes();
  const { className, ...props } = stylex.props(
    productDarkPalette,
    darkShadowTheme,
    darkSheenTheme,
    buttonPaletteTheme,
    nightPaper,
    ...styles
  );
  return { ...props, className: `dark-scope ${className ?? ''}` };
}

/** Whether `place` has come up past the middle of what scrolls it. It stays true further down. */
export function useReached(
  place: RefObject<HTMLElement | null>,
  scroller: RefObject<HTMLElement | null>
): boolean {
  const [reached, setReached] = useState(false);
  useEffect(() => {
    if (!place.current || typeof IntersectionObserver !== 'function') return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        const { isIntersecting, boundingClientRect, rootBounds } = entries.at(-1)!;
        setReached(isIntersecting || boundingClientRect.top < (rootBounds?.top ?? 0));
      },
      { root: scroller.current, rootMargin: '0px 0px -50% 0px' }
    );
    observer.observe(place.current);
    return () => observer.disconnect();
  }, [place, scroller]);
  return reached;
}
