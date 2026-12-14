import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { clearBundleCache } from './command-bundle.ts';
import { anyRunningAs, checkCommandProcess, cleanupCommand, cleanUid, COMMAND_UID, CommandProcessError, drain, liveCommandUids, openRemoteCommands, privilegePrefix, SETPRIV, SHELL, statusRunsAs } from './command-runner.ts';
import { CommandSlots } from './command-slots.ts';
import { CommandUids } from './command-uids.ts';
import { componentTierDirs } from './components.ts';

const dir = mkdtempSync(join(tmpdir(), 'cedarpad-runner-'));
// mkdtemp makes a folder only its owner can enter; the command process is another user when the
// bridge is root (ADR-0020), and has to read the components of a real canvas, which are not private.
chmodSync(dir, 0o755);
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = join(dir, 'Plain.tsx');
const roots = componentTierDirs('cv');
beforeAll(() => writeFileSync(file, 'export const commands = {};'));
afterEach(clearBundleCache);

/** Whether a spawn is a command process (and not the cleaner that, as root, follows each one). */
const isCommandProcess = (command: string[]): boolean => command.some((part) => part.endsWith('command-child.ts'));

describe('the command process', () => {
  const realSpawn = Bun.spawn;
  afterEach(() => {
    Bun.spawn = realSpawn;
  });

  test('is started with nothing of the bridge: an empty environment, no .env, no stdin and no output', async () => {
    process.env.RUNNER_TEST_SECRET = 'must-not-reach-the-process';
    const seen: Array<{ command: string[]; options: Record<string, unknown> }> = [];
    Bun.spawn = ((command: string[], options: Record<string, unknown>) => {
      if (isCommandProcess(command)) seen.push({ command, options });
      return realSpawn(command, options as never);
    }) as typeof Bun.spawn;
    try {
      const remote = await openRemoteCommands(file, 'cv', roots);
      remote.dispose();
    } finally {
      delete process.env.RUNNER_TEST_SECRET;
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]!.options.env).toEqual({});
    expect(seen[0]!.options).toMatchObject({ stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', serialization: 'json' });
    expect(seen[0]!.command).toContain('--no-env-file');
  });

  test('that ends on its own (a crash, a kill from outside) fails the call that waits on it, and the next call is unaffected', async () => {
    let child: ReturnType<typeof Bun.spawn> | undefined;
    Bun.spawn = ((command: string[], options: Record<string, unknown>) => {
      const started = realSpawn(command, options as never);
      if (isCommandProcess(command)) child = started;
      return started;
    }) as typeof Bun.spawn;
    const remote = await openRemoteCommands(file, 'cv', roots);
    Bun.spawn = realSpawn;
    child!.kill('SIGKILL');
    await expect(remote.check('anything', {})).rejects.toThrow(/ended unexpectedly|stopped/);
    remote.dispose();
    const next = await openRemoteCommands(file, 'cv', roots);
    next.dispose();
    expect(next.list.names).toEqual([]);
  });

  test('is stopped when the call ends, and a call on a stopped process fails at once', async () => {
    const remote = await openRemoteCommands(file, 'cv', roots);
    remote.dispose();
    await expect(remote.check('anything', {})).rejects.toThrow();
  });
});

describe('what the command process runs as', () => {
  const there = (path: string) => path === SETPRIV;

  test('as root on Linux it is started through /usr/bin/setpriv as the given user, with no groups and no new privileges', () => {
    expect(privilegePrefix('linux', 0, COMMAND_UID, there)).toEqual(['/usr/bin/setpriv', `--reuid=${COMMAND_UID}`, `--regid=${COMMAND_UID}`, '--clear-groups', '--no-new-privs']);
    expect(privilegePrefix('linux', 0, 65533, there)[1]).toBe('--reuid=65533');
    expect(COMMAND_UID).toBe(65534);
    expect(SETPRIV).toBe('/usr/bin/setpriv');
  });

  test('as root on Linux without /usr/bin/setpriv it is refused, never run as root, and no PATH is searched', () => {
    expect(() => privilegePrefix('linux', 0, COMMAND_UID, () => false)).toThrow(CommandProcessError);
    expect(() => privilegePrefix('linux', 0, COMMAND_UID, (path) => path === 'setpriv' || path === '/tmp/setpriv')).toThrow(CommandProcessError);
  });

  test('for a user that is not root, or off Linux, nothing is added: it is already only the bridge user', () => {
    expect(privilegePrefix('linux', 1000, COMMAND_UID, there)).toEqual([]);
    expect(privilegePrefix('linux', undefined, COMMAND_UID, there)).toEqual([]);
    expect(privilegePrefix('darwin', 0, COMMAND_UID, there)).toEqual([]);
  });

  test('each command process alive at once has a user of its own, and gives it back when it is gone', async () => {
    // Three canvases: one canvas holds at most two of the three slots.
    const a = await openRemoteCommands(file, 'cv1', roots);
    const b = await openRemoteCommands(file, 'cv2', roots);
    const c = await openRemoteCommands(file, 'cv3', roots);
    expect(liveCommandUids()).toEqual([COMMAND_UID - 2, COMMAND_UID - 1, COMMAND_UID]);
    a.dispose();
    b.dispose();
    c.dispose();
    await Bun.sleep(300);
    expect(liveCommandUids()).toEqual([]);
  });

  test('as root on Linux a user is cleaned by that user running `kill -9 -1`, through /bin/sh; elsewhere there is nothing to clean', () => {
    expect(cleanupCommand('linux', 0, 65533, there)).toEqual([...privilegePrefix('linux', 0, 65533, there), SHELL, '-c', 'kill -9 -1']);
    expect(cleanupCommand('linux', 0, 65533, there)?.slice(0, 2)).toEqual([SETPRIV, '--reuid=65533']);
    expect(SHELL).toBe('/bin/sh');
    expect(cleanupCommand('linux', 1000, 65533, there)).toBeUndefined();
    expect(cleanupCommand('darwin', 0, 65533, there)).toBeUndefined();
    // Where it should drop privileges and cannot, it refuses: a user is never cleaned as root.
    expect(() => cleanupCommand('linux', 0, 65533, () => false)).toThrow(CommandProcessError);
  });

  test('a user is clean when no process runs as it once the cleaner has run, whatever the cleaner said, and not while one does', async () => {
    const log = console.error;
    console.error = () => {};
    try {
      let looked = 0;
      const never = () => (looked++, false);
      expect(await cleanUid(65533, ['sh', '-c', 'exit 0'], 1000, never)).toBe(true);
      expect(looked).toBe(1);
      // Its exit code decides nothing either way: nothing is left, so the user is clean.
      expect(await cleanUid(65533, ['sh', '-c', 'exit 127'], 1000, never)).toBe(true);
      // And its words decide nothing: a leftover process could print them.
      expect(await cleanUid(65533, ['sh', '-c', 'echo "sh: 1: kill: No such process" 1>&2; exit 1'], 150, () => true)).toBe(false);
      expect(await cleanUid(65533, ['sh', '-c', 'exit 0'], 150, () => true)).toBe(false);
      // A process that is still going down when the cleaner returns is waited for.
      let calls = 0;
      expect(await cleanUid(65533, ['sh', '-c', 'exit 0'], 2000, () => ++calls < 3)).toBe(true);
      expect(calls).toBe(3);
      // A cleaner that hangs is stopped at the deadline; the user is given up if a process remains.
      expect(await cleanUid(65533, ['sleep', '30'], 100, () => true)).toBe(false);
      await expect(cleanUid(65533, [join(dir, 'no-such-program')])).rejects.toThrow();
    } finally {
      console.error = log;
    }
  });

  test('a process runs as a user when it has it as its real, effective or saved user and is not a zombie', () => {
    const status = (uid: string, state = 'S (sleeping)') => `Name:\tsleep\nState:\t${state}\nTgid:\t7\nUid:\t${uid}\nGid:\t0\t0\t0\t0\n`;
    expect(statusRunsAs(status('65533\t65533\t65533\t65533'), 65533)).toBe(true);
    expect(statusRunsAs(status('65533\t0\t0\t0'), 65533)).toBe(true);
    expect(statusRunsAs(status('0\t65533\t0\t65533'), 65533)).toBe(true);
    expect(statusRunsAs(status('0\t0\t65533\t0'), 65533)).toBe(true);
    expect(statusRunsAs(status('0\t0\t0\t65533'), 65533)).toBe(false);
    expect(statusRunsAs(status('65534\t65534\t65534\t65534'), 65533)).toBe(false);
    expect(statusRunsAs(status('65533\t65533\t65533\t65533', 'Z (zombie)'), 65533)).toBe(false);
    expect(statusRunsAs('', 65533)).toBe(false);
  });

  test.skipIf(process.platform === 'linux' && process.getuid?.() === 0)('where the bridge is not root on Linux there is nothing to clean, and nothing is looked at', async () => {
    expect(await cleanUid(65533, undefined, 100, () => true)).toBe(true);
    expect(await cleanUid(65533)).toBe(true);
  });

  test('the start-up check logs, once, which user the process runs as', async () => {
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(' '));
    try {
      await checkCommandProcess();
      await checkCommandProcess();
    } finally {
      console.log = log;
    }
    expect(lines.filter((l) => l.includes('command process check: runs as uid'))).toHaveLength(1);
  });
});

