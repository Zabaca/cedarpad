// Turns a component's file into ONE script a command sandbox can run (ADR-0020). The component is
// bundled with Bun.build, and the bundle is the whole of what the sandbox is given.
//
// What goes in, and what does not:
//   - the component, and the component files it imports: this canvas's own folder, the shared
//     library and the platform tier, and the few core files platform components import
//     (`shared/component-module-paths.ts`'s list). Nothing else on the disk is readable: a path
//     that leaves those places is refused at the bundler, so an `import` is not a way to read the
//     server's files into a command (`import secrets from '../../../.env'` or a `.json` outside).
//   - `zod`, from this package's own install.
//   - every other package (react, react-dom, tldraw, mermaid, vega, the icon sets...) as an inert
//     stand-in: a value that can be called, read and constructed and does nothing. The default
//     export, which is the card, is never run here; the stand-ins only let the file's top level
//     get as far as its `commands`.
//   - nothing of the server: `node:` and `bun:` imports and the Node built-ins are refused with a
//     message, not stood in, since a command that reaches for one cannot work.
//
// The bundle is cached by content: the key is the canvas and the file, and the entry is used
// only while every file the bundle read still has the hash it had. An edit to the component or
// to a sibling it imports is a new bundle; an unchanged one costs a few file reads.

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, extname, isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CORE_MODULES } from '../shared/component-module-paths.ts';

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const SHARED_DIR = `${PACKAGE_DIR}/shared/components`;
const ENTRY = 'cedarpad-entry:commands';
const MAX_ENTRIES = 64;

/** The global the bundle leaves the component's exports on, for the sandbox to read. */
export const EXPORTS_GLOBAL = '__cedarpadExports';

/** A value that can be called, read, constructed and spread, and does nothing. `import * as R`
 *  copies a module's own keys onto a new object whose prototype is the module's prototype, so a
 *  name this stand-in does not list is found on that prototype: `getPrototypeOf` answers with
 *  another all-answering object. Symbols, `__esModule` and `then` are not answered, so it is
 *  neither a thenable nor an ES module. */
const STAND_IN = `
const unanswered = (k) => typeof k === 'symbol' || k === '__esModule' || k === 'then';
const proto = new Proxy({}, { get: (_t, k) => (unanswered(k) ? undefined : standIn) });
const standIn = new Proxy(function () {}, {
  get: (_t, k) => (unanswered(k) ? undefined : standIn),
  apply: () => standIn,
  construct: () => standIn,
  getPrototypeOf: () => proto,
});
module.exports = standIn;
`;

const LOADERS = {
  '.tsx': 'tsx',
  '.ts': 'ts',
  '.jsx': 'jsx',
  '.js': 'js',
  '.json': 'json',
  '.csv': 'text',
  '.txt': 'text',
  '.md': 'text',
} as const;
type Ext = keyof typeof LOADERS;
const CODE_EXTS: Ext[] = ['.tsx', '.ts', '.jsx', '.js', '.json'];
const SOURCE_FILE = /\.(?:tsx?|jsx?|json|csv|txt|md)$/;
const NODE_BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, '')));

type Cached = { code: string; inputs: Array<[path: string, hash: string]> };
const cache = new Map<string, Cached>();

