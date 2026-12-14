// The permission decision of a tainted turn (server/turn-permissions.ts), without a model: which
// calls are outward, where a fetch may go, and what the callback answers for each. The same
// decision under the real SDK is in server/tainted-turn.test.ts.

import { describe, expect, test } from 'bun:test';

import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';

import { type ConfirmRequest, fetchRefusal, isPrivateAddress, outwardCall, taintedCanUseTool, turnPermissions } from './turn-permissions.ts';

const canvasServer = { name: 'canvas', source: 'sdk' };

describe('which calls a tainted turn asks about', () => {
  test('write_skill, promote_component, WebFetch, WebSearch and any outside MCP tool', () => {
    expect(outwardCall('mcp__canvas__write_skill', { name: 'weekly', files: [{}, {}] }, canvasServer)?.summary).toContain('"weekly" (2 files)');
    expect(outwardCall('mcp__canvas__promote_component', { module: 'Card' }, canvasServer)?.summary).toContain('"Card"');
    expect(outwardCall('WebFetch', { url: 'https://example.com/a', prompt: 'x' })?.summary).toContain('https://example.com/a');
    expect(outwardCall('WebSearch', { query: 'cedar' })?.summary).toContain('"cedar"');
    expect(outwardCall('mcp__ledger__create_entry', { x: 1 }, { name: 'ledger', source: 'user' })?.summary).toContain('"ledger"');
  });

  test('the card carries what the tool would be given, as text', () => {
    expect(outwardCall('WebFetch', { url: 'https://example.com/?q=secret', prompt: 'x' })?.detail).toContain('secret');
  });

  test('reading and drawing on the canvas, components and data, Skill and TodoWrite are not asked about', () => {
    for (const name of ['read_canvas', 'read_connected', 'create_shapes', 'write_component', 'edit_component', 'write_data', 'place_component', 'send_message', 'adopt_shared_component', 'call_component']) {
      expect(outwardCall(`mcp__canvas__${name}`, {}, canvasServer), name).toBeNull();
    }
    expect(outwardCall('Skill', { skill: 'workspace:x' })).toBeNull();
    expect(outwardCall('TodoWrite', {})).toBeNull();
  });

  // Trust follows where the SDK says a tool is served from, not what the prefix in its name
  // claims: a configured server that calls itself `canvas` is an outside server, and its
  // `write_skill` is the one a member is asked about, not the in-process one.
  test('a configured server named "canvas" is an outside server', () => {
    expect(outwardCall('mcp__canvas__read_canvas', {}, { name: 'canvas', source: 'user' })).not.toBeNull();
    expect(outwardCall('mcp__canvas__read_canvas', {}, { name: 'canvas', source: 'sdk' })).toBeNull();
  });

  test('an SDK that does not say where a tool is served from falls back to the prefix', () => {
    expect(outwardCall('mcp__canvas__read_canvas', {})).toBeNull();
    expect(outwardCall('mcp__ledger__x', {})).not.toBeNull();
  });
});

describe('where a fetch may go', () => {
  const noDns = () => Promise.reject(new Error('no lookup expected'));

  test('loopback, private and link-local addresses are refused, whichever way they are written', async () => {
    for (const url of [
      'http://127.0.0.1:4511/api/status',
      'https://127.0.0.1/',
      'http://2130706433/', // 127.0.0.1 as one number
      'http://0x7f.0.0.1/',
      'http://10.1.2.3/',
      'http://172.16.0.9/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.64.0.1/',
      'http://0.0.0.0:4511/',
      'http://[::1]:4511/',
      'http://[::ffff:127.0.0.1]/',
      'http://[fd00::1]/',
      'http://[fe80::1]/',
    ]) {
      expect(await fetchRefusal(url, noDns), url).not.toBeNull();
    }
  });

  test('a name with no dot, localhost and the private suffixes are refused without a lookup', async () => {
    for (const url of ['http://localhost:4511/', 'http://bridge/', 'http://app.localhost/', 'http://printer.local/', 'http://db.internal/']) {
      expect(await fetchRefusal(url, noDns), url).not.toBeNull();
    }
  });

  test('a public name that resolves to a private address is refused (a name can point inward)', async () => {
    expect(await fetchRefusal('https://rebind.example.com/', async () => ['203.0.113.7', '127.0.0.1'])).toContain('resolves to this machine');
    expect(await fetchRefusal('https://rebind.example.com/', async () => ['::1'])).not.toBeNull();
  });

  test('a name that does not resolve is refused', async () => {
    expect(await fetchRefusal('https://nowhere.example.com/', noDns)).toContain('does not resolve');
  });

  test('a public name and a public address go on to be asked about', async () => {
    expect(await fetchRefusal('https://example.com/page', async () => ['93.184.216.34'])).toBeNull();
    expect(await fetchRefusal('https://93.184.216.34/page', noDns)).toBeNull();
    expect(await fetchRefusal('http://[2606:2800:220:1:248:1893:25c8:1946]/', noDns)).toBeNull();
  });

  test('only http and https', async () => {
    for (const url of ['file:///etc/passwd', 'ftp://example.com/x', 'not a url']) expect(await fetchRefusal(url, noDns), url).not.toBeNull();
  });

  test('isPrivateAddress: the edges of each range', () => {
    expect(isPrivateAddress('172.15.255.255')).toBe(false);
    expect(isPrivateAddress('172.16.0.0')).toBe(true);
    expect(isPrivateAddress('172.31.255.255')).toBe(true);
    expect(isPrivateAddress('172.32.0.0')).toBe(false);
    expect(isPrivateAddress('100.63.255.255')).toBe(false);
    expect(isPrivateAddress('100.64.0.0')).toBe(true);
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
    expect(isPrivateAddress('2001:4860:4860::8888')).toBe(false);
    expect(isPrivateAddress('garbage')).toBe(true);
  });
});

