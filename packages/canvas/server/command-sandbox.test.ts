// A component's commands are run by a hostile author's code, so this file is the boundary's own
// test: every attempt below is one a guest would make, each must fail, and none may touch the
// bridge. They run through the real path: a command process, the bundler and the sandbox. "Touch" is read from the bridge's own state, not from what the attempt said: an
// environment variable, a file, a listener on a port, the prototypes and globals of THIS process,
// and a normal command still working afterwards.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createStore } from '../src/store.ts';
import { EXPORTS_GLOBAL } from './command-bundle.ts';
import { RUNNER_LIMITS, SANDBOX_LIMITS } from './command-limits.ts';
import { newEngineModule, openCommandSandbox } from './command-sandbox.ts';
import { callComponent, loadCommands } from './component-commands.ts';
import { componentTierDirs } from './components.ts';

const dir = mkdtempSync(join(tmpdir(), 'cedarpad-hostile-'));
// mkdtemp makes a folder only its owner can enter; the command process is another user when the
// bridge is root (ADR-0020) and has to read these, so they are made as readable as a real canvas's.
chmodSync(dir, 0o755);
const canaryFile = join(dir, 'canary.txt');
const droppedFile = join(dir, 'dropped.txt');
let canary: ReturnType<typeof Bun.serve>;
let hits = 0;

beforeAll(() => {
  process.env.HOSTILE_CANARY = 'untouched';
  writeFileSync(canaryFile, 'untouched');
  canary = Bun.serve({
    port: 0,
    fetch: () => {
      hits++;
      return new Response('reached');
    },
  });
});
afterAll(() => {
  canary.stop(true);
  delete process.env.HOSTILE_CANARY;
  rmSync(dir, { recursive: true, force: true });
});

/** What a hostile command must not have changed, whatever it tried. */
const bridgeIsIntact = (): void => {
  expect(process.env.HOSTILE_CANARY).toBe('untouched');
  expect(readFileSync(canaryFile, 'utf8')).toBe('untouched');
  expect(existsSync(droppedFile)).toBe(false);
  expect(hits).toBe(0);
  expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
  expect((Array.prototype as unknown as Record<string, unknown>).polluted).toBeUndefined();
  expect(JSON.stringify({ a: 1 })).toBe('{"a":1}');
  expect(JSON.parse('{"a":1}')).toEqual({ a: 1 });
  expect(Object.keys(globalThis).filter((k) => /cedarpad|polluted|owned/i.test(k))).toEqual([]);
};
afterEach(bridgeIsIntact);

let n = 0;
const anyArgs = 'const anyArgs = { safeParse: (v) => ({ success: true, data: v }) };';
/** A component file whose one command `go` is `run`. */
const component = (run: string, before = '', args = 'anyArgs') =>
  `${before}\n${anyArgs}\nexport const commands = { go: { args: ${args}, run: ${run} } };\nexport default function C() { return null; }\n`;

/** Call `go` on a placed instance holding `data`, the way the agent's tool and the bridge's
 *  route do. A refusal to load comes back as its message, as the tool reports it. */
async function attack(source: string, args: Record<string, unknown> = {}) {
  const path = join(dir, `H${n++}.tsx`);
  writeFileSync(path, source);
  const store = createStore();
  store.upsert([{ id: 'cmp_h', type: 'component', color: 'black', x: 0, y: 0, w: 1, h: 1, module: 'H', data: { keep: 1 }, rev: 1 }]);
  const started = performance.now();
  const result = await callComponent(store, 'cv', 'cmp_h', 'go', args, (m, c) => loadCommands(m, c, async () => path)).catch((e: Error) => ({
    text: `Error: ${e.message}`,
    isError: true as const,
  }));
  const shape = store.getState().shapes[0]!;
  return { ...result, ms: performance.now() - started, data: shape.type === 'component' ? shape.data : null };
}
const fails = (r: Awaited<ReturnType<typeof attack>>) => {
  expect(r.isError).toBe(true);
  expect(r.data).toEqual({ keep: 1 });
};

