import type { DemoScenario } from '../schema.ts';
import { botInboxScenario } from './bot-inbox.ts';
import { botLayoutScenario } from './bot-layout.ts';
import { standardWorkspaceScenario } from './standard-workspace.ts';
import { switchAgentsScenario } from './switch-agents.ts';

export const DEMO_SCENARIOS: Record<string, DemoScenario> = {
  [standardWorkspaceScenario.id]: standardWorkspaceScenario,
  [switchAgentsScenario.id]: switchAgentsScenario,
  [botInboxScenario.id]: botInboxScenario,
  [botLayoutScenario.id]: botLayoutScenario,
};

export function resolveDemoScenario(name = 'standard'): DemoScenario {
  const scenario = DEMO_SCENARIOS[name];
  if (!scenario) {
    const available = Object.keys(DEMO_SCENARIOS).join(', ');
    throw new Error(`Unknown demo scenario "${name}". Available scenarios: ${available}`);
  }
  return scenario;
}