// The user a process ran as is cleaned of what it left running before another process may have it
// (ADR-0020); the cleaning itself is `cleanUid`, which only does anything as root on Linux, so here
// the pool is given a cleaner of the test's own.
describe('the user of a command process that is gone', () => {
  const realSpawn = Bun.spawn;
  afterEach(() => {
    Bun.spawn = realSpawn;
  });

  test('is cleaned after the process has exited, and is free only when that is done', async () => {
    const seen: Array<{ uid: number; running: number }> = [];
    let running = 0;
    Bun.spawn = ((command: string[], options: Record<string, unknown>) => {
      const child = realSpawn(command, options as never) as ReturnType<typeof Bun.spawn>;
      if (!isCommandProcess(command)) return child;
      running++;
      void child.exited.then(() => running--);
      return child;
    }) as typeof Bun.spawn;
    let finish!: () => void;
    const uids = new CommandUids(COMMAND_UID, 4, (uid) => {
      seen.push({ uid, running });
      return new Promise<boolean>((resolve) => (finish = () => resolve(true)));
    });
    const first = await openRemoteCommands(file, 'cv', roots, { uids });
    expect(seen).toEqual([]);
    first.dispose();
    await Bun.sleep(300);
    // Cleaned once, as the user it ran as, and with no process of the call left.
    expect(seen).toEqual([{ uid: COMMAND_UID, running: 0 }]);
    // While it is being cleaned it is not free: the next call runs as another.
    const second = await openRemoteCommands(file, 'cv', roots, { uids });
    expect(uids.live()).toEqual([COMMAND_UID - 1, COMMAND_UID]);
    finish();
    await Bun.sleep(50);
    second.dispose();
    await Bun.sleep(300);
    expect(uids.live()).toEqual([COMMAND_UID - 1]);
    finish();
    await Bun.sleep(50);
    expect(uids.live()).toEqual([]);
    // Both are free again: the next takes the first.
    const third = await openRemoteCommands(file, 'cv', roots, { uids });
    expect(uids.live()).toEqual([COMMAND_UID]);
    third.dispose();
  });

  test('that cannot be cleaned is not used again, and when none is left a call is refused and gives its slot back', async () => {
    const log = console.error;
    console.error = () => {};
    try {
      const uids = new CommandUids(COMMAND_UID, 2, async () => false);
      const slots = new CommandSlots(1);
      const first = await openRemoteCommands(file, 'cv', roots, { uids, slots });
      first.dispose();
      await Bun.sleep(300);
      expect(uids.live()).toEqual([]);
      const second = await openRemoteCommands(file, 'cv', roots, { uids, slots });
      // Not the user the first one ran as.
      expect(uids.live()).toEqual([COMMAND_UID - 1]);
      second.dispose();
      await Bun.sleep(300);
      const error = await openRemoteCommands(file, 'cv', roots, { uids, slots }).catch((e: Error) => e);
      expect(error).toBeInstanceOf(CommandProcessError);
      expect((error as Error).message).toMatch(/every user a command process may run as/);
      expect([slots.held, slots.waiting]).toEqual([0, 0]);
    } finally {
      console.error = log;
    }
  });
});

