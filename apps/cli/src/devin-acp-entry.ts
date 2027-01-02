import './utils/disable-electron-asar';
import { installAcpAdapterHttpProxySupport } from './utils/acp-http-proxy';

delete process.env.ELECTRON_RUN_AS_NODE;
delete process.env.ELECTRON_NO_ASAR;

installAcpAdapterHttpProxySupport();

await import('acp-extension-devin/dist/index.js');

export {};
