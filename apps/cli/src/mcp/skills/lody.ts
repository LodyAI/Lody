import skill from './lody/SKILL.md?raw';
import agentsRolesAndMcp from './lody/references/agents-roles-and-mcp.md?raw';
import bestPractices from './lody/references/best-practices.md?raw';
import mentalModel from './lody/references/mental-model.md?raw';
import orchestrationSchedulesAndTeam from './lody/references/orchestration-schedules-and-team.md?raw';
import sessionsUiAndCollab from './lody/references/sessions-ui-and-collab.md?raw';
import sourceAndTroubleshooting from './lody/references/source-and-troubleshooting.md?raw';
import { bundleSkill } from './catalog';

export const lodySkill = bundleSkill({
  'SKILL.md': skill,
  'references/agents-roles-and-mcp.md': agentsRolesAndMcp,
  'references/best-practices.md': bestPractices,
  'references/mental-model.md': mentalModel,
  'references/orchestration-schedules-and-team.md': orchestrationSchedulesAndTeam,
  'references/sessions-ui-and-collab.md': sessionsUiAndCollab,
  'references/source-and-troubleshooting.md': sourceAndTroubleshooting,
});