// The real cleaning, which needs the bridge to be root on Linux (the workspace image's): a process
// an escaped child left running as the user dies, and no other user's does.
describe.skipIf(!(process.platform === 'linux' && process.getuid?.() === 0))('cleaning a user, as root on Linux', () => {
  const FIRST = 65500;
  const OTHER = 65501;
  /** Start `command` as `uid` the way a command process is started. */
  const startAs = (uid: number, ...command: string[]) =>
    Bun.spawn([...privilegePrefix('linux', 0, uid, existsSync), ...command], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  const runningAs = anyRunningAs;

  test('a leftover process cannot fake the cleaner: the user is given up while it runs, and clean once it is gone', async () => {
    const log = console.error;
    console.error = () => {};
    try {
      const left = startAs(FIRST, 'sleep', '60');
      await Bun.sleep(300);
      expect(runningAs(FIRST)).toBe(true);
      // A cleaner that did nothing but say what the old check took for success.
      expect(await cleanUid(FIRST, ['sh', '-c', 'echo "sh: 1: kill: No such process" 1>&2; exit 0'], 300)).toBe(false);
      expect(left.exitCode).toBeNull();
      expect(await cleanUid(FIRST)).toBe(true);
      expect(runningAs(FIRST)).toBe(false);
      await left.exited;
    } finally {
      console.error = log;
    }
  });

  test('kills what a child left running as the user, forks included, and nothing of another user', async () => {
    // Forks that outlive their parent, as an escaped child's would.
    const left = startAs(FIRST, '/bin/sh', '-c', '(sleep 60 &) ; (sleep 60 &) ; sleep 60');
    const other = startAs(OTHER, 'sleep', '60');
    await Bun.sleep(300);
    expect(runningAs(FIRST)).toBe(true);
    expect(runningAs(OTHER)).toBe(true);
    expect(await cleanUid(FIRST)).toBe(true);
    await left.exited;
    // `cleanUid` answers true only when none is left.
    expect(runningAs(FIRST)).toBe(false);
    expect(runningAs(OTHER)).toBe(true);
    expect(other.exitCode).toBeNull();
    other.kill('SIGKILL');
    await other.exited;
  });

  test('a user with nothing left running is clean, and the bridge itself is not touched', async () => {
    expect(await cleanUid(FIRST)).toBe(true);
    expect(await cleanUid(FIRST)).toBe(true);
  });
});

// A process that cannot start, or that ends badly, says why in the log; and the one message a
// process may send besides an answer is accepted once, while it opens.
describe('a command process that misbehaves', () => {
  const realSpawn = Bun.spawn;
  afterEach(() => {
    Bun.spawn = realSpawn;
  });
  /** Run this script (`sh -c` text, or a bun file) in place of the command process. */
  const instead = (...replacement: string[]) => {
    Bun.spawn = ((command: string[], options: Record<string, unknown>) => realSpawn(isCommandProcess(command) ? [...replacement] : command, options as never)) as typeof Bun.spawn;
  };

  test('that exits with an error has its stderr logged and the call fails', async () => {
    instead('sh', '-c', 'echo "setpriv: cannot set uid: Operation not permitted" 1>&2; exit 3');
    const errors: string[] = [];
    const log = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(' '));
    let error: unknown;
    try {
      error = await openRemoteCommands(file, 'cv', roots).catch((e: Error) => e);
      await Bun.sleep(100);
    } finally {
      console.error = log;
    }
    expect((error as Error).message).toMatch(/ended unexpectedly \(exit 3\)/);
    expect(errors.some((l) => l.includes('ended unexpectedly (exit 3)') && l.includes('setpriv: cannot set uid: Operation not permitted'))).toBe(true);
  });

  test('whose stderr splits a multibyte character across two writes is logged with the character whole', async () => {
    // The euro sign is three bytes; the second write comes after the first has been read.
    instead('sh', '-c', "printf 'cost: \\342\\202' 1>&2; sleep 0.3; printf '\\254 5' 1>&2; exit 3");
    const errors: string[] = [];
    const log = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(' '));
    try {
      await openRemoteCommands(file, 'cv', roots).catch(() => {});
      await Bun.sleep(100);
    } finally {
      console.error = log;
    }
    const line = errors.find((l) => l.includes('ended unexpectedly (exit 3)'));
    expect(line).toContain('cost: € 5');
    expect(line).not.toContain('�');
  });

  test('that says "sandboxing" twice is stopped', async () => {
    const script = join(dir, 'twice.ts');
    writeFileSync(script, "process.on('message', (m: { id: number }) => { process.send!({ id: m.id, sandboxing: true }); process.send!({ id: m.id, sandboxing: true }); });\nsetInterval(() => {}, 1000);");
    instead(process.execPath, script);
    await expect(openRemoteCommands(file, 'cv', roots)).rejects.toThrow(/out of turn/);
  });

  test('that says "sandboxing" in answer to a check is stopped', async () => {
    const script = join(dir, 'late.ts');
    writeFileSync(
      script,
      "process.on('message', (m: { id: number; op: string }) => { if (m.op === 'open') process.send!({ id: m.id, sandboxing: true }); if (m.op === 'open') process.send!({ id: m.id, list: { names: ['x'], problems: [] } }); else process.send!({ id: m.id, sandboxing: true }); });\nsetInterval(() => {}, 1000);",
    );
    instead(process.execPath, script);
    const remote = await openRemoteCommands(file, 'cv', roots);
    await expect(remote.check('x', {})).rejects.toThrow(/out of turn/);
    remote.dispose();
  });
});

