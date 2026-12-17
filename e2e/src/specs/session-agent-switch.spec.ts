import { test } from '../harness/fixtures.js';
import { SessionAgentSwitchFixture } from '../support/fixtures/session-agent-switch-fixture.js';
import { SessionAgentSwitchPage } from '../support/pages/session-agent-switch-page.js';
import { freshScenarioFile } from '../support/world-utils.js';

test(
  'switch Agents in-place mid-Session with sanitized handover replay and action boundaries',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-SWITCH-001'],
  },
  async ({ desktop, harness, artifacts }) => {
    const fixture = new SessionAgentSwitchFixture(
      freshScenarioFile(artifacts, 'session-agent-switch-acp.ndjson'),
      freshScenarioFile(artifacts, 'session-agent-switch.release')
    );
    const page = new SessionAgentSwitchPage(desktop.page, fixture);

    await page.configureTwoProviders();
    await page.startSessionOnProviderA();
    await page.stageAndRevertMidSessionSwitch();
    await page.switchAndHoldHandoverTurn();
    await page.completeHandoverAndCleanup();
    await harness.capturePostGcSnapshot();
  }
);
