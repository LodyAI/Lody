import './utils/disable-electron-asar';
import * as addon from '@loro-dev/loro-repo-engine';
import { runNativeRepoHost } from '@lody/shared/node/native-repo-host';

const dataDir = process.argv[2];
if (!dataDir) throw new Error('native-repo-host requires a data directory');
await runNativeRepoHost(dataDir, addon);
process.exit(0);