const hashOf = (text: string): string => Bun.hash(text).toString(36);
const real = (p: string): string => (existsSync(p) ? realpathSync(p) : resolve(p));
const under = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}${sep}`);
const fileExists = (p: string): boolean => existsSync(p) && statSync(p).isFile();

/** A component's file, with the places its imports may come from. `roots` are the three tiers'
 *  folders for the canvas it runs on. */
export interface BundleRequest {
  file: string;
  canvasId: string;
  roots: string[];
}

/**
 * The bundle for `file`, built or from the cache. THROWS an Error with a readable message when
 * it cannot be built (a refused import, a file that does not parse, a path that does not exist).
 */
export async function bundleCommands(req: BundleRequest): Promise<string> {
  const entry = realpathSync(req.file);
  const key = `${req.canvasId}\0${entry}`;
  const hit = cache.get(key);
  if (hit && hit.inputs.every(([path, hash]) => existsSync(path) && hashOf(readFileSync(path, 'utf8')) === hash)) {
    cache.delete(key);
    cache.set(key, hit);
    return hit.code;
  }
  const built = await build(entry, req);
  cache.delete(key);
  cache.set(key, built);
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
  return built.code;
}

/** Test seam: forget every cached bundle. */
export function clearBundleCache(): void {
  cache.clear();
}

/** How many bundles are held, for a test to read. */
export function bundleCacheSize(): number {
  return cache.size;
}

async function build(entry: string, req: BundleRequest): Promise<Cached> {
  const tiers = [...new Set([dirname(entry), ...req.roots].map(real))];
  const core = new Set([...CORE_MODULES].map((p) => real(`${PACKAGE_DIR}${p}`)));
  const hostDirs = [`${PACKAGE_DIR}/src`, `${PACKAGE_DIR}/shared`].map(real);
  const refused = (spec: string, why: string): never => {
    throw new Error(`"${spec}" ${why}`);
  };

  /** The file `base` names, with an extension tried when it has none, or null. */
  const withExtension = (base: string): string | null => {
    if (extname(base) in LOADERS) return fileExists(base) ? base : null;
    for (const ext of CODE_EXTS) if (fileExists(base + ext)) return base + ext;
    return null;
  };
  /** Whether the importer, by where it sits, may reach `target`. */
  const mayImport = (importer: string, target: string): boolean => {
    const guestSide = tiers.some((t) => under(importer, t));
    if (guestSide) return tiers.some((t) => under(target, t)) || core.has(target);
    return tiers.some((t) => under(target, t)) || core.has(target) || hostDirs.some((d) => under(target, d));
  };

  const inputs = new Map<string, string>();
  const result = await Bun.build({
    entrypoints: [ENTRY],
    target: 'browser',
    format: 'iife',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [
      {
        name: 'cedarpad-command-bundle',
        setup(b) {
          b.onResolve({ filter: /.*/ }, (args) => {
            const spec = args.path;
            if (spec === ENTRY) return { path: ENTRY, namespace: 'entry' };
            // zod's own files import each other; nothing else is ever reached from node_modules.
            if (args.importer.includes(`${sep}node_modules${sep}`)) return undefined;
            if (/^(?:node:|bun:)/.test(spec) || NODE_BUILTINS.has(spec.split('/')[0] ?? '')) {
              return refused(spec, 'is part of the server, which a command cannot reach (a command runs in a sandbox with no Node or Bun)');
            }
            if (spec === 'zod' || /^zod\/[a-z0-9_/-]+$/.test(spec)) return { path: Bun.resolveSync(spec, PACKAGE_DIR) };
            const importer = isAbsolute(args.importer) ? realpathSync(args.importer) : entry;
            let target: string | null;
            if (spec.startsWith('@shared/')) target = withExtension(`${SHARED_DIR}/${spec.slice('@shared/'.length)}`);
            else if (spec.startsWith('~/')) target = withExtension(`${PACKAGE_DIR}/src/${spec.slice(2)}`);
            else if (spec.startsWith('.') || spec.startsWith('/')) target = withExtension(resolve(dirname(importer), spec));
            else return { path: spec, namespace: 'stand-in' };
            if (!target) return refused(spec, 'was not found');
            const file = realpathSync(target);
            if (!mayImport(importer, file)) {
              return refused(spec, "is outside what a component may import (this canvas's components, the shared library and the platform library)");
            }
            return { path: file };
          });
          b.onLoad({ filter: /.*/, namespace: 'entry' }, () => ({
            contents: `import * as exports_ from ${JSON.stringify(entry)};\nglobalThis.${EXPORTS_GLOBAL} = exports_;`,
            loader: 'js',
          }));
          b.onLoad({ filter: /.*/, namespace: 'stand-in' }, () => ({ contents: STAND_IN, loader: 'js' }));
          b.onLoad({ filter: SOURCE_FILE }, (args) => {
            if (args.path.includes(`${sep}node_modules${sep}`)) return undefined;
            const text = readFileSync(args.path, 'utf8');
            inputs.set(args.path, hashOf(text));
            return { contents: text, loader: LOADERS[extname(args.path) as Ext] };
          });
        },
      },
    ],
  }).catch((e: unknown) => {
    const messages = (e as { errors?: Array<{ message?: string }> }).errors?.map((m) => m.message ?? '') ?? [(e as Error).message];
    throw new Error(messages.filter(Boolean).slice(0, 3).join('; ') || 'the bundler failed');
  });
  const output = result.outputs[0];
  if (!result.success || !output) throw new Error('the bundler produced nothing');
  return { code: await output.text(), inputs: [...inputs] };
}
