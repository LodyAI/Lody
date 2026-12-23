import { test, expect, type Page } from '@playwright/test';

const story = (page: Page, id: string) =>
  page.goto(`/iframe.html?id=settings-projectcreatewizard--${id}&viewMode=story&globals=locale:en`);

test('a local project is built one question at a time and keeps only its machine', async ({
  page,
}) => {
  await story(page, 'choose-kind');
  await page.getByRole('button', { name: /Includes local folders/ }).click();
  await expect(page.getByText('Which machine are the folders on?')).toBeVisible();
  await page.getByRole('button', { name: /zhaoliangdeMacBook-Pro\.local/ }).click();

  const next = page.getByRole('button', { name: 'Next', exact: true });
  await expect(next).toBeDisabled();
  await page.getByRole('checkbox', { name: 'notes', exact: true }).click();
  await page.getByRole('tab', { name: /GitHub repositories/ }).click();
  await page.getByRole('checkbox', { name: 'acme/proto', exact: true }).click();
  await expect(page.getByText('2 selected')).toBeVisible();

  // Changing the machine drops the folder bound to the previous one.
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: /wibusdeMacBook-Air-M2\.local/ }).click();
  await expect(
    page.getByText('Only one selected: it is added as an ordinary project.')
  ).toBeVisible();
  await page.getByRole('checkbox', { name: 'ios', exact: true }).click();
  await next.click();

  await expect(page.getByRole('textbox', { name: 'Project name' })).toHaveValue('proto');
  // Next leads to the last step; it never submits on the click that advanced.
  await expect(page.getByText('Submitted')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Remove ios' })).toBeVisible();
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByText('Submitted')).toBeVisible();
});

test('a repository may be ticked as a folder and on GitHub, with a notice only', async ({
  page,
}) => {
  await story(page, 'local-sources');
  await page.getByRole('tab', { name: /GitHub repositories/ }).click();
  // The whole list is shown, including repositories with a copy here.
  await expect(page.getByRole('checkbox', { name: 'acme/service-24', exact: true })).toBeVisible();
  // A remote GitHub integration cannot reach is only offered as the folder.
  await expect(page.getByRole('checkbox', { name: 'private/tool', exact: true })).toHaveCount(0);
  await page.getByRole('tab', { name: /Folders on/ }).click();
  await expect(page.getByRole('checkbox', { name: 'tool', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: /GitHub repositories/ }).click();
  const web = page.getByRole('checkbox', { name: 'acme/web', exact: true });
  await expect(web).not.toBeChecked();
  await web.click();
  await expect(page.getByText(/acme\/web is selected both as a folder/)).toBeVisible();
  await expect(page.getByText(/uses the GitHub repository/)).toBeVisible();
  await expect(page.getByText('4 selected')).toBeVisible();
  const next = page.getByRole('button', { name: 'Next', exact: true });
  await expect(next).toBeEnabled();

  // Unticking the folder keeps the repository, now cloned per conversation.
  await page.getByRole('tab', { name: /Folders on/ }).click();
  await page.getByRole('checkbox', { name: 'web', exact: true }).click();
  await expect(page.getByText(/selected both as a folder/)).toHaveCount(0);
  await expect(page.getByText('4 selected')).toBeVisible();
  await next.click();
  await expect(page.getByRole('button', { name: 'Remove acme/web' })).toBeVisible();
});

test('a GitHub-only project drops local folders', async ({ page }) => {
  await story(page, 'local-sources');
  await expect(page.getByText('4 selected')).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: /GitHub repositories only/ }).click();

  await expect(page.getByText('2 selected')).toBeVisible();
  await expect(page.getByRole('tab')).toHaveCount(0);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.getByRole('button', { name: 'Remove acme/web' }).click();
  await expect(page.getByText('Includes 1 item')).toBeVisible();
});

test('editing walks the same questions with the current answers marked', async ({ page }) => {
  await story(page, 'edit-project');
  const previous = 'Previously selected';
  await expect(
    page.getByRole('button', { name: /Includes local folders/ }).getByText(previous)
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: /GitHub repositories only/ }).getByText(previous)
  ).toHaveCount(0);
  await page.getByRole('button', { name: /Includes local folders/ }).click();
  await page.getByRole('button', { name: /zhaoliangdeMacBook-Pro\.local/ }).click();

  const notes = page.locator('label', { has: page.getByRole('checkbox', { name: 'notes' }) });
  await expect(notes.getByText(previous)).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'notes', exact: true })).toBeChecked();
  await page.getByRole('tab', { name: /GitHub repositories/ }).click();
  const proto = page.locator('label', { has: page.getByRole('checkbox', { name: 'acme/proto' }) });
  await expect(proto.getByText(previous)).toBeVisible();

  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Project name' })).toHaveValue('Shop');
  await expect(page.getByText('Submitted')).toHaveCount(0);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Submitted')).toBeVisible();
});

