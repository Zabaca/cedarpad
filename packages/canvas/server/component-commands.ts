// Loads a component's `commands` export for `call_component`. A component declares its edits
// as named zod-typed pure reducers in its own .tsx (next to the default export), and the
// server runs that same file's reducers: one set of rules for the UI and the agent.
//
// They run in a QuickJS sandbox, never in this process (ADR-0020). The file is bundled with its
// imports (`command-bundle.ts`, cached by content: an edited component or sibling is a new
// bundle, an unchanged one is not rebuilt) and the bundle is loaded into a sandbox that has no
// host functions (`command-sandbox.ts`). The sandbox is opened per call and closed after it, so
// `loadCommands` hands back the commands together with the one thing that closes them.

import { existsSync, realpathSync } from 'node:fs';

import { describeOutsideAuthor } from '../shared/guest-author.ts';
import { type ComponentCommands, type OpResult, callComponentOp } from '../src/canvas-ops.ts';
import type { CanvasStore } from '../src/store.ts';
import { bundleCommands } from './command-bundle.ts';
import { type CommandSandbox, openCommandSandbox } from './command-sandbox.ts';
import { type ComponentInfo, componentTierDirs, listComponentDetails, ownComponentDir, resolveComponentFile } from './components.ts';

/** A component's commands, ready to run, and the closing of the sandbox they run in. */
export interface LoadedCommands {
  commands: ComponentCommands;
  dispose(): void;
}

/** The sandbox's commands as the op's own `ComponentCommands`: each `args.safeParse` and `run`
 *  is a call into the sandbox, which takes and answers JSON. */
function commandsOf(box: CommandSandbox, names: string[]): ComponentCommands {
  return Object.fromEntries(
    names.map((name) => [
      name,
      {
        // A schema that throws, or runs out of time, refuses the arguments with its message.
        args: {
          safeParse: (value: unknown) => {
            try {
              return box.check(name, value);
            } catch (e) {
              return { success: false as const, error: { issues: [{ path: [], message: (e as Error).message }] } };
            }
          },
        },
        run: (data: Record<string, unknown>, args: never) => box.run(name, data, args) as Record<string, unknown>,
      },
    ]),
  );
}

/** The component's commands, `{}` when it declares none. Throws a readable Error when the
 *  module cannot be bundled or loaded in the sandbox or its `commands` export is the wrong shape. */
export async function loadCommands(
  module: string,
  canvasId: string,
  resolve: (module: string, canvasId: string) => Promise<string> = resolveComponentFile,
  library: (canvasId: string) => Promise<ComponentInfo[]> = listComponentDetails,
): Promise<LoadedCommands> {
  const path = realpathSync(await resolve(module, canvasId));
  // The sandbox keeps a Component's code from the bridge, but a held Component is still not run
  // for anyone until a member approves it (ADR-0015, until the hold is removed): the canvas is
  // one directory, and a module a member wrote can import one a guest has since rewritten. Asked
  // last, right before the bundle is built, and of the store, which a held write reaches before
  // the file does.
  const own = ownComponentDir(canvasId);
  if (existsSync(own) && path.startsWith(`${realpathSync(own)}/`)) {
    const held = (await library(canvasId)).find((c) => c.tier === 'own' && c.heldBy);
    if (held?.heldBy) {
      throw new Error(
        `<${module}> cannot run its commands yet: this canvas has a component (${held.name}) written by ${describeOutsideAuthor(held.heldBy)} that no member has approved. A member approves it with the Approve button on its card on the canvas, or restore_component brings back a version a member wrote; use set_component_data meanwhile.`,
      );
    }
  }
  const cannot = (why: string): Error =>
    new Error(
      `could not load <${module}> to run its commands: ${why}. Commands run in a sandbox with no window, document, process, Bun, require or network, so a file with commands must not touch any of them at the top level, and may import only components of its own canvas, the shared library, the platform library and zod.`,
    );
  let box: CommandSandbox;
  try {
    box = await openCommandSandbox(await bundleCommands({ file: path, canvasId, roots: componentTierDirs(canvasId) }));
  } catch (e) {
    throw cannot((e as Error).message);
  }
  try {
    const { names, problems } = box.list();
    if (problems.length) {
      throw new Error(`<${module}> exports \`commands\` in the wrong shape (want { name: { args: zod schema, run: (data, args) => data } }): ${problems.join('; ')}`);
    }
    if (!names.length) {
      box.dispose();
      return { commands: {}, dispose: () => {} };
    }
    return { commands: commandsOf(box, names), dispose: () => box.dispose() };
  } catch (e) {
    box.dispose();
    throw e;
  }
}

/** `call_component`: load the instance's module's commands, then run one against the
 * instance's live data. Shared by the chat tool and the bridge route (the MCP edge). */
export async function callComponent(
  store: CanvasStore,
  canvasId: string,
  id: string,
  command: string,
  args: unknown,
  load: (module: string, canvasId: string) => Promise<LoadedCommands> = loadCommands,
): Promise<OpResult> {
  const shape = store.getState().shapes.find((s) => s.id === id);
  if (!shape || shape.type !== 'component') return callComponentOp(store, id, {}, command, args);
  const loaded = await load(shape.module, canvasId);
  try {
    return callComponentOp(store, id, loaded.commands, command, args);
  } finally {
    loaded.dispose();
  }
}
