// The bridge's side of the command process (ADR-0020): start one, ask it to open a component's
// commands, check arguments and run, and stop it, from outside, when its own limits do not hold.
//
// The process gets nothing of the bridge's: an empty environment (no secret, no `.env`, since Bun's
// automatic loading of it is switched off), no stdin, no output, and a channel that carries only
// the JSON shapes of `shared/command-wire.ts`, which are parsed here before they are believed.
//
// Why a process and not a thread: a thread shares the bridge's memory, and a native crash in it
// (a source that overflows the parser's stack was seen to end the process with SIGILL) ends the
// bridge. A process that crashes or hangs is a failed call. The bridge's event loop is never held:
// every wait here is a promise.

import { fileURLToPath } from 'node:url';

import { type CommandCheckResult, CommandReply, type CommandList, type CommandRequest, type CommandRoots } from '../shared/command-wire.ts';
import { cachedBundle, rememberBundle } from './command-bundle.ts';
import { RUNNER_LIMITS, SANDBOX_LIMITS } from './command-limits.ts';
import { PACKAGE_DIR } from './package-paths.ts';

const CHILD = fileURLToPath(new URL('./command-child.ts', import.meta.url));

type Body<T> = T extends { id: number } ? Omit<T, 'id'> : never;

/** What went wrong in the command process (the command threw, ran out of time or memory, or the
 *  process ended): an Error whose message is safe to show, since it is text from the component or
 *  from the engine. */
export class CommandProcessError extends Error {}

/** A component's commands, open in a command process. Always `dispose()`. */
export interface RemoteCommands {
  /** True when the process had to build the bundle; false when the bridge had it cached. */
  built: boolean;
  list: CommandList;
  check(name: string, args: unknown): Promise<CommandCheckResult>;
  run(name: string, data: unknown, args: unknown): Promise<unknown>;
  /** Stops the process. */
  dispose(): void;
}

/**
 * Start a command process for `file` and open its commands in it. THROWS a `CommandProcessError`
 * when the file cannot be bundled, its top level throws, or the process runs past a limit or ends.
 */
export async function openRemoteCommands(file: string, canvasId: string, roots: CommandRoots): Promise<RemoteCommands> {
  const cached = cachedBundle(file, canvasId);
  const pending = new Map<number, { resolve: (r: CommandReply) => void; reject: (e: Error) => void }>();
  let ended: Error | undefined;
  let disposed = false;
  let nextId = 1;

  const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', CHILD], {
    cwd: PACKAGE_DIR,
    env: {},
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
    serialization: 'json',
    ipc: (message) => {
      const reply = CommandReply.safeParse(message);
      if (!reply.success) return end(new CommandProcessError('the command process answered with something that is not a reply'));
      const waiting = pending.get(reply.data.id);
      pending.delete(reply.data.id);
      waiting?.resolve(reply.data);
    },
  });
  /** The process is over for this call: everything waiting on it fails with `why`. */
  function end(why: CommandProcessError): void {
    if (ended) return;
    ended = why;
    child.kill('SIGKILL');
    for (const waiting of pending.values()) waiting.reject(why);
    pending.clear();
  }
  void child.exited.then((code) => {
    if (!disposed) end(new CommandProcessError(`the command process ended unexpectedly (exit ${code}${child.signalCode ? `, ${child.signalCode}` : ''})`));
  });

  /** One request, one answer, and the process stopped if the answer is not there by `budgetMs`. */
  const ask = (request: Body<CommandRequest>, budgetMs: number): Promise<CommandReply> => {
    if (ended) return Promise.reject(ended);
    const id = nextId++;
    const timer = setTimeout(() => end(new CommandProcessError('the command ran past its deadline and was stopped')), Math.max(100, budgetMs));
    return new Promise<CommandReply>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.send({ ...request, id });
    }).finally(() => clearTimeout(timer));
  };
  const answer = (reply: CommandReply): CommandReply => {
    if (reply.error !== undefined) throw new CommandProcessError(reply.error);
    return reply;
  };

  try {
    const opened = answer(await ask({ op: 'open', file, canvasId, roots, ...(cached ? { code: cached.code } : {}) }, RUNNER_LIMITS.openMs));
    if (!opened.list) throw new CommandProcessError('the command process opened nothing');
    if (opened.built) rememberBundle(file, canvasId, opened.built);
    const deadline = Date.now() + SANDBOX_LIMITS.deadlineMs + RUNNER_LIMITS.graceMs;
    const within = (): number => deadline - Date.now();
    const list = opened.list;
    return {
      built: opened.built !== undefined,
      list,
      check: async (name, args) => {
        const check = answer(await ask({ op: 'check', name, args }, within())).check;
        if (!check) throw new CommandProcessError('the command process did not answer the check');
        return check;
      },
      run: async (name, data, args) => answer(await ask({ op: 'run', name, data, args }, within())).data,
      dispose: () => {
        disposed = true;
        end(new CommandProcessError('closed'));
      },
    };
  } catch (e) {
    disposed = true;
    end(new CommandProcessError('closed'));
    throw e;
  }
}
