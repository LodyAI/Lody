import { test, expect } from '../harness/fixtures.js';
import { OnboardingPage } from '../support/pages/onboarding-page.js';

test.use({
  desktopOptions: {
    forceOnboarding: true,
    skipWorkspaceEntry: true,
    isolated: true,
  },
});

test(
  'new user enters an isolated local workspace through the bundled CLI and preserves other encrypted identity state across cold restart',
  {
    tag: ['@lody', '@essence', '@P0', '@runtime-none', '@isolated', '@LODY-ONBOARDING-001'],
  },
  async ({ desktop, harness }) => {
    expect(await desktop.page.evaluate(() => window.__LODY_ELECTRON__)).toBe(true);

    const onboarding = new OnboardingPage(desktop.page);
    const state = await onboarding.waitForLocalBootstrap();
    expect(state.cli?.runtime?.pid).toEqual(expect.any(Number));

    await onboarding.skipConfigurationAndEnterProduct();
    await expect(desktop.landingComposer).toBeEditable({ timeout: 30_000 });

    await onboarding.retainOtherIdentityCleanup();
    await desktop.restart({ forceOnboarding: false });

    const restartedOnboarding = new OnboardingPage(desktop.page);
    await restartedOnboarding.expectLocalColdStartPreservesOtherIdentity();
    expect(harness.app).not.toBeNull();
  }
);
