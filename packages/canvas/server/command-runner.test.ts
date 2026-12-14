import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { clearBundleCache } from './command-bundle.ts';
import { openRemoteCommands } from './command-runner.ts';
import { componentTierDirs } from './components.ts';

const dir = mkdtempSync(join(tmpdir(), 'cedarpad-runner-'));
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

  test('is stopped when the call ends, and a call on a stopped process fails at once', async () => {
    const remote = await openRemoteCommands(file, 'cv', roots);
    remote.dispose();
    await expect(remote.check('anything', {})).rejects.toThrow();
  });
});
