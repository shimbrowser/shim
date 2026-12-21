// The shared declarative runtime's entry (runtime.ts): registered after the
// engine in the isolated content-script world in both modes, and injected into
// open documents. Shims with handlers or secrets run only in authenticated
// private worlds (vault-content.ts).

import { startRuntime } from './runtime';

startRuntime(null);
