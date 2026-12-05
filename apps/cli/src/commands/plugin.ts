import { Command } from 'commander';
import { requestPluginControl } from '../plugins/plugin-control-client';
import { runOneShotCommand } from '../lib/command-runtime';
export const pluginCommand = new Command('plugin').description('Manage internal extensions');
for (const action of ['inspect', 'reload', 'disable', 'logs'] as const) {
  pluginCommand
    .command(`${action} <id>`)
    .option('--encrypted-workspace <id>', 'Use this running encrypted workspace identity')
    .action((id, options) =>
      runOneShotCommand(
        'plugin',
        {},
        async () => {
          console.log(
            JSON.stringify(
              await requestPluginControl({ action, pluginId: id }, options.encryptedWorkspace),
              null,
              2
            )
          );
        },
        { localOnly: true }
      )
    );
}
