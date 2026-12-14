import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bundleCacheSize, bundleCommands, clearBundleCache } from './command-bundle.ts';
import { loadCommands } from './component-commands.ts';
import { componentTierDirs } from './components.ts';

const dir = mkdtempSync(join(tmpdir(), 'cedarpad-bundle-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');

let n = 0;
const write = (name: string, text: string) => {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
};
const entry = (source: string) => write(`E${n++}.tsx`, source);
const bundle = (file: string, canvasId = 'cv') => bundleCommands({ file, canvasId, roots: componentTierDirs(canvasId) });

// How many times the bundler ran, read off Bun.build itself.
const realBuild = Bun.build;
let builds = 0;
beforeEach(() => {
  clearBundleCache();
  builds = 0;
  Bun.build = ((options: Parameters<typeof Bun.build>[0]) => {
    builds++;
    return realBuild(options);
  }) as typeof Bun.build;
});
afterEach(() => {
  Bun.build = realBuild;
});

describe('the bundle cache', () => {
  test('an unchanged component is not bundled again', async () => {
    const file = entry('export const commands = {};');
    const first = await bundle(file);
    const second = await bundle(file);
    expect(second).toBe(first);
    expect(builds).toBe(1);
  });

  test('an edit to the component is a new bundle', async () => {
    const file = entry('export const commands = { before: 1 };');
    const first = await bundle(file);
    writeFileSync(file, 'export const commands = { after: 1 };');
    const second = await bundle(file);
    expect(builds).toBe(2);
    expect(second).toContain('after');
    expect(second).not.toBe(first);
  });

  test('an edit to a sibling it imports is a new bundle; an edit to one it does not import is not', async () => {
    const helper = write(`Helper${n}.tsx`, 'export const word = "old";');
    const unrelated = write(`Unrelated${n}.tsx`, 'export const word = "old";');
    const file = entry(`import { word } from './${helper.split('/').pop()!.replace('.tsx', '')}';\nexport const commands = { w: word };`);
    expect(await bundle(file)).toContain('old');
    writeFileSync(unrelated, 'export const word = "newer";');
    await bundle(file);
    expect(builds).toBe(1);
    writeFileSync(helper, 'export const word = "new";');
    const rebuilt = await bundle(file);
    expect(builds).toBe(2);
    expect(rebuilt).toContain('"new"');
    expect(rebuilt).not.toContain('"old"');
  });

  test('a sibling that is deleted is a new bundle, which then fails to build', async () => {
    const helper = write(`Gone${n}.tsx`, 'export const word = "x";');
    const file = entry(`import { word } from './${helper.split('/').pop()!.replace('.tsx', '')}';\nexport const commands = { w: word };`);
    await bundle(file);
    rmSync(helper);
    await expect(bundle(file)).rejects.toThrow(/was not found/);
  });

  test('two canvases do not share an entry', async () => {
    const file = entry('export const commands = {};');
    await bundle(file, 'cv_a');
    await bundle(file, 'cv_b');
    expect(builds).toBe(2);
    expect(bundleCacheSize()).toBe(2);
  });

  test('only the newest 64 bundles are kept', async () => {
    for (let i = 0; i < 70; i++) await bundle(entry(`export const commands = { n: ${i} };`));
    expect(bundleCacheSize()).toBe(64);
  });
});

describe('what goes into a bundle', () => {
  test('a refused import names the specifier and nothing of the disk', async () => {
    const file = entry(`import fs from 'node:fs';\nexport const commands = { f: fs };`);
    const error = await bundle(file).catch((e: Error) => e);
    expect((error as Error).message).toContain('"node:fs"');
    expect((error as Error).message).not.toContain(dir);
  });

  test('the shared library is reached as @shared/, and a core module as ~/', async () => {
    const shared = `ZzBundleTest${process.pid}`;
    const sharedFile = join(PACKAGE_DIR, 'shared', 'components', `${shared}.tsx`);
    mkdirSync(join(PACKAGE_DIR, 'shared', 'components'), { recursive: true });
    writeFileSync(sharedFile, 'export const fromShared = "shared-library-text";');
    try {
      const file = entry(`import { fromShared } from '@shared/${shared}';\nimport { ROOT } from '~/outline-tree';\nexport const commands = { a: fromShared, b: ROOT };`);
      const code = await bundle(file);
      expect(code).toContain('shared-library-text');
      expect(code).toContain('"root"');
    } finally {
      rmSync(sharedFile, { force: true });
    }
  });

  test('a pad file that is not on the core list cannot be imported', async () => {
    const file = entry(`import { createStore } from '~/store';\nexport const commands = { s: createStore };`);
    await expect(bundle(file)).rejects.toThrow(/outside what a component may import/);
  });

  test('a package other than zod is an inert stand-in and zod is bundled', async () => {
    const file = entry(`import { anything } from 'some-package-that-is-not-installed';\nimport { z } from 'zod';\nexport const commands = { a: anything, b: z };`);
    const code = await bundle(file);
    expect(code).toContain('ZodString');
    expect(code).not.toContain('some-package-that-is-not-installed"');
  });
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
