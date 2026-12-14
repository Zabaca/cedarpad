import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { clearBundleCache } from './command-bundle.ts';
import { checkCommandProcess, COMMAND_UID, CommandProcessError, liveCommandUids, openRemoteCommands, privilegePrefix, SETPRIV } from './command-runner.ts';
import { CommandSlots } from './command-slots.ts';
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

describe('the command process', () => {
  const realSpawn = Bun.spawn;
  afterEach(() => {
    Bun.spawn = realSpawn;
  });

  test('is started with nothing of the bridge: an empty environment, no .env, no stdin and no output', async () => {
    process.env.RUNNER_TEST_SECRET = 'must-not-reach-the-process';
    const seen: Array<{ command: string[]; options: Record<string, unknown> }> = [];
    Bun.spawn = ((command: string[], options: Record<string, unknown>) => {
      seen.push({ command, options });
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
      child = realSpawn(command, options as never);
      return child;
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
    const a = await openRemoteCommands(file, 'cv', roots);
    const b = await openRemoteCommands(file, 'cv', roots);
    const c = await openRemoteCommands(file, 'cv', roots);
    expect(liveCommandUids()).toEqual([COMMAND_UID - 2, COMMAND_UID - 1, COMMAND_UID]);
    a.dispose();
    b.dispose();
    c.dispose();
    await Bun.sleep(300);
    expect(liveCommandUids()).toEqual([]);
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

// A process that cannot start, or that ends badly, says why in the log; and the one message a
// process may send besides an answer is accepted once, while it opens.
describe('a command process that misbehaves', () => {
  const realSpawn = Bun.spawn;
  afterEach(() => {
    Bun.spawn = realSpawn;
  });
  /** Run this script (`sh -c` text, or a bun file) in place of the command process. */
  const instead = (...replacement: string[]) => {
    Bun.spawn = ((command: string[], options: Record<string, unknown>) => realSpawn([...replacement], options as never)) as typeof Bun.spawn;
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

  test('a burst of 30 hanging calls holds at most 3 processes, and the ones that cannot get one are refused cleanly', async () => {
    const slots = new CommandSlots(3);
    const started = performance.now();
    const outcomes = await Promise.all(
      Array.from({ length: 30 }, () =>
        openRemoteCommands(hang, 'cv', roots, { slots, queueMs: 1200 }).then(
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
      openRemoteCommands(hang, 'cv', roots, { slots, queueMs: 5000 }).then((r) => (r.dispose(), 'opened'), (e: Error) => e.message),
      openRemoteCommands(hang, 'cv', roots, { slots, queueMs: 5000 }).then((r) => (r.dispose(), 'opened'), (e: Error) => e.message),
      openRemoteCommands(quick, 'cv', roots, { slots, queueMs: 5000 }).then((r) => (r.dispose(), r.list.names)),
      openRemoteCommands(quick, 'cv', roots, { slots, queueMs: 5000 }).then((r) => (r.dispose(), r.list.names)),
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
    const held = await slots.acquire(10);
    const error = await openRemoteCommands(hang, 'cv', roots, { slots, queueMs: 100 }).catch((e: Error) => e);
    held();
    expect(error).toBeInstanceOf(CommandProcessError);
    expect(spawned).toBe(0);
  });
});
