import { isWebAssemblyCryptoAvailable } from '@lody/e2ee-core/protocol';
import { isElectronRenderer } from './electron';

/** Whether encryption cannot run here. On the desktop it runs in the main process. */
export const lacksWasmCrypto = () => !isElectronRenderer() && !isWebAssemblyCryptoAvailable();
