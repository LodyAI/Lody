import { createDefaultConnectorRegistry } from '../../automations/connectors/registry';
import {
  connectorPluginSkillReferencePath,
  listConnectorSetupCatalogEntries,
} from '../../automations/connectors/setup-kit';
import skill from './lody-connectors/SKILL.md?raw';
import { bundleSkill } from './catalog';

function buildConnectorsSkillFiles(): Record<string, string> {
  const registry = createDefaultConnectorRegistry();
  const catalogEntries = listConnectorSetupCatalogEntries(registry);
  const files: Record<string, string> = {
    'SKILL.md': skill,
    'references/catalog.json': `${JSON.stringify({ connectors: catalogEntries }, null, 2)}\n`,
  };

  for (const plugin of registry.values()) {
    const setupKit = plugin.setupKit;
    if (!setupKit) continue;
    files[connectorPluginSkillReferencePath(plugin.pluginId)] = setupKit.skillMarkdown;
    if (setupKit.references) {
      for (const [name, content] of Object.entries(setupKit.references)) {
        files[`references/${plugin.pluginId}/${name}`] = content;
      }
    }
  }

  return files;
}

export const connectorsSkill = bundleSkill(buildConnectorsSkillFiles());
