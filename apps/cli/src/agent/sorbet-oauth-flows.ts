// pi-ai lazy-loads OAuth flows (device codes, callback servers) through a variable
// `import(new URL(spec, import.meta.url))` that bundlers cannot follow. In the
// vite-bundled CLI the flow files do not exist on disk next to the vendor chunk,
// so an unregistered fallback import fails with MODULE_NOT_FOUND for
// `chunks/github-copilot.js` and friends. Registering the literal-import loaders
// keeps each flow inside the bundle; this module must be evaluated before any
// Sorbet authentication or login attempt.
import { registerLazyOAuthFlows } from '@earendil-works/pi-ai/lazy-oauth';

registerLazyOAuthFlows();
