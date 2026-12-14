// Runs a component's `commands` where the component's code can reach nothing (ADR-0020).
//
// A command is a reducer a component declares next to its card. The bridge used to `import()` the
// component file into its own process to run one, so a component a guest wrote and a member
// approved ran with everything the bridge can reach. Now the file is bundled (`command-bundle.ts`)
// and the bundle runs in a QuickJS context compiled to WebAssembly:
//
//   - No host function is given to it, none: no `fetch`, no file system, no `process`, no `Bun`,
//     no `require`, no timer, no `console` that prints. What it has is the JavaScript language and
//     two things written here, in the script below: a `console` that discards and a
//     `crypto.randomUUID` made from `Math.random` (ids for the data, never secrets).
//   - Everything that crosses is one JSON string each way. The bridge never calls a function the
//     component made, never reads one of its objects, and validates what comes back.
//   - A fresh WebAssembly module, runtime and context for every call, so nothing a command did
//     (a changed prototype, a global, a memory bomb's heap) is there for the next one, and an
//     abort inside the module ends that call and nothing else.
//   - The runtime is given a memory limit and a stack limit, and an interrupt handler ends the
//     call at a deadline. The call runs on the bridge's thread, so the deadline is also the most
//     a hostile infinite loop holds the bridge's event loop.
//
// The `drive` function the script returns is held by this file only, so a component cannot
// replace it, and it captures the JSON and Object intrinsics before the component's code runs.

import variant from '@jitl/quickjs-wasmfile-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  shouldInterruptAfterDeadline,
} from 'quickjs-emscripten-core';
import { z } from 'zod';

import { EXPORTS_GLOBAL } from './command-bundle.ts';

export const SANDBOX_LIMITS = {
  /** The most memory the module may ever hold, as the WebAssembly memory's own maximum: a
   *  command that wants more fails with an out-of-memory error. This is the limit that binds.
   *  QuickJS's `setMemoryLimit` is set to the same figure, but this build has no
   *  `malloc_usable_size`, so it counts a few bytes per allocation and stops only a single
   *  allocation that is too large; a loop that allocates a little at a time is stopped here. */
  memoryBytes: 64 * 1024 * 1024,
  /** Call depth, in bytes of native stack: a recursion bomb is a catchable `InternalError`. */
  stackBytes: 512 * 1024,
  /** From the moment the sandbox opens, for the load, the check of the arguments and the run
   *  together. */
  deadlineMs: 1000,
  /** The most JSON text that crosses, either way. */
  maxJsonChars: 8 * 1024 * 1024,
} as const;

const WASM_PAGE = 65536;
const INITIAL_PAGES = 256;

const DRIVE = `(function () {
  'use strict';
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const keys = Object.keys;
  const isArray = Array.isArray;
  const text = String;
  const MAX = ${SANDBOX_LIMITS.maxJsonChars};

  const discard = function () {};
  globalThis.console = { log: discard, info: discard, warn: discard, error: discard, debug: discard, trace: discard, assert: discard, dir: discard, table: discard, group: discard, groupEnd: discard, time: discard, timeEnd: discard, count: discard };
  globalThis.crypto = {
    randomUUID: function () {
      return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
        const r = (Math.random() * 16) | 0;
        return (c === 'x' ? r : (r & 3) | 8).toString(16);
      });
    },
  };

  const message = function (e) {
    if (e === null || e === undefined) return 'the command ran out of memory or threw nothing';
    try {
      return text(e.message !== undefined ? e.message : e).slice(0, 2000);
    } catch (_) {
      return 'threw a value that cannot be shown';
    }
  };
  const out = function (value) {
    const s = stringify(value);
    if (typeof s !== 'string') throw new Error('the result is not JSON');
    if (s.length > MAX) throw new Error('the result is too large');
    return s;
  };
  const command = function (name) {
    const commands = globalThis.${EXPORTS_GLOBAL}.commands;
    if (typeof name !== 'string' || typeof commands !== 'object' || commands === null) throw new Error('no such command');
    return commands[name];
  };

  const ops = {
    list: function () {
      const commands = globalThis.${EXPORTS_GLOBAL}.commands;
      if (commands === undefined) return out({ names: [], problems: [] });
      if (typeof commands !== 'object' || commands === null || isArray(commands)) return out({ names: [], problems: ['commands: must be an object of commands'] });
      const names = keys(commands);
      const problems = [];
      for (const name of names) {
        const c = commands[name];
        if (typeof c !== 'object' || c === null) {
          problems.push(name + ': must be an object');
          continue;
        }
        if (typeof (c.args && c.args.safeParse) !== 'function') problems.push(name + '.args: must be a zod schema');
        if (typeof c.run !== 'function') problems.push(name + '.run: must be a function');
      }
      return out({ names, problems });
    },
    check: function (name, argsJson) {
      const c = command(name);
      const r = c.args.safeParse(parse(argsJson));
      if (r && r.success === true) return out({ success: true, data: r.data });
      const issues = r && r.error && r.error.issues;
      if (!isArray(issues)) throw new Error('the arguments were refused');
      return out({
        success: false,
        issues: issues.map(function (i) {
          return { path: (isArray(i.path) ? i.path : []).map(function (p) { return typeof p === 'number' ? p : text(p); }), message: text(i.message) };
        }),
      });
    },
    run: function (name, dataJson, argsJson) {
      const c = command(name);
      const next = c.run(parse(dataJson), argsJson === '' ? undefined : parse(argsJson));
      // A promise would be written as {}: a command is a reducer, and runs to its end here.
      if (next !== null && (typeof next === 'object' || typeof next === 'function') && typeof next.then === 'function') {
        throw new Error('a command must return the next data object, not a promise');
      }
      return out({ data: next });
    },
  };

  return function (op, a, b, c) {
    try {
      return ops[op](a, b, c);
    } catch (e) {
      try {
        return stringify({ error: message(e) });
      } catch (_) {
        return '{"error":"failed"}';
      }
    }
  };
})()`;

