import { expect, test } from '@playwright/test';

for (const reducedMotion of ['reduce', 'no-preference'] as const) {
  test(`resolves terminal colors synchronously with ${reducedMotion} motion`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    await page.route('**/terminal-theme-test', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' })
    );
    await page.goto('/terminal-theme-test');

    const themes = await page.evaluate(async () => {
      // Use the real stylesheet and resolver served by Storybook's Vite server.
      const stylesheet = '/src/style/index.css';
      const modulePath = '/src/components/terminal/terminal-theme.ts';
      await import(stylesheet);
      const { buildTerminalTheme } = await import(modulePath);
      const host = document.createElement('div');
      document.body.appendChild(host);
      try {
        return ['#101010', '#ffffff'].map((background) => {
          const foreground = background === '#101010' ? '#ffffff' : '#101010';
          host.style.setProperty('--terminal-background', background);
          host.style.setProperty('--terminal-foreground', foreground);
          host.style.setProperty('--terminal-cursor', foreground);
          host.style.setProperty('--terminal-ansi-red', '#f87171');
          host.style.setProperty('--terminal-ansi-green', '#4ade80');
          host.style.setProperty('--terminal-selection', 'rgba(100, 120, 140, 0.4)');
          return { theme: buildTerminalTheme(host), remainingChildren: host.childElementCount };
        });
      } finally {
        host.remove();
      }
    });

    expect(themes).toMatchObject([
      {
        theme: {
          background: 'rgb(16, 16, 16)',
          foreground: 'rgb(255, 255, 255)',
          cursor: 'rgb(255, 255, 255)',
          red: 'rgb(248, 113, 113)',
          green: 'rgb(74, 222, 128)',
          selectionBackground: 'rgba(100, 120, 140, 0.4)',
        },
        remainingChildren: 0,
      },
      {
        theme: {
          background: 'rgb(255, 255, 255)',
          foreground: 'rgb(16, 16, 16)',
          cursor: 'rgb(16, 16, 16)',
          red: 'rgb(248, 113, 113)',
          green: 'rgb(74, 222, 128)',
          selectionBackground: 'rgba(100, 120, 140, 0.4)',
        },
        remainingChildren: 0,
      },
    ]);
  });

  test(`separates terminal background from canvas surface synchronously with ${reducedMotion} motion`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion });
    await page.route('**/terminal-theme-surface-test', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' })
    );
    await page.goto('/terminal-theme-surface-test');

    const result = await page.evaluate(async () => {
      const stylesheet = '/src/style/index.css';
      const modulePath = '/src/components/terminal/terminal-theme.ts';
      await import(stylesheet);
      const { buildTerminalTheme } = await import(modulePath);

      const dockSurface = document.createElement('div');
      dockSurface.setAttribute('data-terminal-dock-surface', '');
      dockSurface.style.transitionProperty = 'none';
      const host = document.createElement('div');
      dockSurface.appendChild(host);
      document.body.appendChild(dockSurface);

      try {
        // Light mode: --terminal-background === --background (#f9f9f9)
        dockSurface.style.setProperty('--background', '0 0% 97.6%');
        dockSurface.style.setProperty('--foreground', '0 0% 11%');
        dockSurface.style.setProperty('--terminal-background', 'hsl(var(--background))');
        dockSurface.style.setProperty('--terminal-cursor-accent', 'hsl(var(--background))');
        dockSurface.style.backgroundColor =
          'color-mix(in srgb, hsl(220 14% 46%) 5.5%, hsl(var(--background)))';
        const lightProbe = document.createElement('span');
        lightProbe.style.color = 'hsl(var(--background))';
        dockSurface.appendChild(lightProbe);
        const lightCanvas = getComputedStyle(lightProbe).color;
        lightProbe.remove();
        const lightTheme = buildTerminalTheme(host);

        // Switch to dark mode in place (verifies synchronous update under reduced motion)
        dockSurface.style.setProperty('--background', '220 7.7% 8%');
        dockSurface.style.setProperty('--foreground', '225 14% 93%');
        dockSurface.style.backgroundColor =
          'color-mix(in srgb, hsl(var(--foreground)) 2.8%, hsl(var(--background)))';
        const darkProbe = document.createElement('span');
        darkProbe.style.color = 'hsl(var(--background))';
        dockSurface.appendChild(darkProbe);
        const darkCanvas = getComputedStyle(darkProbe).color;
        darkProbe.remove();
        const darkTheme = buildTerminalTheme(host);

        return { lightCanvas, lightTheme, darkCanvas, darkTheme };
      } finally {
        dockSurface.remove();
      }
    });

    expect(result.lightTheme.background).toMatch(/^rgb\(/);
    expect(result.lightTheme.background).not.toBe(result.lightCanvas);
    expect(result.lightTheme.cursorAccent).toBe(result.lightTheme.background);
    expect(result.darkTheme.background).toMatch(/^rgb\(/);
    expect(result.darkTheme.background).not.toBe(result.darkCanvas);
    expect(result.darkTheme.cursorAccent).toBe(result.darkTheme.background);
    expect(result.darkTheme.background).not.toBe(result.lightTheme.background);
  });
}
