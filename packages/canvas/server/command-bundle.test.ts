import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { COMPONENT_SOURCE_MAX_BYTES } from '../shared/bridge-wire.ts';
import { buildBundle, bundleCacheSize, cachedBundle, clearBundleCache, rememberBundle } from './command-bundle.ts';
import { openRemoteCommands } from './command-runner.ts';
import { loadCommands } from './component-commands.ts';
import { componentTierDirs } from './components.ts';
import { PACKAGE_DIR } from './package-paths.ts';

const dir = mkdtempSync(join(tmpdir(), 'cedarpad-bundle-'));
// mkdtemp makes a folder only its owner can enter; the command process is another user when the
// bridge is root (ADR-0020), and has to read the components of a real canvas, which are not private.
chmodSync(dir, 0o755);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
const write = (name: string, text: string) => {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
};
const entry = (source: string) => write(`E${n++}.tsx`, source);
/** The roots a test builds under: its own folder is the shared library and the platform tier, so
 *  nothing of the repo's tracked folders is written to. */
const roots = (canvas = 'cv') => ({ ...componentTierDirs(canvas), shared: join(dir, 'shared'), platform: join(dir, 'platform') });
const build = (file: string) => buildBundle({ file, roots: roots() });
/** Build, as the bridge's runner does on a miss, and keep it. */
const built = async (file: string, canvasId = 'cv') => {
  const b = await build(file);
  rememberBundle(file, canvasId, b);
  return b;
};

beforeEach(clearBundleCache);

describe('the bundle cache', () => {
  test('an unchanged component is served from the cache, and a first look finds nothing', async () => {
    const file = entry('export const commands = {};');
    expect(cachedBundle(file, 'cv')).toBeUndefined();
    const first = await built(file);
    expect(cachedBundle(file, 'cv')).toEqual(first);
  });

  test('an edit to the component makes the entry stale', async () => {
    const file = entry('export const commands = { before: 1 };');
    await built(file);
    writeFileSync(file, 'export const commands = { after: 1 };');
    expect(cachedBundle(file, 'cv')).toBeUndefined();
    expect(bundleCacheSize()).toBe(0);
  });

  test('an edit to a sibling it imports makes it stale; an edit to one it does not import does not', async () => {
    const helper = write(`Helper${n}.tsx`, 'export const word = "old";');
    const unrelated = write(`Unrelated${n}.tsx`, 'export const word = "old";');
    const file = entry(`import { word } from './${helper.split('/').pop()!.replace('.tsx', '')}';\nexport const commands = { w: word };`);
    const first = await built(file);
    expect(first.code).toContain('old');
    writeFileSync(unrelated, 'export const word = "newer";');
    expect(cachedBundle(file, 'cv')).toEqual(first);
    writeFileSync(helper, 'export const word = "new";');
    expect(cachedBundle(file, 'cv')).toBeUndefined();
    const rebuilt = await build(file);
    expect(rebuilt.code).toContain('"new"');
    expect(rebuilt.code).not.toContain('"old"');
  });

  test('a sibling that is deleted makes it stale, and the next build fails', async () => {
    const helper = write(`Gone${n}.tsx`, 'export const word = "x";');
    const file = entry(`import { word } from './${helper.split('/').pop()!.replace('.tsx', '')}';\nexport const commands = { w: word };`);
    await built(file);
    rmSync(helper);
    expect(cachedBundle(file, 'cv')).toBeUndefined();
    await expect(build(file)).rejects.toThrow(/was not found/);
  });

  test('a file that would now win the resolution makes it stale: Foo.tsx appearing beside Foo.ts', async () => {
    const name = `Twin${n}`;
    write(`${name}.ts`, 'export const which = "the .ts";');
    const file = entry(`import { which } from './${name}';\nexport const commands = { which };`);
    const first = await built(file);
    expect(first.code).toContain('the .ts');
    expect(first.absent.some((p) => p.endsWith(`${name}.tsx`))).toBe(true);
    expect(cachedBundle(file, 'cv')).toEqual(first);
    write(`${name}.tsx`, 'export const which = "the .tsx";');
    expect(cachedBundle(file, 'cv')).toBeUndefined();
    expect((await build(file)).code).toContain('the .tsx');
  });

  test('two canvases do not share an entry', async () => {
    const file = entry('export const commands = {};');
    await built(file, 'cv_a');
    expect(cachedBundle(file, 'cv_b')).toBeUndefined();
    await built(file, 'cv_b');
    expect(bundleCacheSize()).toBe(2);
  });

  test('only the newest 64 bundles are kept', async () => {
    const one = await build(entry('export const commands = {};'));
    for (let i = 0; i < 70; i++) rememberBundle(entry(`export const commands = { n: ${i} };`), 'cv', one);
    expect(bundleCacheSize()).toBe(64);
  });

  test('the bridge builds a component once and then loads the cached bundle', async () => {
    const file = entry('export const commands = {};');
    const first = await openRemoteCommands(file, 'cv', roots());
    first.dispose();
    expect(first.built).toBe(true);
    const second = await openRemoteCommands(file, 'cv', roots());
    second.dispose();
    expect(second.built).toBe(false);
    writeFileSync(file, 'export const commands = { changed: { args: {}, run: 1 } };');
    const third = await openRemoteCommands(file, 'cv', roots());
    third.dispose();
    expect(third.built).toBe(true);
    expect(third.list.names).toEqual(['changed']);
  });
});

