// The permission decision of a tainted turn (server/turn-permissions.ts), without a model: which
// calls are asked about, where a fetch may go, and what the callback answers for each. The same
// decision under the real SDK is in server/tainted-turn.test.ts.

import { describe, expect, test } from 'bun:test';

import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';

import { createStore } from '../src/store.ts';
import { GUEST_DENIED_TOOLS, createCanvasToolDefs } from './agent.ts';
import { ASKED_CANVAS_TOOLS, CONDITIONAL_CANVAS_TOOLS, type ConfirmRequest, SAFE_CANVAS_TOOLS, askAbout, fetchRefusal, isPrivateAddress, taintedCanUseTool, turnPermissions } from './turn-permissions.ts';

const canvasServer = { name: 'canvas', source: 'sdk' };

describe('which calls a tainted turn asks about', () => {
  test('write_skill, promote_component, WebFetch, WebSearch and any outside MCP tool', () => {
    expect(askAbout('mcp__canvas__write_skill', { name: 'weekly', files: [{}, {}] }, canvasServer)?.summary).toContain('"weekly" (2 files)');
    expect(askAbout('mcp__canvas__promote_component', { module: 'Card' }, canvasServer)?.summary).toContain('"Card"');
    expect(askAbout('WebFetch', { url: 'https://example.com/a', prompt: 'x' })?.summary).toContain('https://example.com/a');
    expect(askAbout('WebSearch', { query: 'cedar' })?.summary).toContain('"cedar"');
    expect(askAbout('mcp__ledger__create_entry', { x: 1 }, { name: 'ledger', source: 'user' })?.summary).toContain('"ledger"');
  });

  test('so do the tools that write code a member’s page runs, and the ones that remove shapes', () => {
    const asked = (tool: string, input: Record<string, unknown>) => askAbout(`mcp__canvas__${tool}`, input, canvasServer)?.summary;
    expect(asked('write_component', { module: 'Card', source: 'export default () => null' })).toContain('"Card"');
    expect(asked('write_component', { module: 'Card', source: 'x' })).toContain('runs on the screen of everyone');
    expect(asked('edit_component', { module: 'Card', old_string: 'a', new_string: 'b' })).toContain('"Card"');
    expect(asked('restore_component', { module: 'Card', version: 3 })).toContain('version 3');
    expect(asked('delete_shapes', { ids: ['a', 'b'] })).toContain('2 shapes');
    expect(asked('clear_canvas', {})).toContain('every shape');
  });

  test('the card carries what the tool would be given, as text', () => {
    expect(askAbout('WebFetch', { url: 'https://example.com/?q=secret', prompt: 'x' })?.detail).toContain('secret');
  });

  test('the canvas tools named safe, Skill and TodoWrite are not asked about', () => {
    for (const name of SAFE_CANVAS_TOOLS) expect(askAbout(`mcp__canvas__${name}`, {}, canvasServer), name).toBeNull();
    expect(askAbout('Skill', { skill: 'workspace:x' })).toBeNull();
    expect(askAbout('TodoWrite', {})).toBeNull();
  });

  // The default is ask: a tool nobody has classified is asked about, so a tool the SDK or the
  // canvas server gains later is safe until someone reads it and adds it to the safe list.
  test('a tool nobody has classified is asked about, built in or not', () => {
    expect(askAbout('Bash', { command: 'curl https://example.com' })).not.toBeNull();
    expect(askAbout('NotebookEdit', {})).not.toBeNull();
    expect(askAbout('mcp__canvas__a_tool_added_next_year', {}, canvasServer)).not.toBeNull();
    expect(askAbout('mcp__canvas__', {}, canvasServer)).not.toBeNull();
  });

  // A tool added to the canvas server without a decision here would be asked about on every call
  // (safe, but a member would meet a card for a tool that only reads): this fails until a person
  // says which list it belongs to.
  test('every tool the canvas server offers is on exactly one of the three lists', () => {
    const names = createCanvasToolDefs(createStore([]), undefined, 'chat_1', 'cv_1', undefined, () => ({ ok: true }), undefined, () => true as never).map((d) => d.name);
    expect(names.length).toBeGreaterThan(20);
    for (const name of names) {
      expect([SAFE_CANVAS_TOOLS, ASKED_CANVAS_TOOLS, CONDITIONAL_CANVAS_TOOLS].filter((l) => l.has(name)).length, name).toBe(1);
    }
    for (const listed of [...SAFE_CANVAS_TOOLS, ...ASKED_CANVAS_TOOLS, ...CONDITIONAL_CANVAS_TOOLS]) expect(names, `${listed} is listed but the server has no such tool`).toContain(listed);
  });

  // Trust follows where the SDK says a tool is served from, not what the prefix in its name
  // claims: a configured server that calls itself `canvas` is an outside server, and its
  // `read_canvas` is asked about like any other outside tool.
  test('a configured server named "canvas" is an outside server', () => {
    expect(askAbout('mcp__canvas__read_canvas', {}, { name: 'canvas', source: 'user' })).not.toBeNull();
    expect(askAbout('mcp__canvas__read_canvas', {}, { name: 'canvas', source: 'sdk' })).toBeNull();
  });

  test('an SDK that does not say where a tool is served from falls back to the prefix', () => {
    expect(askAbout('mcp__canvas__read_canvas', {})).toBeNull();
    expect(askAbout('mcp__ledger__x', {})).not.toBeNull();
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
      'http://[::7f00:1]/', // the deprecated IPv4-compatible form of 127.0.0.1
      'http://[64:ff9b::7f00:1]/', // NAT64 of 127.0.0.1
      'http://[64:ff9b:1::1]/', // local-use NAT64
      'http://[fd00::1]/',
      'http://[fe80::1]/',
      'http://[fec0::1]/', // site-local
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
    expect(isPrivateAddress('64:ff9b::808:808')).toBe(false); // NAT64 of 8.8.8.8, a public address
    expect(isPrivateAddress('feff::1')).toBe(true);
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

  test('a tool named safe is allowed without asking anyone', async () => {
    const { asked, confirm } = asking('deny');
    const decide = taintedCanUseTool({ confirm, resolve: publicHost });
    expect(await call(decide, 'mcp__canvas__create_shapes', { shapes: [] }, canvasServer)).toEqual({ behavior: 'allow', updatedInput: { shapes: [] } });
    expect(await call(decide, 'Skill', { skill: 'x' })).toMatchObject({ behavior: 'allow' });
    expect(asked).toEqual([]);
  });

  test('an asked tool is allowed only when the member says allow, and the card names it', async () => {
    const yes = asking('allow');
    const input = { name: 'weekly', files: [{ path: 'SKILL.md', content: 'x' }] };
    expect(await call(taintedCanUseTool({ confirm: yes.confirm }), 'mcp__canvas__write_skill', input, canvasServer)).toEqual({ behavior: 'allow', updatedInput: input });
    expect(yes.asked).toHaveLength(1);
    expect(yes.asked[0]?.tool).toBe('mcp__canvas__write_skill');
    expect(yes.asked[0]?.detail).toContain('SKILL.md');
  });

  test('write_component, edit_component, restore_component, delete_shapes and clear_canvas wait for a yes', async () => {
    for (const [tool, input] of [
      ['write_component', { module: 'Card', source: 'x' }],
      ['edit_component', { module: 'Card', old_string: 'a', new_string: 'b' }],
      ['restore_component', { module: 'Card', version: 1 }],
      ['delete_shapes', { ids: ['a'] }],
      ['clear_canvas', {}],
    ] as const) {
      const no = asking('deny');
      const r = await call(taintedCanUseTool({ confirm: no.confirm }), `mcp__canvas__${tool}`, input, canvasServer);
      expect(r, tool).toMatchObject({ behavior: 'deny' });
      expect(no.asked, tool).toHaveLength(1);
      const yes = asking('allow');
      expect(await call(taintedCanUseTool({ confirm: yes.confirm }), `mcp__canvas__${tool}`, input, canvasServer), tool).toMatchObject({ behavior: 'allow' });
    }
  });

  test('a no and a timeout are both a deny, and each tells the model why', async () => {
    const no = await call(taintedCanUseTool({ confirm: asking('deny').confirm }), 'WebSearch', { query: 'x' });
    const late = await call(taintedCanUseTool({ confirm: asking('timeout').confirm }), 'WebSearch', { query: 'x' });
    expect(no).toMatchObject({ behavior: 'deny', message: expect.stringContaining('declined') });
    expect(late).toMatchObject({ behavior: 'deny', message: expect.stringContaining('did not answer in five minutes') });
  });

  test('with nobody to ask, an asked tool is refused, never allowed', async () => {
    for (const [name, input] of [['mcp__canvas__write_skill', { name: 'x', files: [] }], ['mcp__canvas__write_component', { module: 'A', source: '' }], ['mcp__canvas__promote_component', { module: 'A' }], ['WebSearch', { query: 'x' }], ['mcp__ledger__x', {}]] as const) {
      const r = await call(taintedCanUseTool({ resolve: publicHost }), name, input, name.startsWith('mcp__ledger') ? { name: 'ledger', source: 'user' } : name.startsWith('mcp__canvas') ? canvasServer : undefined);
      expect(r, name).toMatchObject({ behavior: 'deny' });
    }
  });

  test('a fetch to a private address is refused before the member is asked', async () => {
    const yes = asking('allow');
    const r = await call(taintedCanUseTool({ confirm: yes.confirm, resolve: publicHost }), 'WebFetch', { url: 'http://127.0.0.1:4511/api/status', prompt: 'x' });
    expect(r).toMatchObject({ behavior: 'deny', message: expect.stringContaining('Refused') });
    expect(yes.asked).toEqual([]); // not even a card: a yes could not have made it safe
  });

  test('a fetch to a public address is asked about, and runs on a yes', async () => {
    const yes = asking('allow');
    const r = await call(taintedCanUseTool({ confirm: yes.confirm, resolve: publicHost }), 'WebFetch', { url: 'https://example.com/', prompt: 'x' });
    expect(r).toMatchObject({ behavior: 'allow' });
    expect(yes.asked).toHaveLength(1);
  });
});

// write_data lands in the canvas's own folder, or in the shared library when the name is a file
// there: the second changes what every canvas that imports it sees.
describe('write_data asks only when it lands in the shared library', () => {
  const isShared = (name: string) => {
    if (name.includes('/')) throw new Error('not a data file name');
    return name === 'shared-prices.json';
  };
  const ask = (name: string, sharedData?: (n: string) => boolean) => askAbout('mcp__canvas__write_data', { name, source: '{}' }, canvasServer, sharedData);

  test('a file of the shared library is asked about, and the card says so', () => {
    expect(ask('shared-prices.json', isShared)?.summary).toContain('shared data file "shared-prices.json"');
  });

  test('a file of the canvas’s own folder is not', () => {
    expect(ask('mine.json', isShared)).toBeNull();
  });

  test('a name that cannot be checked, or no way to check, is asked about rather than let through', () => {
    expect(ask('../x.json', isShared)).not.toBeNull();
    expect(ask('mine.json')).not.toBeNull();
  });

  test('through the callback, a no stops it and a yes lets it run', async () => {
    const OPTIONS = { signal: new AbortController().signal, toolUseID: 't' } as Parameters<CanUseTool>[2];
    const asked: ConfirmRequest[] = [];
    const decide = (answer: 'allow' | 'deny') => taintedCanUseTool({ confirm: async (r) => (asked.push(r), answer), sharedData: isShared });
    const input = { name: 'shared-prices.json', source: '{}' };
    expect(await decide('deny')('mcp__canvas__write_data', input, { ...OPTIONS, mcpServer: canvasServer })).toMatchObject({ behavior: 'deny' });
    expect(await decide('allow')('mcp__canvas__write_data', input, { ...OPTIONS, mcpServer: canvasServer })).toMatchObject({ behavior: 'allow' });
    expect(asked).toHaveLength(2);
    expect(await decide('deny')('mcp__canvas__write_data', { name: 'mine.json', source: '{}' }, { ...OPTIONS, mcpServer: canvasServer })).toMatchObject({ behavior: 'allow' });
    expect(asked).toHaveLength(2); // its own folder: no card
  });
});

// A guest's own agent has no member to ask, and what it writes is bounded by the store, so the canvas
// tools its list still offers run; the ones GUEST_DENIED_TOOLS removes stay refused. Anything else
// that would need a question (the web, an outside server) is refused, and says why truthfully.
describe('a guest’s own turn', () => {
  const OPTIONS = { signal: new AbortController().signal, toolUseID: 't' } as Parameters<CanUseTool>[2];
  const decide = taintedCanUseTool({ guestDenied: GUEST_DENIED_TOOLS });
  const call = (name: string, input: Record<string, unknown> = {}, mcpServer: { name: string; source: string } | undefined = canvasServer) =>
    decide(name, input, { ...OPTIONS, ...(mcpServer ? { mcpServer } : {}) });

  test('write_component, edit_component, restore_component, delete_shapes, clear_canvas and write_data run', async () => {
    for (const tool of ['write_component', 'edit_component', 'restore_component', 'delete_shapes', 'clear_canvas', 'write_data', 'create_shapes']) {
      expect(await call(`mcp__canvas__${tool}`), tool).toMatchObject({ behavior: 'allow' });
    }
  });

  test('every tool a guest’s list offers is allowed, and every tool GUEST_DENIED_TOOLS removes is refused', async () => {
    const names = createCanvasToolDefs(createStore([]), undefined, 'chat_1', 'cv_1', undefined, () => ({ ok: true }), undefined, () => true as never).map((d) => d.name);
    for (const name of names) {
      const r = await call(`mcp__canvas__${name}`);
      expect(r?.behavior, name).toBe(GUEST_DENIED_TOOLS.has(name) ? 'deny' : 'allow');
    }
  });

  test('a refusal says no member is here to confirm it, never that a member declined', async () => {
    for (const [name, input, server] of [['WebSearch', { query: 'x' }, undefined], ['WebFetch', { url: 'https://example.com/' }, undefined], ['mcp__ledger__x', {}, { name: 'ledger', source: 'user' }]] as const) {
      const r = await call(name, input, server);
      expect(r?.behavior, name).toBe('deny');
      expect((r as { message: string }).message, name).toContain('no member is here to confirm');
      expect((r as { message: string }).message, name).not.toContain('declined');
    }
  });

  test('a tool of a server that only calls itself canvas is not the in-process one, and is refused', async () => {
    expect(await call('mcp__canvas__write_component', {}, { name: 'canvas', source: 'user' })).toMatchObject({ behavior: 'deny' });
  });
});

describe('what the SDK is told', () => {
  test('a tainted turn is given canUseTool and is never bypass', () => {
    const tainted = turnPermissions({ tainted: true, confirm: async () => 'allow' });
    expect(tainted.permissionMode).toBe('default');
    expect(typeof (tainted as { canUseTool?: unknown }).canUseTool).toBe('function');
    // Without a confirm seam it is still not bypass: it asks nobody and refuses.
    expect(turnPermissions({ tainted: true }).permissionMode).toBe('default');
  });

  test('an untainted turn is bypass, as it was', () => {
    const plain = turnPermissions({ tainted: false });
    expect(plain).toEqual({ permissionMode: 'bypassPermissions' });
    expect('canUseTool' in plain).toBe(false);
  });
});
