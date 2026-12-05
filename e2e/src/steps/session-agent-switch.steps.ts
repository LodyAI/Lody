import { Given, Then, When } from '@cucumber/cucumber';
import { SessionAgentSwitchFixture } from '../support/fixtures/session-agent-switch-fixture.js';
import { SessionAgentSwitchPage } from '../support/pages/session-agent-switch-page.js';
import type { LodyWorld } from '../support/world.js';
import { freshScenarioFile } from '../support/world-utils.js';

type AgentSwitchJourney = {
  fixture: SessionAgentSwitchFixture;
  page: SessionAgentSwitchPage;
};

const journeys = new WeakMap<LodyWorld, AgentSwitchJourney>();

function journeyFor(world: LodyWorld): AgentSwitchJourney {
  const journey = journeys.get(world);
  if (!journey) throw new Error('Agent switch journey has not been prepared');
  return journey;
}

Given(
  '用户已在隔离桌面配置两个确定性 Agent Provider 并准备切换会话',
  async function (this: LodyWorld) {
    if (!this.artifacts || !this.onboarding || !this.harness?.page) {
      throw new Error('Scenario is not ready for Agent switch setup');
    }
    await this.onboarding.waitForLocalBootstrap();
    const fixture = new SessionAgentSwitchFixture(
      freshScenarioFile(this.artifacts, 'session-agent-switch-acp.ndjson'),
      freshScenarioFile(this.artifacts, 'session-agent-switch.release')
    );
    const page = new SessionAgentSwitchPage(this.harness.page, fixture);
    await this.onboarding.skipConfigurationAndEnterProduct();
    await page.configureTwoProviders();
    journeys.set(this, { fixture, page });
  }
);

When('用户在第一个 Agent 上完成首轮对话并暂存又撤销会话内切换', async function (this: LodyWorld) {
  const { page } = journeyFor(this);
  await page.startSessionOnProviderA();
  await page.stageAndRevertMidSessionSwitch();
});

When('用户原地切换到第二个 Agent 并发送保持中的交接轮次', async function (this: LodyWorld) {
  await journeyFor(this).page.switchAndHoldHandoverTurn();
});

Then(
  '旧 Agent 退出，新 Agent 收到脱敏上下文且分界屏蔽旧轮次操作直至完成',
  async function (this: LodyWorld) {
    await journeyFor(this).page.completeHandoverAndCleanup();
    await this.harness!.capturePostGcSnapshot();
  }
);
