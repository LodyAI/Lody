import { test, expect } from '@playwright/test';

test('only the creator can remove a project from its sidebar menu', async ({ page }) => {
  await page.goto(
    '/iframe.html?id=components-sidebar-folded-group-status--side-by-side&viewMode=story&globals=locale:en'
  );
  await page.getByText('Shop', { exact: true }).first().click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Remove project' })).toBeVisible();
  await page.keyboard.press('Escape');

  await page.getByText('Docs site', { exact: true }).first().click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Edit project…' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Remove project' })).toHaveCount(0);
});

test('sidebar project, project-group and repo headers render medium weight above regular session titles', async ({
  page,
}) => {
  await page.goto(
    '/iframe.html?id=components-sidebar-folded-group-status--side-by-side&viewMode=story&globals=locale:en'
  );
  const expanded = page.locator('[data-folded-groups-sidebar="expanded"]');
  await expect(expanded).toBeVisible();

  await expect(
    expanded.locator('[data-id="project:machine-studio:proj-lody"]').getByText('lody', {
      exact: true,
    })
  ).toHaveCSS('font-weight', '500');
  await expect(
    expanded.locator('[data-id="group:projectGroup:shop"]').getByText('Shop', { exact: true })
  ).toHaveCSS('font-weight', '500');
  await expect(
    expanded.locator('[data-id="group:loro-dev/loro"]').getByText('loro-dev/loro', { exact: true })
  ).toHaveCSS('font-weight', '500');

  await expect(expanded.getByText('Migrate settings to StyleX', { exact: true })).toHaveCSS(
    'font-weight',
    '400'
  );
  await expect(expanded.getByText('Export report across web and api', { exact: true })).toHaveCSS(
    'font-weight',
    '400'
  );
  await expect(expanded.getByText('Fix flaky CI on Windows', { exact: true })).toHaveCSS(
    'font-weight',
    '400'
  );
});