test('a long GitHub-only list scrolls instead of being clipped', async ({ page }) => {
  await story(page, 'github-sources');
  const last = page.getByRole('checkbox', { name: 'acme/service-24', exact: true });
  // The list's card holds every row; only the dialog body scrolls.
  const clipped = await page
    .locator('label', { has: last })
    .locator('..')
    .evaluate((card) => card.scrollHeight - card.clientHeight);
  expect(clipped).toBeLessThanOrEqual(1);
  await last.click();
  await expect(last).toBeChecked();
  await expect(page.getByText('3 selected')).toBeVisible();
});

test('one repository finishes as an ordinary project, without a name step', async ({ page }) => {
  await story(page, 'choose-kind');
  await page.getByRole('button', { name: /GitHub repositories only/ }).click();
  await page.getByRole('checkbox', { name: 'acme/docs', exact: true }).click();
  await expect(
    page.getByText('Only one selected: it is added as an ordinary project.')
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByText('Added as an ordinary project: acme/docs')).toBeVisible();
  await expect(page.getByText('Submitted')).toHaveCount(0);

  // A second item makes it a project of several again.
  await page.getByRole('checkbox', { name: 'acme/infra', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Next', exact: true })).toBeVisible();
});

test("a project name must not repeat another project's", async ({ page }) => {
  await story(page, 'name-taken');
  await expect(page.getByText('Another project already has this name.')).toBeVisible();
  const create = page.getByRole('button', { name: 'Create', exact: true });
  const nameInput = page.getByRole('textbox', { name: 'Project name' });
  await create.click();
  await expect(page.getByText('Submitted')).toHaveCount(0);
  await expect(nameInput).toBeFocused();
  await nameInput.fill('Shop 2');
  await expect(page.getByText('Another project already has this name.')).toHaveCount(0);
  await create.click();
  await expect(page.getByText('Submitted')).toBeVisible();
});

test('details step defers empty-name red validation until blur or submit and focuses on submit', async ({
  page,
}) => {
  await story(page, 'local-details');
  const nameInput = page.getByRole('textbox', { name: 'Project name' });
  const create = page.getByRole('button', { name: 'Create', exact: true });

  await nameInput.fill('');
  await expect(page.locator('[aria-invalid="true"]')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);

  await create.click();
  await expect(page.getByText('Submitted')).toHaveCount(0);
  await expect(nameInput).toHaveAttribute('aria-invalid', 'true');
  await expect(nameInput).toBeFocused();
  await expect(page.getByText('Give this project a name.')).toBeVisible();

  // Navigating back and returning resets the deferred validation state.
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.locator('[aria-invalid="true"]')).toHaveCount(0);
});

test('browsing drafts picked folders once each, without registering them', async ({ page }) => {
  await story(page, 'local-sources');
  await expect(page.getByText('4 selected')).toBeVisible();
  for (const name of ['backend', 'backend', 'design-notes']) {
    await page.getByRole('button', { name: 'Browse…', exact: true }).click();
    await page.getByRole('button', { name, exact: true }).click();
    await page.getByRole('button', { name: 'Select this folder', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Select this folder' })).toHaveCount(0);
  }
  // Picking the same folder twice keeps one member.
  await expect(page.getByRole('checkbox', { name: 'backend', exact: true })).toHaveCount(1);
  await expect(page.getByRole('checkbox', { name: 'backend', exact: true })).toBeChecked();
  await expect(page.getByText('/Users/demo/Projects/backend', { exact: true })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'design-notes', exact: true })).toBeChecked();
  await expect(page.getByText('6 selected')).toBeVisible();
  // Unticking a picked folder drops it from the draft.
  await page.getByRole('checkbox', { name: 'backend', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'backend', exact: true })).toHaveCount(0);
  await expect(page.getByText('5 selected')).toBeVisible();
});
