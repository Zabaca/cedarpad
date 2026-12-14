import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { clearBundleCache } from './command-bundle.ts';
import { COMMAND_UID, CommandProcessError, openRemoteCommands, privilegePrefix } from './command-runner.ts';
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
    expect(seen[0]!.options).toMatchObject({ stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', serialization: 'json' });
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
  const setpriv = (name: string) => (name === 'setpriv' ? '/usr/bin/setpriv' : null);

  test('as root on Linux it is started through setpriv as nobody, with no groups and no new privileges', () => {
    expect(privilegePrefix('linux', 0, setpriv)).toEqual(['/usr/bin/setpriv', `--reuid=${COMMAND_UID}`, `--regid=${COMMAND_UID}`, '--clear-groups', '--no-new-privs']);
    expect(COMMAND_UID).toBe(65534);
  });

  test('as root on Linux without setpriv it is refused, never run as root', () => {
    expect(() => privilegePrefix('linux', 0, () => null)).toThrow(CommandProcessError);
  });

  test('for a user that is not root, or off Linux, nothing is added: it is already only the bridge user', () => {
    expect(privilegePrefix('linux', 1000, setpriv)).toEqual([]);
    expect(privilegePrefix('linux', undefined, setpriv)).toEqual([]);
    expect(privilegePrefix('darwin', 0, setpriv)).toEqual([]);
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
