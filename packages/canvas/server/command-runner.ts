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

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { type CommandCheckResult, CommandReply, type CommandList, type CommandRequest, type CommandRoots } from '../shared/command-wire.ts';
import { cachedBundle, rememberBundle } from './command-bundle.ts';
import { RUNNER_LIMITS, SANDBOX_LIMITS } from './command-limits.ts';
import { CommandQueueTimeout, CommandSlots } from './command-slots.ts';
import { CommandUids, CommandUidsExhausted } from './command-uids.ts';
import { PACKAGE_DIR } from './package-paths.ts';

const CHILD = fileURLToPath(new URL('./command-child.ts', import.meta.url));

/** The one set of slots of this bridge: every call to a component's commands takes one. */
export const commandSlots = new CommandSlots(RUNNER_LIMITS.maxProcesses);

/** The first user and group a command process runs as when the bridge is root: `nobody`, which
 *  owns nothing, has no home and no shell, and is in no other group. The next ones count down from
 *  it (see `takeUid`). */
export const COMMAND_UID = 65534;

/** Where `setpriv` is, fixed: a name looked up on a PATH is one more thing that can be moved. */
export const SETPRIV = '/usr/bin/setpriv';

/**
 * What starts the command process, ahead of `bun`. As root on Linux (the workspace image's
 * bridge), the process is started through `setpriv`, as the user `uid` with no supplementary group
 * and `no_new_privs` set, so it can read only what is world-readable, write nothing the bridge
 * owns, signal none of the bridge's processes and gain nothing from a setuid file. Anywhere else (a
 * development machine, a CI runner, a bridge that is not root) it is already no more than the
 * bridge's own user, and nothing is added. THROWS when it should drop privileges and cannot: a
 * command process is never run as root.
 */
export function privilegePrefix(platform: string, bridgeUid: number | undefined, uid: number, exists: (path: string) => boolean): string[] {
  if (platform !== 'linux' || bridgeUid !== 0) return [];
  if (!exists(SETPRIV)) throw new CommandProcessError(`commands cannot run: the bridge is root and ${SETPRIV}, which gives the command process up its privileges, is not there`);
  return [SETPRIV, `--reuid=${uid}`, `--regid=${uid}`, '--clear-groups', '--no-new-privs'];
}

/** How many users, counting down from `COMMAND_UID`, command processes may run as. A user that
 *  could not be cleaned is not used again, so the count is also how many of those a bridge can
 *  take before commands are refused; it is far above the processes alive at once. */
export const COMMAND_UID_COUNT = 64;

/** Where the shell that kills a user's processes is, fixed for the same reason as `SETPRIV`. */
export const SHELL = '/bin/sh';

/**
 * What kills every process running as `uid`, or `undefined` where there is nothing to clean (the
 * process is not started as another user: see `privilegePrefix`). It is `setpriv` as that user,
 * with no group and `no_new_privs`, running `kill -9 -1`: a signal to every process the user may
 * signal, which is its own and no one else's, and which the kernel delivers with no process of the
 * user able to fork past it. THROWS when `privilegePrefix` does.
 */
export function cleanupCommand(platform: string, bridgeUid: number | undefined, uid: number, exists: (path: string) => boolean): string[] | undefined {
  const prefix = privilegePrefix(platform, bridgeUid, uid, exists);
  return prefix.length === 0 ? undefined : [...prefix, SHELL, '-c', 'kill -9 -1'];
}

/** How long cleaning a user may take before it counts as failed. */
const CLEANUP_MS = 5_000;

/** Whether the text of a `/proc/<pid>/status` is of a process, not a zombie, that has `uid` as its
 *  real, effective or saved user (the filesystem user follows the effective one). */
export function statusRunsAs(status: string, uid: number): boolean {
  if (/^State:\s+Z/m.test(status)) return false;
  const ids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(status);
  return ids !== null && ids.slice(1, 4).some((id) => Number(id) === uid);
}

/** Whether any process of this machine's `/proc` runs as `uid`. Read by the bridge, as root, so
 *  what a process of that user says or does not say decides nothing. A process that ends while it
 *  is looked at is not one. */
export function anyRunningAs(uid: number): boolean {
  return readdirSync('/proc').some((name) => {
    if (!/^\d+$/.test(name)) return false;
    try {
      return statusRunsAs(readFileSync(`/proc/${name}/status`, 'utf8'), uid);
    } catch {
      return false;
    }
  });
}

