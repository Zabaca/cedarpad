// The command process (ADR-0020): one per call to a component's command, started by
// `command-runner.ts` with an empty environment and stopped by it. It bundles the component
// (`command-bundle.ts`) and runs the bundle in the QuickJS sandbox (`command-sandbox.ts`), and
// answers over the process channel in the shapes of `shared/command-wire.ts`.
//
// It is a process of its own, not a thread of the bridge's, because what it does can hang or take
// a process down: the bundler parses source a guest wrote, and the sandbox runs code that may sit
// in one built-in operation for hours. The bridge stops it from outside, and nothing in the bridge
// is shared with it.

import { CommandRequest, type CommandReply } from '../shared/command-wire.ts';
import { buildBundle } from './command-bundle.ts';
import { type CommandSandbox, openCommandSandbox } from './command-sandbox.ts';

let box: CommandSandbox | undefined;

const send = (reply: CommandReply): void => {
  process.send?.(reply);
};

async function handle(request: CommandRequest): Promise<CommandReply> {
  const { id } = request;
  if (request.op === 'open') {
    if (box) throw new Error('already open');
    const built = request.code === undefined ? await buildBundle({ file: request.file, roots: request.roots }) : undefined;
    // "sandboxing" is said once the engine's module is up, not before: the bridge's clock over the
    // sandbox (its deadline and the grace) must not also pay for compiling WebAssembly, which a busy
    // machine can take longer over than the whole deadline.
    box = await openCommandSandbox(built?.code ?? (request.code as string), { moduleReady: () => send({ id, sandboxing: true }) });
    return { id, list: box.list(), ...(built ? { built } : {}) };
  }
  if (!box) throw new Error('not open');
  if (request.op === 'check') return { id, check: box.check(request.name, request.args) };
  return { id, data: box.run(request.name, request.data, request.args) };
}

process.on('message', (raw: unknown) => {
  const parsed = CommandRequest.safeParse(raw);
  if (!parsed.success) process.exit(2);
  else {
    handle(parsed.data).then(send, (e: unknown) => send({ id: parsed.data.id, error: (e as Error).message }));
  }
});
// The bridge going away, or letting go, ends this process.
process.on('disconnect', () => process.exit(0));
