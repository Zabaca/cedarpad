// es-module-shims as TEXT, for the document a frame is created with (`srcdoc.ts` inlines it).
// A module of its own so the one vite-only import (`?raw`) is loaded on demand by
// `ComponentFrame` and never by the files `bun test` imports.
import source from 'es-module-shims?raw';

export default source;
