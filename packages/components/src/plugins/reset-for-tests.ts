import { resetPluginAppearanceForTests } from './appearance';
import { resetBuiltinPluginCachesForTests } from './builtins/catalog';
import { resetWorkspacePluginStoresForTests } from './client-host-provider';
import { closeClientPluginStorage } from './client-storage';
import { setPluginConfirmHandlerForTests } from './composer-before-send';
import { resetPluginSafeModeForTests } from './safe-mode';

export function resetPluginRuntimeForTests(): void {
  resetWorkspacePluginStoresForTests();
  resetBuiltinPluginCachesForTests();
  resetPluginSafeModeForTests();
  resetPluginAppearanceForTests();
  setPluginConfirmHandlerForTests(null);
  void closeClientPluginStorage().catch(() => {});
}