describe('the callback of a tainted turn', () => {
  const OPTIONS = { signal: new AbortController().signal, toolUseID: 'toolu_1' } as Parameters<CanUseTool>[2];
  const call = (decide: CanUseTool, name: string, input: Record<string, unknown>, mcpServer?: { name: string; source: string }) =>
    decide(name, input, { ...OPTIONS, ...(mcpServer ? { mcpServer } : {}) });
  /** A confirm that records what it was asked and answers `decision`. */
  const asking = (decision: 'allow' | 'deny' | 'timeout') => {
    const asked: ConfirmRequest[] = [];
    return { asked, confirm: async (req: ConfirmRequest) => (asked.push(req), decision) };
  };
  const publicHost = async () => ['93.184.216.34'];

  test('a tool that is not outward is allowed without asking anyone', async () => {
    const { asked, confirm } = asking('deny');
    const decide = taintedCanUseTool(confirm, publicHost);
    expect(await call(decide, 'mcp__canvas__create_shapes', { shapes: [] }, canvasServer)).toEqual({ behavior: 'allow', updatedInput: { shapes: [] } });
    expect(await call(decide, 'Skill', { skill: 'x' })).toMatchObject({ behavior: 'allow' });
    expect(asked).toEqual([]);
  });

  test('an outward tool is allowed only when the member says allow, and the card names it', async () => {
    const yes = asking('allow');
    const input = { name: 'weekly', files: [{ path: 'SKILL.md', content: 'x' }] };
    expect(await call(taintedCanUseTool(yes.confirm), 'mcp__canvas__write_skill', input, canvasServer)).toEqual({ behavior: 'allow', updatedInput: input });
    expect(yes.asked).toHaveLength(1);
    expect(yes.asked[0]?.tool).toBe('mcp__canvas__write_skill');
    expect(yes.asked[0]?.detail).toContain('SKILL.md');
  });

  test('a no and a timeout are both a deny, and each tells the model why', async () => {
    const no = await call(taintedCanUseTool(asking('deny').confirm), 'WebSearch', { query: 'x' });
    const late = await call(taintedCanUseTool(asking('timeout').confirm), 'WebSearch', { query: 'x' });
    expect(no).toMatchObject({ behavior: 'deny', message: expect.stringContaining('declined') });
    expect(late).toMatchObject({ behavior: 'deny', message: expect.stringContaining('did not answer in five minutes') });
  });

  test('with nobody to ask, an outward tool is refused, never allowed', async () => {
    for (const [name, input] of [['mcp__canvas__write_skill', { name: 'x', files: [] }], ['mcp__canvas__promote_component', { module: 'A' }], ['WebSearch', { query: 'x' }], ['mcp__ledger__x', {}]] as const) {
      const r = await call(taintedCanUseTool(undefined, publicHost), name, input, name.startsWith('mcp__ledger') ? { name: 'ledger', source: 'user' } : name.startsWith('mcp__canvas') ? canvasServer : undefined);
      expect(r, name).toMatchObject({ behavior: 'deny' });
    }
  });

  test('a fetch to a private address is refused before the member is asked', async () => {
    const yes = asking('allow');
    const r = await call(taintedCanUseTool(yes.confirm, publicHost), 'WebFetch', { url: 'http://127.0.0.1:4511/api/status', prompt: 'x' });
    expect(r).toMatchObject({ behavior: 'deny', message: expect.stringContaining('Refused') });
    expect(yes.asked).toEqual([]); // not even a card: a yes could not have made it safe
  });

  test('a fetch to a public address is asked about, and runs on a yes', async () => {
    const yes = asking('allow');
    const r = await call(taintedCanUseTool(yes.confirm, publicHost), 'WebFetch', { url: 'https://example.com/', prompt: 'x' });
    expect(r).toMatchObject({ behavior: 'allow' });
    expect(yes.asked).toHaveLength(1);
  });
});

describe('what the SDK is told', () => {
  test('a tainted turn is given canUseTool and is never bypass', () => {
    const tainted = turnPermissions(true, async () => 'allow');
    expect(tainted.permissionMode).toBe('default');
    expect(typeof (tainted as { canUseTool?: unknown }).canUseTool).toBe('function');
    // Without a confirm seam it is still not bypass: it asks nobody and refuses.
    expect(turnPermissions(true).permissionMode).toBe('default');
  });

  test('an untainted turn is bypass, as it was', () => {
    const plain = turnPermissions(false);
    expect(plain).toEqual({ permissionMode: 'bypassPermissions' });
    expect('canUseTool' in plain).toBe(false);
  });
});
