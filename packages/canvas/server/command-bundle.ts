// Turns a component's file into ONE script a command sandbox can run (ADR-0020). The component is
// bundled with Bun.build, and the bundle is the whole of what the sandbox is given.
//
// This runs in the command process (`command-child.ts`), never in the bridge: the bundler parses
// source a guest wrote, and a source built to hurt a parser can hang or crash it.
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
//   - no Bun macro. A macro (`import x from 'y' with { type: 'macro' }`) runs on the HOST at bundle
//     time, as a call into any module, and skips `onResolve`, so it is a way to read a file or run
//     a program that the other rules cannot see. Every code file is parsed first with macros
//     disabled, and a file with one is refused. Bun.build's own options do not stop them.
//
// Component files are given to the bundler under virtual names (`component:c0/Kanban.tsx`), so the
// bundle's own comments carry no path of this machine.
//
// A built bundle is cached by the bridge (`cachedBundle`, `rememberBundle`) by content: the key is
// the canvas and the file, and an entry is used only while every file the bundle read still hashes
// as it did and every path that would have won a resolution still does not exist (adding `Foo.tsx`
// beside `Foo.ts` is a new bundle).

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { basename, dirname, extname, isAbsolute, resolve, sep } from 'node:path';

import { COMPONENT_SOURCE_MAX_BYTES, utf8Bytes } from '../shared/bridge-wire.ts';
import type { BuiltBundle, CommandRoots } from '../shared/command-wire.ts';
import { CORE_MODULES } from '../shared/component-module-paths.ts';
import { PACKAGE_DIR, SHARED_COMPONENTS_DIR, SRC_DIR } from './package-paths.ts';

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
const isCodeLoader = (l: string): l is 'tsx' | 'ts' | 'jsx' | 'js' => l === 'tsx' || l === 'ts' || l === 'jsx' || l === 'js';
const NODE_BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, '')));