describe('reading a stream to its end', () => {
  const stream = (...chunks: number[][]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
        controller.close();
      },
    });

  test('a character split between two chunks is read whole, and one cut off at the end is not lost silently', async () => {
    const euro = [0xe2, 0x82, 0xac];
    expect(await drain(stream([0x61, ...euro.slice(0, 1)], [...euro.slice(1), 0x62]), 100)).toBe('a€b');
    expect(await drain(stream(euro.slice(0, 2), euro.slice(2)), 100)).toBe('€');
    expect(await drain(stream([0x61, 0xe2, 0x82]), 100)).toBe('a�');
  });

  test('is cut at the cap, with whitespace squeezed', async () => {
    expect(await drain(stream([...Buffer.from('abcdef   gh\n')]), 8)).toBe('abcdef');
    expect(await drain(stream([...Buffer.from('a  b\n\nc ')]), 100)).toBe('a b c');
  });
});

describe('a call that fails before its process exists', () => {
  test('gives back its slot: a file deleted while the call queued does not leak it', async () => {
    const slots = new CommandSlots(1);
    const doomed = join(dir, 'Doomed.tsx');
    writeFileSync(doomed, 'export const commands = {};');
    const holder = await openRemoteCommands(file, 'cv', roots, { slots });
    // The second call queues for the only slot; its file is deleted (as promoting a component does)
    // before it gets one.
    const queued = openRemoteCommands(doomed, 'cv', roots, { slots, queueMs: 5000 }).catch((e: Error) => e);
    await Bun.sleep(50);
    expect(slots.waiting).toBe(1);
    rmSync(doomed);
    holder.dispose();
    expect(await queued).toBeInstanceOf(Error);
    await Bun.sleep(300);
    expect([slots.held, slots.waiting]).toEqual([0, 0]);
    // And the slot works: the next call opens.
    const next = await openRemoteCommands(file, 'cv', roots, { slots, queueMs: 500 });
    next.dispose();
    expect(next.list.names).toEqual([]);
    await Bun.sleep(300);
    expect(liveCommandUids()).toEqual([]);
  });
});