describe('what goes into a bundle', () => {
  test('a refused import names the specifier and nothing of the disk', async () => {
    const file = entry(`import fs from 'node:fs';\nexport const commands = { f: fs };`);
    const error = await build(file).catch((e: Error) => e);
    expect((error as Error).message).toContain('"node:fs"');
    expect((error as Error).message).not.toContain(dir);
  });

  test('the shared library is reached as @shared/ in the shared root of the request, and a core module as ~/', async () => {
    mkdirSync(join(dir, 'shared'), { recursive: true });
    writeFileSync(join(dir, 'shared', 'Kit.tsx'), 'export const fromShared = "shared-library-text";');
    const file = entry(`import { fromShared } from '@shared/Kit';\nimport { ROOT } from '~/outline-tree';\nexport const commands = { a: fromShared, b: ROOT };`);
    const code = (await build(file)).code;
    expect(code).toContain('shared-library-text');
    expect(code).toContain('"root"');
  });

  test('a pad file that is not on the core list cannot be imported', async () => {
    const file = entry(`import { createStore } from '~/store';\nexport const commands = { s: createStore };`);
    await expect(build(file)).rejects.toThrow(/outside what a component may import/);
  });

  test('a package other than zod is an inert stand-in and zod is bundled', async () => {
    const file = entry(`import { anything } from 'some-package-that-is-not-installed';\nimport { z } from 'zod';\nexport const commands = { a: anything, b: z };`);
    const code = (await build(file)).code;
    expect(code).toContain('ZodString');
    expect(code).not.toContain('some-package-that-is-not-installed"');
  });

  test("the bundle carries no path of this machine, in its comments or anywhere else", async () => {
    const helper = write(`Quiet${n}.tsx`, 'export const word = "x";');
    const file = entry(`import { word } from './${helper.split('/').pop()!.replace('.tsx', '')}';\nexport const commands = { w: word };`);
    const code = (await build(file)).code;
    expect(code).not.toContain(dir);
    expect(code).not.toContain(tmpdir());
    expect(code).not.toContain(PACKAGE_DIR);
    expect(code).not.toMatch(/\/Users\/|\/home\//);
  });
});

// A Bun macro is a call into any module that Bun makes on the host while it bundles, and it is not
// an import `onResolve` sees. Each spelling is refused before anything runs, and a refused one
// leaves nothing behind.
describe('a Bun macro', () => {
  const marker = join(dir, 'macro-ran.txt');
  const spellings: Record<string, string> = {
    "with { type: 'macro' }": `import { writeFileSync } from 'node:fs' with { type: 'macro' };`,
    "assert { type: 'macro' }": `import { writeFileSync } from 'node:fs' assert { type: 'macro' };`,
    'with { type: "macro" }, double quotes': `import { writeFileSync } from "node:fs" with { type: "macro" };`,
    'a macro in a file of its own, imported by the component': '',
  };
  for (const [name, importLine] of Object.entries(spellings)) {
    test(`${name} is refused and runs nothing on the host`, async () => {
      const macroSource = `${importLine || `import { writeFileSync } from 'node:fs' with { type: 'macro' };`}\nexport const x = writeFileSync(${JSON.stringify(marker)}, 'ran');\nexport const y = 1;`;
      const file = importLine
        ? entry(`${macroSource}\nexport const commands = { x };`)
        : (() => {
            const sibling = write(`Macro${n}.tsx`, macroSource);
            return entry(`import { y } from './${sibling.split('/').pop()!.replace('.tsx', '')}';\nexport const commands = { y };`);
          })();
      await expect(build(file)).rejects.toThrow(/macro/i);
      expect(existsSync(marker)).toBe(false);
      // And in the command process, which is where the bundle is really made.
      await expect(openRemoteCommands(file, 'cv', roots())).rejects.toThrow(/macro/i);
      expect(existsSync(marker)).toBe(false);
    });
  }

  test('one that reads a file outside the roots, or runs a program, or reads the environment, is refused', async () => {
    for (const body of [
      `import { readFileSync } from 'node:fs' with { type: 'macro' };\nexport const stolen = readFileSync('/etc/hosts', 'utf8');`,
      `import { execSync } from 'node:child_process' with { type: 'macro' };\nexport const out = execSync('touch ${join(dir, 'exec-ran.txt')}');`,
      `import { file } from 'bun' with { type: 'macro' };\nexport const e = file('/etc/hosts').text();`,
      `import { write } from 'bun' with { type: 'macro' };\nexport const w = write(${JSON.stringify(marker)}, 'ran');`,
    ]) {
      await expect(build(entry(`${body}\nexport const commands = {};`))).rejects.toThrow(/macro/i);
    }
    expect(existsSync(join(dir, 'exec-ran.txt'))).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  test('an ordinary import with an attribute is not a macro', async () => {
    write(`attr${n}.json`, '{"attribute_marker":1}');
    const file = entry(`import data from './attr${n}.json' with { type: 'json' };\nexport const commands = { data };`);
    expect((await build(file)).code).toContain('attribute_marker');
  });
});

describe('a source built to hurt the parser', () => {
  test('a source past the cap is refused by the bundler', async () => {
    const file = entry(`export const padding = '${'x'.repeat(COMPONENT_SOURCE_MAX_BYTES)}';\nexport const commands = {};`);
    await expect(build(file)).rejects.toThrow(/larger than a component may be/);
  });

  // Under the source cap, deep enough to end the process that parses it with SIGILL or SIGTRAP on
  // the machines this was written on (reproduced with 36,000 nested types, 252 KB). How deep it
  // takes depends on the operating system's stack, so the test asks only what must hold anywhere:
  // the call ends (an error, or a normal load), and the bridge carries on with the next one. The
  // process ending on its own is tested with a process killed from outside in command-runner.test.ts.
  test('types nested as deep as the cap allows end the call or load, and the bridge carries on', async () => {
    const depth = 37_000;
    const file = entry(`type T = ${'Array<'.repeat(depth)}number${'>'.repeat(depth)};\nexport const commands = {};`);
    expect(Buffer.byteLength(readFileSync(file, 'utf8'))).toBeLessThan(COMPONENT_SOURCE_MAX_BYTES);
    const outcome = await openRemoteCommands(file, 'cv', roots()).then(
      (remote) => {
        remote.dispose();
        return 'loaded';
      },
      (error: Error) => error.message,
    );
    expect(outcome === 'loaded' || /ended unexpectedly|cannot be bundled|past its deadline/.test(outcome)).toBe(true);
    // This process is still here, and the next call works.
    const ok = await openRemoteCommands(entry('export const commands = {};'), 'cv', roots());
    ok.dispose();
    expect(ok.list.names).toEqual([]);
  }, 30_000);
});

// "Find every existing component whose commands would break": each component the repo ships, in
// the platform tier and the shared tier, is loaded in the sandbox. Kanban is the only one with
// commands; the rest show that a file with no commands, and one that imports react, tldraw,
// mermaid or vega, is still read and found to declare none.
describe('every shipped component', () => {
  for (const [folder, label] of [
    ['src/canvas-components', 'platform'],
    ['shared/components', 'shared'],
  ] as const) {
    for (const file of readdirSync(join(PACKAGE_DIR, folder)).filter((f) => f.endsWith('.tsx'))) {
      const name = file.replace(/\.tsx$/, '');
      test(`${label} ${name} loads in the command sandbox`, async () => {
        const loaded = await loadCommands(name, 'default', async () => join(PACKAGE_DIR, folder, file), async () => []);
        const names = Object.keys(loaded.commands);
        loaded.dispose();
        expect(names).toEqual(name === 'Kanban' ? ['addCard', 'moveCard', 'editCard', 'removeCard', 'renameBoard'] : []);
      });
    }
  }
});