const hashOf = (text: string): string => Bun.hash(text).toString(36);
const real = (p: string): string => (existsSync(p) ? realpathSync(p) : resolve(p));
const under = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}${sep}`);
const fileExists = (p: string): boolean => existsSync(p) && statSync(p).isFile();

// --- the bridge's cache -----------------------------------------------------------

const cache = new Map<string, BuiltBundle>();
const cacheKey = (file: string, canvasId: string): string => `${canvasId}\0${realpathSync(file)}`;

/** The cached bundle for `file` on `canvasId`, or undefined when there is none or it is stale. */
export function cachedBundle(file: string, canvasId: string): BuiltBundle | undefined {
  const key = cacheKey(file, canvasId);
  const hit = cache.get(key);
  if (!hit) return undefined;
  const fresh =
    hit.inputs.every(([path, hash]) => existsSync(path) && hashOf(readFileSync(path, 'utf8')) === hash) && hit.absent.every((path) => !existsSync(path));
  if (!fresh) {
    cache.delete(key);
    return undefined;
  }
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

/** Keep a bundle the command process built; only the newest 64 are held. */
export function rememberBundle(file: string, canvasId: string, built: BuiltBundle): void {
  const key = cacheKey(file, canvasId);
  cache.delete(key);
  cache.set(key, built);
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
}

/** Test seam: forget every cached bundle. */
export function clearBundleCache(): void {
  cache.clear();
}

/** How many bundles are held, for a test to read. */
export function bundleCacheSize(): number {
  return cache.size;
}

// --- the build --------------------------------------------------------------------

/** A component's file, with the places its imports may come from. */
export interface BundleRequest {
  file: string;
  /** The three tiers' folders for the canvas it runs on (`componentTierDirs`). The entry's own
   *  folder is allowed too, which it always already is in production. */
  roots: CommandRoots;
}

/**
 * Bundle `req.file`. THROWS an Error with a readable message when it cannot be built (a refused
 * import, a macro, a file that does not parse, a path that does not exist).
 */
export async function buildBundle(req: BundleRequest): Promise<BuiltBundle> {
  const entry = realpathSync(req.file);
  const tiers = [...new Set([dirname(entry), req.roots.own, req.roots.shared, req.roots.platform].map(real))];
  const shared = real(req.roots.shared);
  const core = new Set([...CORE_MODULES].map((p) => real(`${PACKAGE_DIR}${p}`)));
  const hostDirs = [SRC_DIR, `${PACKAGE_DIR}/shared`].map(real);
  const refused = (spec: string, why: string): never => {
    throw new Error(`"${spec}" ${why}`);
  };

  const absent = new Set<string>();
  /** The file `base` names, with an extension tried when it has none, or null. A candidate that
   *  does not exist is remembered: creating it later changes what the import means. */
  const withExtension = (base: string): string | null => {
    if (extname(base) in LOADERS) return fileExists(base) ? base : (absent.add(base), null);
    for (const ext of CODE_EXTS) {
      if (fileExists(base + ext)) return base + ext;
      absent.add(base + ext);
    }
    return null;
  };
  /** Whether the importer, by where it sits, may reach `target`. */
  const mayImport = (importer: string, target: string): boolean => {
    const guestSide = tiers.some((t) => under(importer, t));
    if (guestSide) return tiers.some((t) => under(target, t)) || core.has(target);
    return tiers.some((t) => under(target, t)) || core.has(target) || hostDirs.some((d) => under(target, d));
  };

  // The bundler sees virtual names; these map them to the files they stand for.
  const realOf = new Map<string, string>();
  const nameOf = new Map<string, string>();
  const nameFor = (file: string): string => {
    let name = nameOf.get(file);
    if (!name) {
      name = `c${nameOf.size}/${basename(file)}`;
      nameOf.set(file, name);
      realOf.set(name, file);
    }
    return name;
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
            if (/^(?:node:|bun:)/.test(spec) || /^bun(?:\/|$)/.test(spec) || NODE_BUILTINS.has(spec.split('/')[0] ?? '')) {
              return refused(spec, 'is part of the server, which a command cannot reach (a command runs in a sandbox with no Node or Bun)');
            }
            if (spec === 'zod' || /^zod\/[a-z0-9_/-]+$/.test(spec)) return { path: Bun.resolveSync(spec, PACKAGE_DIR) };
            const importer = realOf.get(args.importer) ?? entry;
            let target: string | null;
            if (spec.startsWith('@shared/')) target = withExtension(`${shared}/${spec.slice('@shared/'.length)}`);
            else if (spec.startsWith('~/')) target = withExtension(`${SRC_DIR}/${spec.slice(2)}`);
            else if (spec.startsWith('.') || spec.startsWith('/')) target = withExtension(resolve(dirname(importer), spec));
            else return { path: spec, namespace: 'stand-in' };
            if (!target) return refused(spec, 'was not found');
            const file = realpathSync(target);
            if (!mayImport(importer, file)) {
              return refused(spec, "is outside what a component may import (this canvas's components, the shared library and the platform library)");
            }
            return { path: nameFor(file), namespace: 'component' };
          });
          b.onLoad({ filter: /.*/, namespace: 'entry' }, () => ({
            contents: `import * as exports_ from ${JSON.stringify(entry)};\nglobalThis.${EXPORTS_GLOBAL} = exports_;`,
            loader: 'js',
          }));
          b.onLoad({ filter: /.*/, namespace: 'stand-in' }, () => ({ contents: STAND_IN, loader: 'js' }));
          b.onLoad({ filter: /.*/, namespace: 'component' }, (args) => {
            const file = realOf.get(args.path);
            if (!file) throw new Error(`"${args.path}" is not a component file`);
            const text = readFileSync(file, 'utf8');
            const loader = LOADERS[extname(file) as Ext];
            if (isCodeLoader(loader)) {
              if (utf8Bytes(text) > COMPONENT_SOURCE_MAX_BYTES) throw new Error(`"${basename(file)}" is larger than a component may be`);
              refuseMacros(text, loader, basename(file));
            }
            inputs.set(file, hashOf(text));
            return { contents: text, loader };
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
  return { code: await output.text(), inputs: [...inputs], absent: [...absent] };
}

/** Parse `text` with macros switched off: Bun's transpiler then REFUSES a macro import (in each
 *  spelling: `with`, `assert`, either quote) instead of accepting it for the bundler to run.
 *  The `false` is what does it (the transpiler accepts a macro import without it, and Bun.build
 *  has no option that refuses one); it is not in Bun's types, which allow only a map of macros.
 *  THROWS when the file has a macro. */
function refuseMacros(text: string, loader: 'tsx' | 'ts' | 'jsx' | 'js', name: string): void {
  try {
    new Bun.Transpiler({ loader, macro: false as never }).transformSync(text);
  } catch (e) {
    const why = (e as { message?: string }).message ?? 'it does not parse';
    throw new Error(`"${name}" cannot be bundled: ${/macro/i.test(why) ? 'a Bun macro would run on the server at bundle time, and commands may not use one' : why}`);
  }
}