// Each command process is about 120 MB, so the number at once is bounded and a call that cannot get
// one waits, within its own time. `hang` is a file whose top level sits in one built-in operation
// that never returns, which only the bridge stopping the process ends.
describe('how many command processes run at once', () => {
  const realSpawn = Bun.spawn;
  let live = 0;
  let peak = 0;
  let spawned = 0;
  beforeEach(() => {
    live = 0;
    peak = 0;
    spawned = 0;
    Bun.spawn = ((command: string[], options: Record<string, unknown>) => {
      const child = realSpawn(command, options as never) as ReturnType<typeof Bun.spawn>;
      if (!isCommandProcess(command)) return child;
      spawned++;
      live++;
      peak = Math.max(peak, live);
      void child.exited.then(() => live--);
      return child;
    }) as typeof Bun.spawn;
  });
  afterEach(() => {
    Bun.spawn = realSpawn;
  });

  const hang = join(dir, 'Hang.tsx');
  beforeAll(() => writeFileSync(hang, "export const stuck = 'a'.repeat(1e6).indexOf('a'.repeat(1e4) + 'b');\nexport const commands = {};"));

  test('a burst of 30 hanging calls (from three canvases) holds at most 3 processes, and the ones that cannot get one are refused cleanly', async () => {
    const slots = new CommandSlots(3);
    const started = performance.now();
    const outcomes = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        openRemoteCommands(hang, `cv${i % 3}`, roots, { slots, queueMs: 1200 }).then(
          (remote) => (remote.dispose(), 'opened'),
          (e: Error) => e.message,
        ),
      ),
    );
    expect(peak).toBeLessThanOrEqual(3);
    expect(spawned).toBe(3);
    // The three that got a process were stopped at the sandbox's deadline; the other 27 waited
    // their 1200 ms for a slot that was not free yet and were told so.
    expect(outcomes.filter((m) => /past its deadline/.test(m))).toHaveLength(3);
    expect(outcomes.filter((m) => /too many commands are running at once \(3 at a time\)/.test(m))).toHaveLength(27);
    expect(performance.now() - started).toBeLessThan(3500);
    // Every process is gone and every slot is back.
    await Bun.sleep(200);
    expect(live).toBe(0);
    expect([slots.held, slots.waiting]).toEqual([0, 0]);
  }, 20_000);

  test('calls that wait for a slot get it when a process finishes within their time', async () => {
    const slots = new CommandSlots(2);
    const quick = join(dir, 'Quick.tsx');
    writeFileSync(quick, 'export const commands = {};');
    // Two hang (and are stopped at about 1.75 s), two behind them are quick and wait for that.
    const results = await Promise.all([
      openRemoteCommands(hang, 'cv1', roots, { slots, queueMs: 5000 }).then((r) => (r.dispose(), 'opened'), (e: Error) => e.message),
      openRemoteCommands(hang, 'cv2', roots, { slots, queueMs: 5000 }).then((r) => (r.dispose(), 'opened'), (e: Error) => e.message),
      openRemoteCommands(quick, 'cv1', roots, { slots, queueMs: 5000 }).then((r) => (r.dispose(), r.list.names)),
      openRemoteCommands(quick, 'cv2', roots, { slots, queueMs: 5000 }).then((r) => (r.dispose(), r.list.names)),
    ]);
    expect(results[0]).toMatch(/past its deadline/);
    expect(results[1]).toMatch(/past its deadline/);
    expect(results[2]).toEqual([]);
    expect(results[3]).toEqual([]);
    expect(peak).toBeLessThanOrEqual(2);
    expect(spawned).toBe(4);
  }, 20_000);

  test('a wait that times out starts no process and leaves the slot to its holder', async () => {
    const slots = new CommandSlots(1);
    const held = await slots.acquire(10, 'cv');
    const error = await openRemoteCommands(hang, 'cv', roots, { slots, queueMs: 100 }).catch((e: Error) => e);
    held();
    expect(error).toBeInstanceOf(CommandProcessError);
    expect(spawned).toBe(0);
  });

  test('a canvas that floods the bridge with hanging calls does not keep another canvas out', async () => {
    const slots = new CommandSlots(3);
    const quick = join(dir, 'QuickB.tsx');
    writeFileSync(quick, 'export const commands = {};');
    const started = performance.now();
    const flood = Array.from({ length: 6 }, () =>
      openRemoteCommands(hang, 'flooder', roots, { slots, queueMs: 6000 }).then((r) => (r.dispose(), 'opened'), (e: Error) => e.message),
    );
    // The flooder's first two are running (a canvas holds all but one slot) and the rest queue.
    await Bun.sleep(300);
    expect(slots.held).toBe(2);
    expect(slots.waiting).toBe(4);
    const other = await openRemoteCommands(quick, 'bystander', roots, { slots, queueMs: 6000 });
    other.dispose();
    // It did not wait for any of the flooder's calls, running or queued.
    expect(performance.now() - started).toBeLessThan(1000);
    expect(other.list.names).toEqual([]);
    const outcomes = await Promise.all(flood);
    expect(outcomes.every((m) => /past its deadline/.test(m))).toBe(true);
    expect(peak).toBeLessThanOrEqual(3);
    await Bun.sleep(200);
    expect([slots.held, slots.waiting]).toEqual([0, 0]);
  }, 30_000);
});
