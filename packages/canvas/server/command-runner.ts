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
import { CommandQueueTimeout, CommandSlots } from './command-slots.ts';
import { PACKAGE_DIR } from './package-paths.ts';

const CHILD = fileURLToPath(new URL('./command-child.ts', import.meta.url));

/** The one set of slots of this bridge: every call to a component's commands takes one. */
export const commandSlots = new CommandSlots(RUNNER_LIMITS.maxProcesses);

/** The user and group the command process runs as when the bridge is root: `nobody`, which owns
 *  nothing, has no home and no shell, and is in no other group. */
export const COMMAND_UID = 65534;

/**
 * What starts the command process, ahead of `bun`. As root on Linux (the workspace image's
 * bridge), the process is started through `setpriv`, as `nobody` with no supplementary group and
 * `no_new_privs` set, so it can read only what is world-readable, write nothing the bridge owns,
 * signal none of the bridge's processes and gain nothing from a setuid file. Anywhere else (a
 * development machine, a CI runner, a bridge that is not root) it is already no more than the
 * bridge's own user, and nothing is added. THROWS when it should drop privileges and cannot: a
 * command process is never run as root.
 */
export function privilegePrefix(platform: string, uid: number | undefined, which: (name: string) => string | null): string[] {
  if (platform !== 'linux' || uid !== 0) return [];
  const setpriv = which('setpriv');
  if (!setpriv) throw new CommandProcessError('commands cannot run: the bridge is root and setpriv, which gives the command process up its privileges, is not installed');
  return [setpriv, `--reuid=${COMMAND_UID}`, `--regid=${COMMAND_UID}`, '--clear-groups', '--no-new-privs'];
}

/** A request waiting for its answer, and how to move the time it has left. */
interface Waiting {
  resolve: (r: CommandReply) => void;
  reject: (e: Error) => void;
  arm: (ms: number) => void;
}

function startProcess(ipc: (message: unknown) => void): ReturnType<typeof Bun.spawn> {
  return Bun.spawn([...privilegePrefix(process.platform, process.getuid?.(), Bun.which), process.execPath, '--no-env-file', '--no-install', CHILD], {
    cwd: PACKAGE_DIR,
    env: {},
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
    serialization: 'json',
    ipc,
  });
}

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
export async function openRemoteCommands(
  file: string,
  canvasId: string,
  roots: CommandRoots,
  options: { slots?: CommandSlots; queueMs?: number } = {},
): Promise<RemoteCommands> {
  const asked = Date.now();
  // At most `slots.max` command processes at once; the wait for one is part of the call's time.
  let release: () => void;
  try {
    release = await (options.slots ?? commandSlots).acquire(options.queueMs ?? RUNNER_LIMITS.queueMs);
  } catch (e) {
    throw e instanceof CommandQueueTimeout ? new CommandProcessError(e.message) : e;
  }
  const cached = cachedBundle(file, canvasId);
  const pending = new Map<number, Waiting>();
  let ended: Error | undefined;
  let disposed = false;
  let nextId = 1;
  /** When the process was about to open the sandbox, whose deadline runs from there. */
  let sandboxAt: number | undefined;

  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = startProcess((m) => onMessage(m));
  } catch (e) {
    release();
    throw e;
  }
  /** The process is over for this call: everything waiting on it fails with `why`. */
  function end(why: CommandProcessError): void {
    if (ended) return;
    ended = why;
    child.kill('SIGKILL');
    for (const waiting of pending.values()) waiting.reject(why);
    pending.clear();
  }
  // The slot is given back when the process is really gone, not when it was asked to go.
  void child.exited.then((code) => {
    release();
    if (!disposed) end(new CommandProcessError(`the command process ended unexpectedly (exit ${code}${child.signalCode ? `, ${child.signalCode}` : ''})`));
  });

  function onMessage(message: unknown): void {
    const reply = CommandReply.safeParse(message);
    if (!reply.success) return end(new CommandProcessError('the command process answered with something that is not a reply'));
    const waiting = pending.get(reply.data.id);
    if (reply.data.sandboxing) {
      // The bundle is in hand: from here the sandbox's own deadline (plus the grace) is the
      // time left, however long the wait for a slot and the build took.
      sandboxAt = Date.now();
      waiting?.arm(sandboxLeft());
      return;
    }
    pending.delete(reply.data.id);
    waiting?.resolve(reply.data);
  }
  const sandboxLeft = (): number => (sandboxAt ?? Date.now()) + SANDBOX_LIMITS.deadlineMs + RUNNER_LIMITS.graceMs - Date.now();

  /** One request, one answer, and the process stopped if the answer is not there by `budgetMs`. */
  const ask = (request: Body<CommandRequest>, budgetMs: number): Promise<CommandReply> => {
    if (ended) return Promise.reject(ended);
    const id = nextId++;
    return new Promise<CommandReply>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const arm = (ms: number): void => {
        clearTimeout(timer);
        timer = setTimeout(() => end(new CommandProcessError('the command ran past its deadline and was stopped')), Math.max(100, ms));
      };
      arm(budgetMs);
      pending.set(id, {
        resolve: (reply) => (clearTimeout(timer), resolve(reply)),
        reject: (error) => (clearTimeout(timer), reject(error)),
        arm,
      });
      child.send({ ...request, id });
    });
  };
  const answer = (reply: CommandReply): CommandReply => {
    if (reply.error !== undefined) throw new CommandProcessError(reply.error);
    return reply;
  };

  try {
    // The wait for a slot has been spent from the open budget; the sandbox's deadline replaces
    // what is left of it the moment the process is about to open the sandbox.
    const opened = answer(await ask({ op: 'open', file, canvasId, roots, ...(cached ? { code: cached.code } : {}) }, RUNNER_LIMITS.openMs - (Date.now() - asked)));
    if (!opened.list) throw new CommandProcessError('the command process opened nothing');
    if (opened.built) rememberBundle(file, canvasId, opened.built);
    const within = sandboxLeft;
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
