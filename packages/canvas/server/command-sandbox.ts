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
  type QuickJSWASMModule,
  shouldInterruptAfterDeadline,
} from 'quickjs-emscripten-core';
import { z } from 'zod';

import { CommandCheckResult, CommandList } from '../shared/command-wire.ts';
import { EXPORTS_GLOBAL } from './command-bundle.ts';
import { SANDBOX_LIMITS } from './command-limits.ts';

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
        error: {
          issues: issues.map(function (i) {
            return { path: (isArray(i.path) ? i.path : []).map(function (p) { return typeof p === 'number' ? p : text(p); }), message: text(i.message) };
          }),
        },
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
        return stringify({ failure: message(e) });
      } catch (_) {
        return '{"failure":"failed"}';
      }
    }
  };
})()`;

// A thrown value never has the shape of an answer: the driver wraps it as `{ failure }`.
const Reply = z.object({ failure: z.string().optional() }).passthrough();
const RunReply = z.object({ data: z.unknown().optional() });

/** An open sandbox with a component's bundle loaded into it. Always `dispose()`. */
export interface CommandSandbox {
  /** The command names it declares, and what is wrong with the shape of the export. */
  list(): CommandList;
  /** The command's `args.safeParse` on `args`. */
  check(name: string, args: unknown): CommandCheckResult;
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
 *
 * `moduleReady` is called once, when the WebAssembly module is compiled and instantiated and just
 * before the deadline starts. Compiling the module is the engine's own work, not the component's,
 * and on a busy machine it can take longer than the deadline, so the caller starts whatever clock
 * it keeps over this call from here, not from before the call.
 *
 * A fault of the engine itself before a line of the component has been read (the module will not
 * instantiate, a runtime or a context cannot be made: on CI, 2026-12-14, "access to a null
 * reference" out of the first context of a fresh module) is tried once more with a new module,
 * since nothing of the component, and nothing of the first module, is in play yet. The second
 * fault, and anything the component does, is the answer.
 */
export async function openCommandSandbox(
  bundle: string,
  options: { limits?: { [K in keyof typeof SANDBOX_LIMITS]?: number }; moduleReady?: () => void; newModule?: (memoryBytes: number) => Promise<QuickJSWASMModule> } = {},
): Promise<CommandSandbox> {
  const lim: { [K in keyof typeof SANDBOX_LIMITS]: number } = { ...SANDBOX_LIMITS, ...options.limits };
  let told = false;
  const moduleReady = (): void => {
    if (told) return;
    told = true;
    options.moduleReady?.();
  };
  const newModule = options.newModule ?? newEngineModule;
  try {
    return await openOnce(bundle, lim, moduleReady, newModule);
  } catch (e) {
    if (!(e instanceof EngineFault)) throw e;
    console.error(`[command-sandbox] the engine faulted before the component was read, trying once more: ${e.message}`);
  }
  try {
    return await openOnce(bundle, lim, moduleReady, newModule);
  } catch (e) {
    throw e instanceof EngineFault ? new SandboxError(e.message) : e;
  }
}

/** A fault of the engine, as opposed to the component: nothing of the component has run. */
class EngineFault extends Error {}

/** A new WebAssembly module of the engine, whose memory is at most `memoryBytes`. */
export function newEngineModule(memoryBytes: number): Promise<QuickJSWASMModule> {
  const pages = memoryBytes / WASM_PAGE;
  return newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory: new WebAssembly.Memory({ initial: Math.min(INITIAL_PAGES, pages), maximum: pages }) }));
}

async function openOnce(
  bundle: string,
  lim: { [K in keyof typeof SANDBOX_LIMITS]: number },
  moduleReady: () => void,
  newModule: (memoryBytes: number) => Promise<QuickJSWASMModule>,
): Promise<CommandSandbox> {
  let module: QuickJSWASMModule;
  let runtime: QuickJSRuntime;
  try {
    module = await newModule(lim.memoryBytes);
    moduleReady();
    runtime = module.newRuntime();
  } catch (e) {
    throw new EngineFault(`${(e as Error).name}: ${(e as Error).message}`.slice(0, 2000));
  }
  /** False until the component's code is first evaluated: what throws before is the engine's. */
  let componentRead = false;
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
    componentRead = true;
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
        if (parsed.data.failure !== undefined) throw new SandboxError(parsed.data.failure);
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
      list: () => call(CommandList, 'list'),
      check: (name, args) => call(CommandCheckResult, 'check', name, json(args ?? null)),
      run: (name, data, args) => call(RunReply, 'run', name, json(data), args === undefined ? '' : json(args)).data,
      dispose,
    };
  } catch (e) {
    dispose();
    if (componentRead) throw e;
    throw new EngineFault(`${(e as Error).name}: ${(e as Error).message}`.slice(0, 2000));
  }
}
