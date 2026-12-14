// The contract between the bridge and the process its component commands run in (ADR-0020), and
// the shape a command's argument check answers in. One file, parsed with zod on both sides: the
// bridge never trusts what the command process says, and the process never trusts the bridge.

import { z } from 'zod';

/** One refusal of a command's arguments: where, and why. */
export const CommandIssue = z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() });

/** What `args.safeParse` answers. A real zod schema's answer fits it, and so does the one the
 *  command sandbox gives the bridge in its place (`canvas-ops.ts` `ComponentCommand`). */
export const CommandCheckResult = z.union([
  z.object({ success: z.literal(true), data: z.unknown() }),
  z.object({ success: z.literal(false), error: z.object({ issues: z.array(CommandIssue) }) }),
]);
export type CommandCheckResult = z.infer<typeof CommandCheckResult>;

/** The command names a component declares, and what is wrong with the shape of its export. */
export const CommandList = z.object({ names: z.array(z.string()), problems: z.array(z.string()) });
export type CommandList = z.infer<typeof CommandList>;

/** The three folders a canvas's component source lives in. */
export const CommandRoots = z.object({ own: z.string(), shared: z.string(), platform: z.string() });
export type CommandRoots = z.infer<typeof CommandRoots>;

/** A bundle the command process made, with what the bridge needs to know when it is stale: the
 *  hash of every file it read and the paths that did not exist but would have won a resolution. */
export const BuiltBundle = z.object({
  code: z.string(),
  inputs: z.array(z.tuple([z.string(), z.string()])),
  absent: z.array(z.string()),
});
export type BuiltBundle = z.infer<typeof BuiltBundle>;

/** Bridge to process. `open` carries either the file to bundle or a cached bundle to load. */
export const CommandRequest = z.discriminatedUnion('op', [
  z.object({ op: z.literal('open'), id: z.number(), file: z.string(), canvasId: z.string(), roots: CommandRoots, code: z.string().optional() }),
  z.object({ op: z.literal('check'), id: z.number(), name: z.string(), args: z.unknown() }),
  z.object({ op: z.literal('run'), id: z.number(), name: z.string(), data: z.unknown(), args: z.unknown() }),
]);
export type CommandRequest = z.infer<typeof CommandRequest>;

/** Process to bridge: the answer to one request, by id. */
export const CommandReply = z.object({
  id: z.number(),
  /** Sent once, before the answer to `open`, when the bundle is in hand, the engine's WebAssembly
   *  module is up and the sandbox is about to open: the bridge starts the sandbox's deadline from
   *  it. Not an answer. */
  sandboxing: z.literal(true).optional(),
  error: z.string().optional(),
  list: CommandList.optional(),
  built: BuiltBundle.optional(),
  check: CommandCheckResult.optional(),
  data: z.unknown().optional(),
});
export type CommandReply = z.infer<typeof CommandReply>;