const Reply = z.object({ error: z.string().optional() }).passthrough();
const ListReply = z.object({ names: z.array(z.string()), problems: z.array(z.string()) });
const CheckReply = z.union([
  z.object({ success: z.literal(true), data: z.unknown().optional() }),
  z.object({ success: z.literal(false), issues: z.array(z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() })) }),
]);
const RunReply = z.object({ data: z.unknown().optional() });

export type CheckResult =
  | { success: true; data: unknown }
  | { success: false; error: { issues: Array<{ path: Array<string | number>; message: string }> } };

/** An open sandbox with a component's bundle loaded into it. Always `dispose()`. */
export interface CommandSandbox {
  /** The command names it declares, and what is wrong with the shape of the export. */
  list(): { names: string[]; problems: string[] };
  /** The command's `args.safeParse` on `args`. */
  check(name: string, args: unknown): CheckResult;
  /** The command's `run(data, args)`. THROWS an Error carrying the command's own message. */
  run(name: string, data: unknown, args: unknown): unknown;
  dispose(): void;
}

/** What went wrong inside the sandbox (the component threw, ran out of time or memory), as an
 *  Error whose message is safe to show: it is text from the component or from the engine. */
export class SandboxError extends Error {}

/**
 * Load `bundle` into a fresh sandbox. THROWS a `SandboxError` when the component's top level
 * throws (it touched `window`, `process`, anything the sandbox does not have), runs past the
 * deadline or runs out of memory; nothing is left open then.
 */
export async function openCommandSandbox(bundle: string, limits: Partial<typeof SANDBOX_LIMITS> = {}): Promise<CommandSandbox> {
  const lim = { ...SANDBOX_LIMITS, ...limits };
  const pages = lim.memoryBytes / WASM_PAGE;
  const module = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory: new WebAssembly.Memory({ initial: Math.min(INITIAL_PAGES, pages), maximum: pages }) }));
  const runtime: QuickJSRuntime = module.newRuntime();
  let context: QuickJSContext | undefined;
  let drive: QuickJSHandle | undefined;
  // A dispose that throws means the module aborted; it is this call's own module, so it is
  // dropped with the call and the answer the caller was about to get is kept.
  let closed = false;
  const dispose = (): void => {
    if (closed) return;
    closed = true;
    for (const close of [() => drive?.dispose(), () => context?.dispose(), () => runtime.dispose()]) {
      try {
        close();
      } catch {
        return;
      }
    }
  };
  try {
    runtime.setMemoryLimit(lim.memoryBytes);
    runtime.setMaxStackSize(lim.stackBytes);
    runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + lim.deadlineMs));
    context = runtime.newContext();
    const ctx = context;

    /** The text of an error handle, then the handle gone. */
    const failure = (handle: QuickJSHandle): SandboxError => {
      let message = 'the sandbox failed';
      try {
        const dumped = ctx.dump(handle) as { name?: unknown; message?: unknown } | string;
        message = typeof dumped === 'string' ? dumped : `${String(dumped.name ?? 'Error')}: ${String(dumped.message ?? '')}`;
      } catch {
        // an error that cannot be read is reported as the generic one
      }
      handle.dispose();
      return new SandboxError(message.slice(0, 2000));
    };

    const driver = ctx.unwrapResult(ctx.evalCode(DRIVE, 'sandbox-driver.js'));
    drive = driver;
    const loaded = ctx.evalCode(bundle, 'component.js');
    if (loaded.error) throw failure(loaded.error);
    loaded.value.dispose();

    /** One call of the driver: strings in, the string it answers out, parsed. */
    const call = <T extends z.ZodTypeAny>(shape: T, op: string, ...args: string[]): z.infer<T> => {
      const handles = [op, ...args].map((a) => ctx.newString(a));
      try {
        const result = ctx.callFunction(driver, ctx.undefined, ...handles);
        if (result.error) throw failure(result.error);
        const answer = ctx.typeof(result.value) === 'string' ? ctx.getString(result.value) : null;
        result.value.dispose();
        if (answer === null || answer.length > lim.maxJsonChars + 64) throw new SandboxError('the sandbox answered with something that is not JSON text');
        const parsed = Reply.safeParse(JSON.parse(answer));
        if (!parsed.success) throw new SandboxError('the sandbox answered with something that is not a reply');
        if (parsed.data.error !== undefined) throw new SandboxError(parsed.data.error);
        const typed = shape.safeParse(parsed.data);
        if (!typed.success) throw new SandboxError('the sandbox answered in the wrong shape');
        return typed.data;
      } finally {
        for (const h of handles) h.dispose();
      }
    };
    const json = (value: unknown): string => {
      const text = JSON.stringify(value) ?? '';
      if (text.length > lim.maxJsonChars) throw new SandboxError('too large to hand to a command');
      return text;
    };

    return {
      list: () => call(ListReply, 'list'),
      check: (name, args) => {
        const r = call(CheckReply, 'check', name, json(args ?? null));
        return r.success ? { success: true, data: r.data } : { success: false, error: { issues: r.issues } };
      },
      run: (name, data, args) => call(RunReply, 'run', name, json(data), args === undefined ? '' : json(args)).data,
      dispose,
    };
  } catch (e) {
    dispose();
    throw e;
  }
}
