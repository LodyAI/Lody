import * as stylex from '@stylexjs/stylex';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { Card } from '../src/card/card';
import { modal } from '../src/dialog/surface';
import { componentPaletteThemes, forcedThemeClassNames, ThemeRoot } from '../src/theme/theme';
import { colors, shadow } from '../src/tokens/colors.stylex';
import { corner, radius, text } from '../src/tokens/scales.stylex';

declare global {
  interface ImportMeta {
    glob<T>(pattern: string, options: { eager: true }): Record<string, T>;
  }
}

const componentTokenModules = import.meta.glob<Record<string, unknown>>(
  '../src/**/*.tokens.stylex.ts',
  { eager: true }
);

function isStylexTheme(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    '$$css' in value &&
    (value as { $$css?: unknown }).$$css === true
  );
}

const styles = stylex.create({
  well: {
    backgroundColor: colors.wellBackground,
    boxShadow: shadow.inset,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
  },
});

describe('tokens', () => {
  test('semantic tokens compile to CSS custom property references', () => {
    expect(colors.label).toMatch(/^var\(--/);
    expect(shadow.card).toMatch(/^var\(--/);
    expect(radius.large).toMatch(/^var\(--/);
    expect(text.calloutSize).toMatch(/^var\(--/);
    expect(text.calloutLeading).toMatch(/^var\(--/);
    expect(text.headlineLeading).toMatch(/^var\(--/);
    expect(text.headingTracking).toMatch(/^var\(--/);
  });

  test('Dialog and Card titles share the headingTracking token', () => {
    const headingStyles = stylex.create({
      tracking: { letterSpacing: text.headingTracking },
    });
    const trackingClass = stylex.props(headingStyles.tracking).className;
    const dialogTitleClasses = stylex.props(modal.title).className ?? '';
    const cardTitleHtml = renderToStaticMarkup(<Card.Title>Title</Card.Title>);
    expect(trackingClass).toBeTruthy();
    expect(dialogTitleClasses.split(' ')).toContain(trackingClass);
    expect(cardTitleHtml).toContain(trackingClass!);
  });

  test('a style built from tokens yields a class list', () => {
    const { className } = stylex.props(styles.well);
    expect(className).toBeTruthy();
    expect(className?.split(' ').length).toBeGreaterThanOrEqual(4);
  });

  test('every component token file registers its PaletteTheme in componentPaletteThemes', () => {
    const entries = Object.entries(componentTokenModules);
    expect(entries.length).toBeGreaterThan(0);
    const registered = new Set<unknown>(componentPaletteThemes);
    const unregistered: string[] = [];
    const missingPaletteTheme: string[] = [];

    for (const [modulePath, exportsObj] of entries) {
      let hasPaletteTheme = false;
      for (const [exportName, exported] of Object.entries(exportsObj)) {
        if (exportName.endsWith('PaletteTheme') && isStylexTheme(exported)) {
          hasPaletteTheme = true;
          if (!registered.has(exported)) {
            unregistered.push(`${modulePath}:${exportName}`);
          }
        }
      }
      if (!hasPaletteTheme) {
        missingPaletteTheme.push(modulePath);
      }
    }

    expect(missingPaletteTheme).toEqual([]);
    expect(unregistered).toEqual([]);
  });

  test('ThemeRoot renders cleanly under SSR and applies every component palette theme', () => {
    for (const mode of ['light', 'dark'] as const) {
      const forcedClasses = forcedThemeClassNames(mode);
      const html = renderToStaticMarkup(
        <ThemeRoot mode={mode}>
          <span>ok</span>
        </ThemeRoot>
      );
      expect(html).toContain('<span>ok</span>');
      for (const theme of componentPaletteThemes) {
        const themeClasses = (stylex.props(theme).className ?? '').split(' ').filter(Boolean);
        expect(themeClasses.length).toBeGreaterThan(0);
        for (const cls of themeClasses) {
          expect(forcedClasses).toContain(cls);
          expect(html).toContain(cls);
        }
      }
    }
  });
});