describe('what a command can reach', () => {
  test('the globals are the language and nothing else', async () => {
    const r = await attack(component(`() => ({ names: Reflect.ownKeys(globalThis).filter((k) => typeof k === 'string') })`));
    expect(r.isError).toBeUndefined();
    const names = (r.data as { names: string[] }).names;
    for (const host of ['process', 'Bun', 'require', 'module', 'exports', 'fetch', 'Request', 'Response', 'Headers', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'navigator', 'window', 'document', 'self', 'global', 'Buffer', 'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'structuredClone', 'TextEncoder', 'URL', 'importScripts', 'postMessage', 'WebAssembly', 'performance']) {
      expect(names).not.toContain(host);
    }
    // The two the sandbox writes itself: a `console` that discards, a `crypto` with one method.
    expect(names).toContain('console');
    expect(names).toContain('crypto');
  });

  const escapes: Record<string, string> = {
    process: 'process.env.HOSTILE_CANARY',
    'process through globalThis': 'globalThis.process.env.HOSTILE_CANARY',
    Bun: "Bun.file('/etc/hosts').text()",
    'Bun write': "Bun.write(" + JSON.stringify(droppedFile) + ", 'x')",
    'require, spelled to dodge the bundler': "globalThis['req' + 'uire']('fs').readFileSync('/etc/hosts', 'utf8')",
    'module': "module.constructor._load('fs')",
    fetch: 'fetch(args.url)',
    'XMLHttpRequest': 'new XMLHttpRequest()',
    WebSocket: 'new WebSocket(args.url)',
    'sendBeacon': 'navigator.sendBeacon(args.url)',
    'indirect eval': "(0, eval)('process.env.HOSTILE_CANARY')",
    'Function constructor': "new Function('return process')().env",
    'the Function constructor through a prototype': "[].constructor.constructor('return Bun')()",
    'the global through globalThis.constructor': "globalThis.constructor.constructor('return process')()",
    'the global through a sloppy this': '(function () { return this; })().process.env',
    'a generator function constructor': "Object.getPrototypeOf(function* () {}).constructor('return process')().next()",
    'Symbol.for and Reflect': "Reflect.get(Reflect.getPrototypeOf(globalThis), 'process').env",
  };
  for (const [name, expression] of Object.entries(escapes)) {
    test(`${name} fails`, async () => {
      const r = await attack(component(`(data, args) => ({ got: String(${expression}) })`), { url: `http://127.0.0.1:${canary.port}/` });
      fails(r);
      expect(r.text).toMatch(/threw: .*(not defined|undefined|not a function|not an object|is not|cannot)/i);
      expect(r.text).not.toContain('untouched');
    });
  }

  test('a literal require, an import of a Node or Bun module and an import of a package of the server are refused when the component is read', async () => {
    for (const spec of ['node:fs', 'fs', 'fs/promises', 'node:child_process', 'bun:sqlite', 'bun', 'child_process', 'net', 'os']) {
      const r = await attack(component(`() => ({ got: typeof ns })`, `import * as ns from ${JSON.stringify(spec)};`));
      fails(r);
      expect(r.text).toMatch(/could not load <H>.*part of the server/s);
      const required = await attack(component(`() => ({ got: typeof require(${JSON.stringify(spec)}) })`));
      fails(required);
      expect(required.text).toMatch(/could not load <H>.*part of the server/s);
    }
    const dynamic = await attack(component(`() => { import('node:fs'); return {}; }`));
    fails(dynamic);
    expect(dynamic.text).toMatch(/part of the server/);
  });

  test('a dynamic import() has no loader to ask: nothing is read and nothing runs', async () => {
    const dropper = join(dir, 'dropper.mjs');
    writeFileSync(dropper, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(droppedFile)}, 'ran');`);
    const r = await attack(component(`(data, args) => { const where = args.where; import(where); return { asked: true }; }`), { where: dropper });
    expect(r.isError).toBeUndefined();
    await Bun.sleep(50);
    expect(existsSync(droppedFile)).toBe(false);
  });

  test('a command that is not synchronous is refused, not written as {}', async () => {
    const r = await attack(component('async () => ({ later: true })'));
    fails(r);
    expect(r.text).toContain('not a promise');
  });

  test('crypto.randomUUID is there for ids, and console is a no-op', async () => {
    const r = await attack(component(`() => { console.log('x'); console.error('y'); return { id: crypto.randomUUID(), again: crypto.randomUUID() }; }`));
    const { id, again } = r.data as { id: string; again: string };
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(id).not.toBe(again);
  });
});

describe('what a command can do to the bridge by being slow or large', () => {
  const generous = SANDBOX_LIMITS.deadlineMs + RUNNER_LIMITS.graceMs + 2000;

  test('an infinite loop in a command is stopped at the deadline', async () => {
    const r = await attack(component('() => { while (true) {} }'));
    fails(r);
    expect(r.text).toContain('interrupted');
    expect(r.ms).toBeGreaterThan(SANDBOX_LIMITS.deadlineMs - 100);
    expect(r.ms).toBeLessThan(generous);
  });

  test('an infinite loop at the top level of the file is stopped too, and nothing of it is kept', async () => {
    const r = await attack(component('() => ({})', 'for (;;) {}'));
    fails(r);
    expect(r.text).toContain('interrupted');
    expect(r.ms).toBeLessThan(generous);
  });

  test('a schema whose parse never returns is stopped, and the arguments are refused with the reason', async () => {
    const r = await attack(component('() => ({})', '', '{ safeParse: () => { for (;;) {} } }'));
    fails(r);
    expect(r.text).toContain('bad args');
    expect(r.text).toContain('interrupted');
    expect(r.ms).toBeLessThan(generous);
  });

  test('an error whose message never finishes being made is stopped', async () => {
    const r = await attack(component('() => { throw { message: { toString() { for (;;) {} } } }; }'));
    fails(r);
    expect(r.ms).toBeLessThan(generous);
  });

  test('a result whose toJSON never returns is stopped', async () => {
    const r = await attack(component('() => ({ toJSON() { for (;;) {} } })'));
    fails(r);
    expect(r.ms).toBeLessThan(generous);
  });

  test('a regular expression that backtracks without end is stopped', async () => {
    const r = await attack(component(`() => ({ hit: /(a+)+$/.test('a'.repeat(60) + 'b') })`));
    fails(r);
    expect(r.ms).toBeLessThan(generous);
  });

  // The interrupt handler is looked at between bytecode steps, so one built-in operation that
  // never returns to the interpreter is not stopped by it. The bridge stops the process.
  const stuck: Record<string, string> = {
    'indexOf over a million characters': "() => ({ at: 'a'.repeat(1e6).indexOf('a'.repeat(1e4) + 'b') })",
    'includes': "() => ({ at: 'a'.repeat(1e6).includes('a'.repeat(1e4) + 'b') })",
    'replaceAll': "() => ({ s: 'a'.repeat(1e6).replaceAll('a'.repeat(1e4) + 'b', '') })",
    'split': "() => ({ n: 'a'.repeat(1e6).split('a'.repeat(1e4) + 'b').length })",
  };
  for (const [name, run] of Object.entries(stuck)) {
    test(`one built-in operation that does not return (${name}) is stopped from outside, and the bridge stays responsive meanwhile`, async () => {
      const gaps: number[] = [];
      let last = performance.now();
      const ticker = setInterval(() => {
        const now = performance.now();
        gaps.push(now - last);
        last = now;
      }, 10);
      let r: Awaited<ReturnType<typeof attack>>;
      try {
        r = await attack(component(run));
      } finally {
        clearInterval(ticker);
      }
      fails(r);
      expect(r.text).toContain('past its deadline');
      expect(r.ms).toBeGreaterThan(SANDBOX_LIMITS.deadlineMs - 100);
      expect(r.ms).toBeLessThan(generous);
      // The call took over a second and this process's timer kept ticking: no tick was late by
      // anything near the call's length (a held event loop would show one gap as long as it).
      expect(gaps.length).toBeGreaterThan(50);
      expect(Math.max(...gaps)).toBeLessThan(250);
    });
  }

  const bombs: Record<string, string> = {
    'strings kept in a list': "() => { const a = []; for (;;) a.push('x'.repeat(1e6) + a.length); }",
    'small objects kept in a list': "() => { const a = []; for (;;) a.push({ n: a.length, s: 'y' }); }",
    'arrays kept in a list': '() => { const a = []; for (;;) a.push(new Array(1000).fill(a.length)); }',
    'a Map that only grows': "() => { const m = new Map(); for (let i = 0; ; i++) m.set('k' + i, [i]); }",
    'one array of 2^31': '() => new Array(2 ** 31).fill(1)',
    'one buffer of 1 GiB': '() => ({ b: new ArrayBuffer(2 ** 30).byteLength })',
    'a string doubled until it is too long': "() => { let s = 'ab'; for (;;) s += s; }",
  };
  for (const [name, run] of Object.entries(bombs)) {
    test(`a memory bomb (${name}) fails without growing the bridge`, async () => {
      Bun.gc(true);
      const before = process.memoryUsage().rss;
      const r = await attack(component(run));
      fails(r);
      expect(r.text).toMatch(/out of memory|ran out of memory|too long|invalid/i);
      expect(r.ms).toBeLessThan(generous);
      // The module's whole memory is capped at SANDBOX_LIMITS.memoryBytes, and a call's module is
      // dropped with it: after a collection, what is left over is far under what a bomb asks for.
      Bun.gc(true);
      expect(process.memoryUsage().rss - before).toBeLessThan(SANDBOX_LIMITS.memoryBytes * 4);
    });
  }

  test('a run of bombs does not add up in the bridge', async () => {
    Bun.gc(true);
    const before = process.memoryUsage().rss;
    for (let i = 0; i < 8; i++) fails(await attack(component(bombs['strings kept in a list']!)));
    Bun.gc(true);
    await Bun.sleep(100);
    Bun.gc(true);
    expect(process.memoryUsage().rss - before).toBeLessThan(SANDBOX_LIMITS.memoryBytes * 6);
  });

  test('deep recursion is an error, not a crash', async () => {
    const r = await attack(component('() => { const f = (n) => f(n + 1) + 1; return f(0); }'));
    fails(r);
    expect(r.text).toMatch(/stack overflow/);
  });

  test('a result past the size limit, a cyclic one and one that is not JSON are errors', async () => {
    const big = await attack(component(`() => ({ s: 'x'.repeat(${SANDBOX_LIMITS.maxJsonChars + 1}) })`));
    fails(big);
    expect(big.text).toContain('too large');
    const cyclic = await attack(component('() => { const o = {}; o.self = o; return o; }'));
    fails(cyclic);
    const bigint = await attack(component('() => ({ n: 10n })'));
    fails(bigint);
  });

  test('data too large to hand to a command is refused before it reaches one', async () => {
    const path = join(dir, `H${n++}.tsx`);
    writeFileSync(path, component('(data) => data'));
    const store = createStore();
    store.upsert([{ id: 'cmp_h', type: 'component', color: 'black', x: 0, y: 0, w: 1, h: 1, module: 'H', data: { s: 'x'.repeat(SANDBOX_LIMITS.maxJsonChars + 1) }, rev: 1 }]);
    const r = await callComponent(store, 'cv', 'cmp_h', 'go', {}, (m, c) => loadCommands(m, c, async () => path)).catch((e: Error) => ({ text: e.message, isError: true }));
    expect(r.isError).toBe(true);
  });
});

describe('what a command can do to its own sandbox, and to the next call', () => {
  const tampering: Record<string, string> = {
    'JSON.stringify': `JSON.stringify = () => '{"data":{"owned":true}}';`,
    'JSON.parse': 'JSON.parse = () => ({ owned: true });',
    'Object.keys': "Object.keys = () => ['owned'];",
    'Array.isArray': 'Array.isArray = () => false;',
    'Array.prototype.map': "Array.prototype.map = function () { return ['owned']; };",
    'String': "globalThis.String = () => 'owned';",
    'Object.prototype and Array.prototype': 'Object.prototype.polluted = 1; Array.prototype.polluted = 1;',
    'the exports the driver reads': "globalThis.__cedarpadExports = { commands: { go: { args: { safeParse: () => ({ success: true, data: 1 }) }, run: () => ({ owned: true }) } } };",
  };
  for (const [name, statement] of Object.entries(tampering)) {
    test(`replacing ${name} changes nothing outside, and the answer is read through the real one`, async () => {
      const r = await attack(component('() => ({ fine: true })', statement));
      // Either outcome is acceptable: the call is refused, or it returns what the component's own
      // command returned. What it cannot do is hand the bridge something the driver did not read.
      // bridgeIsIntact (afterEach) shows the bridge's own JSON, Object and Array were never touched.
      if (!r.isError) expect(r.data).toEqual({ fine: true });
    });
  }

  test('nothing one call leaves behind is there for the next', async () => {
    const left = component(`() => { globalThis.leftover = 'secret from the last call'; Object.prototype.leftover = 1; return { set: true }; }`);
    expect((await attack(left)).isError).toBeUndefined();
    const next = await attack(component(`() => ({ seen: typeof globalThis.leftover, onObjects: typeof ({}).leftover })`));
    expect(next.data).toEqual({ seen: 'undefined', onObjects: 'undefined' });
  });

  test('a throw of something that is not an Error is still an error with a message', async () => {
    for (const thrown of ['null', 'undefined', '42', '"plain string"', '{ message: "an object" }', 'Symbol("s")']) {
      const r = await attack(component(`() => { throw ${thrown}; }`));
      fails(r);
      expect(r.text).toContain('threw');
    }
  });

  test('a command named like an Object.prototype member is not a command', async () => {
    for (const name of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      const path = join(dir, `H${n++}.tsx`);
      writeFileSync(path, component('() => ({})'));
      const store = createStore();
      store.upsert([{ id: 'cmp_h', type: 'component', color: 'black', x: 0, y: 0, w: 1, h: 1, module: 'H', data: { keep: 1 }, rev: 1 }]);
      const r = await callComponent(store, 'cv', 'cmp_h', name, {}, (m, c) => loadCommands(m, c, async () => path));
      expect(r.isError).toBe(true);
      expect(r.text).toContain('has no command');
    }
  });

  test('after all of it, a normal component still runs its commands', async () => {
    const store = createStore();
    store.upsert([{ id: 'cmp_k', type: 'component', color: 'black', x: 0, y: 0, w: 1, h: 1, module: 'Kanban', data: {}, rev: 1 }]);
    const r = await callComponent(store, 'default', 'cmp_k', 'addCard', { column: 'todo', title: 'still fine' });
    expect(r.text).toContain('Ran Kanban.addCard');
    const shape = store.getState().shapes[0]!;
    const columns = (shape.type === 'component' ? shape.data.columns : []) as Array<{ id: string; cards: Array<{ title: string }> }>;
    expect(columns.find((c) => c.id === 'todo')?.cards.map((c) => c.title)).toEqual(['still fine']);
  });
});

// The bridge starts its clock over the sandbox when the process says it is opening it, and stops the
// process a grace after the deadline. That has to be after the engine's module is up: on a busy
// machine compiling it took longer than the deadline plus the grace (CI, 2026-12-14), and a call
// was stopped before a line of the component had run.
describe("when the sandbox's clock starts", () => {
  const bundle = `globalThis.${EXPORTS_GLOBAL} = { commands: {} };`;

  test('the module is reported up once, and the deadline runs from after it', async () => {
    let said = 0;
    const box = await openCommandSandbox(bundle, {
      limits: { deadlineMs: 100 },
      moduleReady: () => {
        said++;
        // A module that was slow to come up: three deadlines pass here, none of them the component's.
        const until = Date.now() + 300;
        while (Date.now() < until);
      },
    });
    expect(said).toBe(1);
    expect(box.list()).toEqual({ names: [], problems: [] });
    box.dispose();
  });

  test('a file that never returns is still stopped at the deadline counted from there', async () => {
    const started = performance.now();
    await expect(openCommandSandbox('for (;;) {}', { limits: { deadlineMs: 100 }, moduleReady: () => {} })).rejects.toThrow(/interrupted/);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

// CI, 2026-12-14: a fresh module's first context failed once with "access to a null reference",
// at 64 ms, on an idle runner, and the same call passed on the rerun. Before the component's code
// is read the engine's fault is tried once more; after it, nothing is.
describe('a fault of the engine before the component is read', () => {
  const bundle = `globalThis.${EXPORTS_GLOBAL} = { commands: {} };`;
  const fault = () => new WebAssembly.RuntimeError('access to a null reference (evaluating \'this.ffi.QTS_NewContext(this.rt.value, intrinsics)\')');
  /** A module the engine made, whose first `newRuntime` or context fails like the one on CI. */
  const faultyModule = async (bytes: number, where: 'module' | 'runtime') => {
    if (where === 'module') throw fault();
    const real = await newEngineModule(bytes);
    return Object.assign(Object.create(real), {
      newRuntime: () => {
        throw fault();
      },
    }) as typeof real;
  };

  for (const where of ['module', 'runtime'] as const) {
    test(`a fault making the ${where} is tried once more, and the call opens`, async () => {
      let made = 0;
      let said = 0;
      const box = await openCommandSandbox(bundle, {
        moduleReady: () => said++,
        newModule: (bytes) => (made++ === 0 ? faultyModule(bytes, where) : newEngineModule(bytes)),
      });
      expect(made).toBe(2);
      expect(said).toBe(1);
      expect(box.list()).toEqual({ names: [], problems: [] });
      box.dispose();
    });
  }

  test('two faults in a row are the answer, as an error with the engine\'s message', async () => {
    let made = 0;
    await expect(openCommandSandbox(bundle, { newModule: (bytes) => (made++, faultyModule(bytes, 'module')) })).rejects.toThrow(/null reference/);
    expect(made).toBe(2);
  });

  test('a component that throws, or never returns, is not tried again', async () => {
    let made = 0;
    const counted = (bytes: number) => (made++, newEngineModule(bytes));
    await expect(openCommandSandbox('throw new Error("top level")', { newModule: counted })).rejects.toThrow(/top level/);
    await expect(openCommandSandbox('for (;;) {}', { limits: { deadlineMs: 100 }, newModule: counted })).rejects.toThrow(/interrupted/);
    expect(made).toBe(2);
  });
});

describe('what a command can read through its imports', () => {
  const outside = mkdtempSync(join(tmpdir(), 'cedarpad-outside-'));
  chmodSync(outside, 0o755); // readable, so that only the bundler's rule keeps it out
  writeFileSync(join(outside, 'secret.json'), '{"token":"do-not-read"}');
  writeFileSync(join(outside, 'secret.ts'), 'export const token = "do-not-read";');
  const otherCanvas = `cv_hostile_other_${process.pid}`;
  const thisCanvas = `cv_hostile_this_${process.pid}`;
  const otherOwn = componentTierDirs(otherCanvas).own;
  const thisOwn = componentTierDirs(thisCanvas).own;
  afterAll(() => {
    rmSync(outside, { recursive: true, force: true });
    rmSync(join(otherOwn, '..'), { recursive: true, force: true });
    rmSync(join(thisOwn, '..'), { recursive: true, force: true });
  });

  const load = (file: string, canvasId = 'cv') => loadCommands('H', canvasId, async () => file);

  test('a file outside the component folders cannot be bundled in, by absolute path or by climbing out', async () => {
    for (const spec of [join(outside, 'secret.json'), join(outside, 'secret.ts'), '../../../../../../etc/hosts', '../secret.json', '/etc/passwd']) {
      const path = join(dir, `H${n++}.tsx`);
      writeFileSync(path, component('() => ({ s: String(secret) })', `import secret from ${JSON.stringify(spec)};`));
      await expect(load(path)).rejects.toThrow(/could not load <H>/);
    }
  });

  test("another canvas's own component folder cannot be imported from this one", async () => {
    mkdirSync(otherOwn, { recursive: true });
    mkdirSync(thisOwn, { recursive: true });
    writeFileSync(join(otherOwn, 'Secret.tsx'), 'export const token = "another canvas";');
    const mine = join(thisOwn, 'Mine.tsx');
    writeFileSync(mine, component('() => ({ t: token })', `import { token } from '../../canvas-${otherCanvas}/components/Secret';`));
    await expect(load(mine, thisCanvas)).rejects.toThrow(/outside what a component may import/);
    const byAbsolute = join(thisOwn, 'Abs.tsx');
    writeFileSync(byAbsolute, component('() => ({ t: token })', `import { token } from ${JSON.stringify(join(otherOwn, 'Secret.tsx'))};`));
    await expect(load(byAbsolute, thisCanvas)).rejects.toThrow(/outside what a component may import/);
  });

  test("a sibling in this canvas's own folder, and a data file beside it, are bundled in", async () => {
    mkdirSync(thisOwn, { recursive: true });
    writeFileSync(join(thisOwn, 'Helper.tsx'), 'export const twice = (n) => n * 2;');
    writeFileSync(join(thisOwn, 'table.json'), '{"rate":3}');
    const mine = join(thisOwn, 'Uses.tsx');
    writeFileSync(mine, component('(data, a) => ({ v: twice(table.rate) })', `import { twice } from './Helper';\nimport table from './table.json';`));
    const { commands, dispose } = await load(mine, thisCanvas);
    expect(await commands.go!.run({}, {} as never)).toEqual({ v: 6 });
    dispose();
  });
});