/**
 * Kill what is left running as `uid` and say whether nothing is. The cleaner's own answer (its exit
 * code, what it printed) decides nothing, since a process of that user could fake it: after it has
 * run, the bridge looks at `/proc` until no process has the user as its real, effective or saved
 * id (SIGKILL is not instant), and gives the user up when one still does at `timeoutMs`. True
 * without looking when there is nothing to clean (the bridge is not root on Linux). REJECTS when
 * `cleanupCommand` throws or the cleaner cannot be spawned.
 */
export async function cleanUid(
  uid: number,
  argv: string[] | undefined = cleanupCommand(process.platform, process.getuid?.(), uid, existsSync),
  timeoutMs = CLEANUP_MS,
  stillRunning: (uid: number) => boolean = anyRunningAs,
): Promise<boolean> {
  if (!argv) return true;
  const deadline = Date.now() + timeoutMs;
  const cleaner = Bun.spawn(argv, { cwd: PACKAGE_DIR, env: {}, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
  const stop = setTimeout(() => cleaner.kill('SIGKILL'), timeoutMs);
  const [err, code] = await Promise.all([drain(cleaner.stderr, 500), cleaner.exited]);
  clearTimeout(stop);
  while (stillRunning(uid)) {
    if (Date.now() >= deadline) {
      console.error(`[commands] cleaning user ${uid} failed: a process still runs as it (cleaner exit ${code}: ${err || '(no output)'})`);
      return false;
    }
    await Bun.sleep(25);
  }
  return true;
}

/** The users the command processes run as. Each live process gets its own, so that one guest's
 *  process is never the same user as another's: two processes of one user may read each other's
 *  memory and `/proc` entries (`setpriv` cannot mark a process non-dumpable, and Bun cannot call
 *  `prctl`). A user is cleaned (`cleanUid`) when its process is gone, before another gets it. */
export const commandUids = new CommandUids(COMMAND_UID, COMMAND_UID_COUNT, (uid) => cleanUid(uid));

/** The users the command processes now alive run as (for the tests to look at). */
export const liveCommandUids = (): number[] => commandUids.live();

/** A request waiting for its answer, and how to move the time it has left. */
interface Waiting {
  op: CommandRequest['op'];
  resolve: (r: CommandReply) => void;
  reject: (e: Error) => void;
  arm: (ms: number) => void;
}

/** The first `cap` characters of what a stream carries, read to its end so the process never
 *  blocks writing it. One decoder reads every chunk, so a character that arrives in two is whole. */
export async function drain(stream: unknown, cap: number): Promise<string> {
  let text = '';
  const decoder = new TextDecoder();
  try {
    for await (const chunk of stream as AsyncIterable<Uint8Array>) if (text.length < cap) text += decoder.decode(chunk, { stream: true });
    text += decoder.decode();
  } catch {
    // The stream ended badly; what was read is what there is.
  }
  return text.slice(0, cap).replace(/\s+/g, ' ').trim();
}

const COMMAND_ARGV = ['--no-env-file', '--no-install'];

function startProcess(ipc: (message: unknown) => void, uid: number): ReturnType<typeof Bun.spawn> {
  return Bun.spawn([...privilegePrefix(process.platform, process.getuid?.(), uid, existsSync), process.execPath, ...COMMAND_ARGV, CHILD], {
    cwd: PACKAGE_DIR,
    env: {},
    stdin: 'ignore',
    stdout: 'ignore',
    // Kept, so a process that cannot start (a failed `setpriv`, a crash) says why in the log.
    stderr: 'pipe',
    serialization: 'json',
    ipc,
  });
}

let checked: Promise<void> | undefined;
/**
 * Start a command process that does nothing but say which user it runs as, and log the answer
 * once: the user it runs as, or, when it cannot start (`setpriv` refused under the sandbox's own
 * kernel, say), the reason it gave. Never throws. For the bridge's start-up.
 */
export function checkCommandProcess(): Promise<void> {
  checked ??= (async () => {
    let uid: number | undefined;
    try {
      uid = commandUids.take();
      const child = Bun.spawn(
        [...privilegePrefix(process.platform, process.getuid?.(), uid, existsSync), process.execPath, ...COMMAND_ARGV, '-e', 'process.stdout.write(String(process.getuid?.()))'],
        { cwd: PACKAGE_DIR, env: {}, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      );
      const stop = setTimeout(() => child.kill('SIGKILL'), RUNNER_LIMITS.openMs);
      const [out, err, code] = await Promise.all([drain(child.stdout, 100), drain(child.stderr, 2000), child.exited]);
      clearTimeout(stop);
      if (code === 0) console.log(`[commands] command process check: runs as uid ${out} (the bridge is uid ${process.getuid?.() ?? 'unknown'})`);
      else console.error(`[commands] command process check FAILED, commands will fail: exit ${code}: ${err || '(no output)'}`);
    } catch (e) {
      console.error(`[commands] command process check FAILED, commands will fail: ${(e as Error).message}`);
    } finally {
      if (uid !== undefined) await commandUids.giveBack(uid);
    }
  })();
  return checked;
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
  options: { slots?: CommandSlots; uids?: CommandUids; queueMs?: number } = {},
): Promise<RemoteCommands> {
  const asked = Date.now();
  const uids = options.uids ?? commandUids;
  // At most `slots.max` command processes at once, no canvas holding all of them; the wait for one
  // is part of the call's time.
  let release: () => void;
  try {
    release = await (options.slots ?? commandSlots).acquire(options.queueMs ?? RUNNER_LIMITS.queueMs, canvasId);
  } catch (e) {
    throw e instanceof CommandQueueTimeout ? new CommandProcessError(e.message) : e;
  }
  const pending = new Map<number, Waiting>();
  let ended: Error | undefined;
  let disposed = false;
  let nextId = 1;
  /** When the process was about to open the sandbox, whose deadline runs from there. */
  let sandboxAt: number | undefined;

  // Until the process exists, anything that throws gives the slot back.
  let cached: ReturnType<typeof cachedBundle>;
  let child: ReturnType<typeof Bun.spawn>;
  let uid: number | undefined;
  try {
    uid = uids.take();
    cached = cachedBundle(file, canvasId);
    child = startProcess((m) => onMessage(m), uid);
  } catch (e) {
    if (uid !== undefined) uids.discard(uid);
    release();
    throw e instanceof CommandUidsExhausted ? new CommandProcessError(e.message) : e;
  }
  const ranAs = uid;
  const stderr = drain(child.stderr, 2000);
  /** The process is over for this call: everything waiting on it fails with `why`. */
  function end(why: CommandProcessError): void {
    if (ended) return;
    ended = why;
    child.kill('SIGKILL');
    for (const waiting of pending.values()) waiting.reject(why);
    pending.clear();
  }
  // The slot is given back when the process is really gone, not when it was asked to go, and the
  // user after what an escaped child left running as it has been killed.
  void child.exited.then(async (code) => {
    release();
    void uids.giveBack(ranAs);
    // A process that was not stopped by the bridge and did not exit cleanly says why in the log.
    const stoppedByUs = disposed || ended !== undefined;
    const how = `exit ${code}${child.signalCode ? `, ${child.signalCode}` : ''}`;
    if (!stoppedByUs && code !== 0) console.error(`[commands] a command process ended unexpectedly (${how}): ${(await stderr) || '(no output)'}`);
    if (!disposed) end(new CommandProcessError(`the command process ended unexpectedly (${how})`));
  });

  function onMessage(message: unknown): void {
    const reply = CommandReply.safeParse(message);
    if (!reply.success) return end(new CommandProcessError('the command process answered with something that is not a reply'));
    const waiting = pending.get(reply.data.id);
    if (reply.data.sandboxing) {
      // Said once, while the process is opening, and nowhere else: a process that says it again
      // (or in answer to a check or a run) is not the one that was started.
      if (sandboxAt !== undefined || waiting?.op !== 'open') return end(new CommandProcessError('the command process answered out of turn'));
      // The bundle is in hand: from here the sandbox's own deadline (plus the grace) is the
      // time left, however long the wait for a slot and the build took.
      sandboxAt = Date.now();
      waiting.arm(sandboxLeft());
      return;
    }
    pending.delete(reply.data.id);
    waiting?.resolve(reply.data);
  }
  // The whole call, from asking to the last answer, is at most the open budget plus the sandbox's
  // deadline plus the grace, whenever the process says it is opening the sandbox.
  const sandboxLeft = (): number =>
    Math.min((sandboxAt ?? Date.now()) + SANDBOX_LIMITS.deadlineMs + RUNNER_LIMITS.graceMs, asked + RUNNER_LIMITS.openMs + SANDBOX_LIMITS.deadlineMs + RUNNER_LIMITS.graceMs) - Date.now();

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
        op: request.op,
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
