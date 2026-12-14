// Loads a component's `commands` export for `call_component`. A component declares its edits
// as named zod-typed pure reducers in its own .tsx (next to the default export), and the
// server runs that same file's reducers: one set of rules for the UI and the agent.
//
// They run in a QuickJS sandbox inside a process of their own, never in the bridge (ADR-0020).
// The process bundles the file with its imports (`command-bundle.ts`, cached here by content: an
// edited component or sibling is a new bundle, an unchanged one is not rebuilt) and loads the
// bundle into a sandbox that has no host functions (`command-sandbox.ts`); `command-runner.ts`
// starts it, talks to it and stops it. The process is opened per call and stopped after it, so
// `loadCommands` hands back the commands together with the one thing that closes them.

import { existsSync, realpathSync } from 'node:fs';

import { describeOutsideAuthor } from '../shared/guest-author.ts';
import { type ComponentCommands, type OpResult, callComponentOp } from '../src/canvas-ops.ts';
import type { CanvasStore } from '../src/store.ts';
import { openRemoteCommands, type RemoteCommands } from './command-runner.ts';
import { type ComponentInfo, componentTierDirs, listComponentDetails, ownComponentDir, resolveComponentFile } from './components.ts';

/** A component's commands, ready to run, and the closing of the process they run in. */
export interface LoadedCommands {
  commands: ComponentCommands;
  dispose(): void;
}

/** The process's commands as the op's own `ComponentCommands`: each `args.safeParse` and `run`
 *  is a call into the process, which takes and answers JSON. */
function commandsOf(remote: RemoteCommands): ComponentCommands {
  return Object.fromEntries(
    remote.list.names.map((name) => [
      name,
      {
        // A schema that throws, or runs out of time, refuses the arguments with its message.
        args: {
          safeParse: async (value: unknown) => {
            try {
              return await remote.check(name, value);
            } catch (e) {
              return { success: false as const, error: { issues: [{ path: [], message: (e as Error).message }] } };
            }
          },
        },
        run: async (data: Record<string, unknown>, args: never) => (await remote.run(name, data, args)) as Record<string, unknown>,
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
  let remote: RemoteCommands;
  try {
    remote = await openRemoteCommands(path, canvasId, componentTierDirs(canvasId));
  } catch (e) {
    throw cannot((e as Error).message);
  }
  const { names, problems } = remote.list;
  if (problems.length) {
    remote.dispose();
    throw new Error(`<${module}> exports \`commands\` in the wrong shape (want { name: { args: zod schema, run: (data, args) => data } }): ${problems.join('; ')}`);
  }
  if (!names.length) {
    remote.dispose();
    return { commands: {}, dispose: () => {} };
  }
  return { commands: commandsOf(remote), dispose: () => remote.dispose() };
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
  if (!shape || shape.type !== 'component') return await callComponentOp(store, id, {}, command, args);
  const loaded = await load(shape.module, canvasId);
  try {
    // The commands are `shape.module`'s, read before anything was loaded: a change of the instance's
    // module during the load (queueing, bundling, opening) is then seen and nothing is written.
    return await callComponentOp(store, id, loaded.commands, command, args, shape.module);
  } finally {
    loaded.dispose();
  }
}
