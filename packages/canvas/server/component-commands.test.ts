import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createStore } from '../src/store.ts';
import { callComponent, loadCommands } from './component-commands.ts';

// A real file on disk behind the `resolve` seam, so the bundle and the sandbox are the ones
// production runs. Most fixtures carry a hand-rolled `safeParse`; the ones that import zod show
// that zod is bundled in whatever the file's directory has installed.
const dir = mkdtempSync(join(tmpdir(), 'cedarpad-cmds-'));
// mkdtemp makes a folder only its owner can enter; the command process is another user when the
// bridge is root (ADR-0020) and has to read these, so they are made as readable as a real canvas's.
chmodSync(dir, 0o755);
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
    const { commands, dispose } = await loadCommands('C', 'cv', fixture('Ok', commandsSource('ping')));
    expect(Object.keys(commands)).toEqual(['ping']);
    expect(await commands.ping!.run({}, {} as never)).toEqual({ last: 'ping' });
    dispose();
  });

  test('an edited file is bundled again, not served from the bundle cache', async () => {
    const resolve = fixture('Edited', commandsSource('before'));
    const first = await loadCommands('C', 'cv', resolve);
    expect(Object.keys(first.commands)).toEqual(['before']);
    first.dispose();
    fixture('Edited', commandsSource('after'));
    const second = await loadCommands('C', 'cv', resolve);
    expect(Object.keys(second.commands)).toEqual(['after']);
    second.dispose();
  });

  test('a component with no commands export has none', async () => {
    const { commands } = await loadCommands('C', 'cv', fixture('Plain', 'export default function C() { return null; }'));
    expect(commands).toEqual({});
  });

  test('react and the other packages a card imports are stand-ins, and zod is the real one', async () => {
    const resolve = fixture(
      'Card',
      `import { useState, type CSSProperties } from 'react';
       import * as React from 'react';
       import { z } from 'zod';
       const Ctx = React.createContext(null);
       export const commands = { add: { args: z.object({ n: z.number() }), run: (d, a) => ({ ...d, sum: (d.sum ?? 0) + a.n, uses: [typeof useState, typeof Ctx] }) } };
       export default function Card() { const [x] = useState(1); return <div style={{} as CSSProperties}>{x}</div>; }`,
    );
    const { commands, dispose } = await loadCommands('Card', 'cv', resolve);
    expect(await commands.add!.args.safeParse({ n: 2 })).toEqual({ success: true, data: { n: 2 } });
    const bad = await commands.add!.args.safeParse({ n: 'two' });
    expect(bad.success).toBe(false);
    expect(!bad.success && bad.error.issues[0]).toMatchObject({ path: ['n'] });
    expect(await commands.add!.run({ sum: 1 }, { n: 2 } as never)).toEqual({ sum: 3, uses: ['function', 'function'] });
    dispose();
  });

  test('a module that touches the DOM at the top level fails with a readable error', async () => {
    const resolve = fixture('Dom', 'const w = window.innerWidth;\nexport const commands = {};\nexport default function C() { return w; }');
    await expect(loadCommands('Dom', 'cv', resolve)).rejects.toThrow(/could not load <Dom>.*'window' is not defined.*top level/s);
  });

  test('a module that reaches for the server at the top level cannot be loaded either', async () => {
    const resolve = fixture('Srv', 'const home = process.env.HOME;\nexport const commands = {};\nexport default function C() { return home; }');
    await expect(loadCommands('Srv', 'cv', resolve)).rejects.toThrow(/could not load <Srv>.*'process' is not defined/s);
  });

  test('a commands export in the wrong shape is refused, naming the bad entry', async () => {
    const resolve = fixture('Bad', 'export const commands = { go: { args: {}, run: 1 } };\nexport default function C() { return null; }');
    await expect(loadCommands('Bad', 'cv', resolve)).rejects.toThrow(/go\.args.*zod schema/s);
    await expect(loadCommands('Bad', 'cv', resolve)).rejects.toThrow(/go\.run.*function/s);
  });
});

// Canvas ADR-0021: a Component a guest wrote runs its commands like any other. What keeps that
// safe is the sandbox and not a hold, so this is the file a guest could have written: its top
// level and its reducer run, with nothing of the bridge in reach.
describe('loadCommands and a Component a guest wrote', () => {
  test('its commands load and run, and what it reaches for is not there', async () => {
    const resolve = fixture(
      'ByGuest',
      `const reach = { process: typeof process, Bun: typeof Bun, fetch: typeof fetch };
       export const commands = { ping: { args: { safeParse: (v) => ({ success: true, data: v }) }, run: (d) => ({ ...d, reach }) } };
       export default function C() { return null; }`,
    );
    const { commands, dispose } = await loadCommands('ByGuest', 'cv', resolve);
    expect(await commands.ping!.run({}, {} as never)).toEqual({ reach: { process: 'undefined', Bun: 'undefined', fetch: 'undefined' } });
    dispose();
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

  test('an instance that became another component while its commands loaded is not written to', async () => {
    const store = createStore();
    store.upsert([{ id: 'cmp_1', type: 'component', color: 'black', x: 0, y: 0, w: 1, h: 1, module: 'Thing', data: { n: 1 }, rev: 1 }]);
    const r = await callComponent(store, 'cv', 'cmp_1', 'ping', {}, async (module, canvasId) => {
      // Between the call asking for Thing's commands and getting them (a queue, a bundle, an open),
      // the instance is replaced by another component's.
      store.upsert([{ id: 'cmp_1', type: 'component', color: 'black', x: 0, y: 0, w: 1, h: 1, module: 'Invoice', data: { total: 5 }, rev: 2 }]);
      return loadCommands(module, canvasId, fixture('Thing', commandsSource('ping')));
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('became a different component while it ran');
    const s = store.getState().shapes[0]!;
    expect(s.type === 'component' && [s.module, s.data]).toEqual(['Invoice', { total: 5 }]);
  });

  test('a missing instance errors without loading anything', async () => {
    const r = await callComponent(createStore(), 'cv', 'ghost', 'ping', {}, async () => {
      throw new Error('should not load');
    });
    expect(r.isError).toBe(true);
  });
});
