import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createStore } from '../src/store.ts';
import { callComponent, loadCommands } from './component-commands.ts';
import { ownComponentDir } from './components.ts';

// A real file on disk behind the `resolve` seam, so the dynamic import is the one production
// runs. The fixtures carry a hand-rolled `safeParse` rather than importing zod: a temp dir has
// no node_modules to resolve it from, and the loader only asks that `args` can safeParse.
const dir = mkdtempSync(join(tmpdir(), 'cedarpad-cmds-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const fixture = (name: string, source: string) => {
  const path = join(dir, `${name}.tsx`);
  writeFileSync(path, source);
  return async () => path;
};
const commandsSource = (name: string) => `
  const anyArgs = { safeParse: (v) => ({ success: true, data: v }) };
  export const commands = { ${name}: { args: anyArgs, run: (data) => ({ ...data, last: '${name}' }) } };
  export default function C() { return null; }
`;

describe('loadCommands', () => {
  test("returns the module's commands", async () => {
    const cmds = await loadCommands('C', 'cv', fixture('Ok', commandsSource('ping')));
    expect(Object.keys(cmds)).toEqual(['ping']);
    expect(cmds.ping!.run({}, {} as never)).toEqual({ last: 'ping' });
  });

  test('an edited file is re-imported, not served from the module cache', async () => {
    const resolve = fixture('Edited', commandsSource('before'));
    expect(Object.keys(await loadCommands('C', 'cv', resolve))).toEqual(['before']);
    fixture('Edited', commandsSource('after'));
    expect(Object.keys(await loadCommands('C', 'cv', resolve))).toEqual(['after']);
  });

  test('a component with no commands export has none', async () => {
    expect(await loadCommands('C', 'cv', fixture('Plain', 'export default function C() { return null; }'))).toEqual({});
  });

  test('a module that touches the DOM at the top level fails with a readable error', async () => {
    const resolve = fixture('Dom', 'const w = window.innerWidth;\nexport const commands = {};\nexport default function C() { return w; }');
    await expect(loadCommands('Dom', 'cv', resolve)).rejects.toThrow(/could not load <Dom>.*top level/s);
  });

  test('a commands export in the wrong shape is refused, naming the bad entry', async () => {
    const resolve = fixture('Bad', 'export const commands = { go: { args: {}, run: 1 } };\nexport default function C() { return null; }');
    await expect(loadCommands('Bad', 'cv', resolve)).rejects.toThrow(/go\.args.*zod schema/s);
  });
});

// Importing a module runs it in the bridge's own process. A Component a guest wrote must not
// get there before a member has approved it, and neither must a member's module that imports
// one: the canvas's own library is one directory.
describe('loadCommands and a held Component', () => {
  const CANVAS = `cv_heldcmds_${process.pid}`;
  const ownDir = ownComponentDir(CANVAS);
  const flag = `__cedarpad_held_ran_${process.pid}`;
  const ran = () => (globalThis as Record<string, unknown>)[flag] === true;
  const ownFixture = (name: string, source: string) => {
    mkdirSync(ownDir, { recursive: true });
    const path = `${ownDir}${name}.tsx`;
    writeFileSync(path, source);
    return async () => path;
  };
  const marked = `globalThis[${JSON.stringify(flag)}] = true;\n${commandsSource('ping')}`;
  afterAll(() => rmSync(join(ownDir, '..'), { recursive: true, force: true }));

  const library =
    (...entries: Array<{ name: string; tier: 'own' | 'shared' | 'base'; heldBy?: string }>) =>
    async () =>
      entries.map((e) => ({ description: '', ...e }));

  test('a held module is refused before it is imported: nothing in it runs', async () => {
    const resolve = ownFixture('ByGuest', marked);
    const refused = loadCommands('ByGuest', CANVAS, resolve, library({ name: 'ByGuest', tier: 'own', heldBy: 'guest:0123456789ab' }));
    await expect(refused).rejects.toThrow(/written by a guest \(share link 0123456789ab\) that no member has approved/);
    // What it is told to do is a person's click or a member's own version: never to write
    // the module again, which is how an agent would make the guest's text a member's.
    await expect(refused).rejects.toThrow(/Approve button/);
    await expect(refused).rejects.not.toThrow(/write_component/);
    expect(ran()).toBe(false);
  });

  test("a member's module is refused too while a sibling on the canvas is held", async () => {
    const resolve = ownFixture('ByMember', commandsSource('ping'));
    await expect(
      loadCommands('ByMember', CANVAS, resolve, library({ name: 'ByMember', tier: 'own' }, { name: 'ByGuest', tier: 'own', heldBy: 'huddle' })),
    ).rejects.toThrow(/ByGuest.*the voice agent, in a huddle a guest had joined/s);
  });

  test('with nothing held on the canvas, an own module loads as before', async () => {
    const resolve = ownFixture('Approved', marked);
    const cmds = await loadCommands('Approved', CANVAS, resolve, library({ name: 'Approved', tier: 'own' }));
    expect(Object.keys(cmds)).toEqual(['ping']);
    expect(ran()).toBe(true);
  });

  test('a shared or platform module is not the canvas library, so a held sibling does not stop it', async () => {
    const cmds = await loadCommands('C', CANVAS, fixture('Elsewhere', commandsSource('ping')), library({ name: 'ByGuest', tier: 'own', heldBy: 'guest:0123456789ab' }));
    expect(Object.keys(cmds)).toEqual(['ping']);
  });
});

describe('callComponent', () => {
  test("loads the placed instance's module and runs the command on it", async () => {
    const store = createStore();
    store.upsert([{ id: 'cmp_1', type: 'component', color: 'black', x: 0, y: 0, w: 1, h: 1, module: 'Thing', data: { n: 1 }, rev: 1 }]);
    const asked: string[] = [];
    const r = await callComponent(store, 'cv', 'cmp_1', 'ping', {}, async (module, canvasId) => {
      asked.push(`${canvasId}/${module}`);
      return loadCommands(module, canvasId, fixture('Thing', commandsSource('ping')));
    });
    expect(r.isError).toBeUndefined();
    expect(asked).toEqual(['cv/Thing']);
    const s = store.getState().shapes[0]!;
    expect(s.type === 'component' && s.data).toEqual({ n: 1, last: 'ping' });
  });

  test('a missing instance errors without loading anything', async () => {
    const r = await callComponent(createStore(), 'cv', 'ghost', 'ping', {}, async () => {
      throw new Error('should not load');
    });
    expect(r.isError).toBe(true);
  });
});
