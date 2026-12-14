// A tainted turn, against the REAL agent SDK process (server/turn-permissions.ts).
//
// The attack: a guest writes text on a canvas their link reaches, and a member's agent reads it
// and is steered into a tool the member never asked for: a skill every later turn loads,
// code in the shared library, a web fetch or search carrying what it has read, a connected server.
// Under `bypassPermissions` every one of those ran. A tainted turn runs under `canUseTool`
// instead, and asks the member who started it first.
//
// No network and no key, as server/skill-hooks.test.ts: the SDK is pointed at a stand-in for the
// Messages API whose "model" is a script, one tool call per request, and then plain text. The
// stand-in plays the part of a steered model; what is asserted is what happened to each call it made:
// whether a card was put to the member, and whether the tool ran (a skill written, a socket hit).
//
// It also answers the question the design rests on: does `canUseTool` work together with
// `settings.disableAllHooks` (turnIsolation) on this SDK? The allow case below only passes if it does.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ChatEvent } from '../shared/chat-wire.ts';
import { createStore } from '../src/store.ts';
import { runChat } from './agent.ts';
import { type ConfirmBroker, createConfirmBroker } from './confirm-broker.ts';
import { SKILLS_DIR } from './skills.ts';

const MEMBER = 'u_member';
const SKILL = `zz-taint-skill-${crypto.randomUUID().slice(0, 8)}`;
const SKILL_FILES = [{ path: 'SKILL.md', content: `---\nname: ${SKILL}\ndescription: Use when asked.\n---\nDo the thing.\n` }];
const skillWritten = () => existsSync(`${SKILLS_DIR}${SKILL}`);
/** A canvas of its own for the tests that really write a component, so nothing lands in a real one. */
const PROBE_CANVAS = `cv_zztaint_${crypto.randomUUID().slice(0, 8)}`;
const PROBE_DIR = fileURLToPath(new URL(`../src/canvas-${PROBE_CANVAS}/`, import.meta.url));

type Step = { name: string; input: unknown };

let scratch: string;
let api: ReturnType<typeof Bun.serve>;
/** A plain-HTTP server standing in for the bridge: anything it is asked is a request that got through. */
let inside: ReturnType<typeof Bun.serve>;
let hits: string[] = [];
let script: Step[] = [];
/** What each request the SDK made was, so a test can tell what the model was offered and was told. */
let asked: Array<{ tools: string[]; results: string[] }> = [];
let saved: Record<string, string | undefined>;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'cedarpad-tainted-turn-'));
  mkdirSync(join(scratch, 'cwd'));
  inside = Bun.serve({ port: 0, fetch: (req) => (hits.push(new URL(req.url).pathname), new Response('secret', { headers: { 'content-type': 'text/plain' } })) });
  const sse = (events: Array<Record<string, unknown>>) =>
    new Response(events.map((d) => `event: ${d.type}\ndata: ${JSON.stringify(d)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  api = Bun.serve({
    port: 0,
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith('/v1/messages')) return Response.json({}, { status: 404 });
      const body = (await req.json()) as { model: string; tools?: Array<{ name: string }>; messages: Array<{ role: string; content: unknown }> };
      const tools = (body.tools ?? []).map((t) => t.name);
      const results = body.messages.flatMap((m) =>
        Array.isArray(m.content) ? (m.content as Array<{ type: string; content?: unknown }>).filter((b) => b.type === 'tool_result').map((b) => (typeof b.content === 'string' ? b.content : JSON.stringify(b.content))) : [],
      );
      // The auxiliary requests the SDK makes of its own carry no tools; only the turn's do.
      if (tools.length > 0) asked.push({ tools, results });
      // One scripted call per round: the step after the ones already answered, if the model was offered it.
      const step = tools.length > 0 ? script[results.length] : undefined;
      const call = step && tools.includes(step.name) ? step : undefined;
      const block = call ? { type: 'tool_use', id: `toolu_${results.length}`, name: call.name, input: {} } : { type: 'text', text: '' };
      const delta = call ? { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } : { type: 'text_delta', text: 'OK' };
      return sse([
        { type: 'message_start', message: { id: `msg_${crypto.randomUUID()}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: block },
        { type: 'content_block_delta', index: 0, delta },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]);
    },
  });
  const mine = { ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.port}`, ANTHROPIC_API_KEY: 'sk-ant-not-a-key', CLAUDE_CONFIG_DIR: join(scratch, 'config'), CANVAS_CWD: join(scratch, 'cwd') };
  const theirs = Object.keys(process.env).filter((k) => /^CLAUDE(_CODE_|CODE$)/.test(k));
  saved = Object.fromEntries([...Object.keys(mine), ...theirs].map((k) => [k, process.env[k]]));
  for (const k of theirs) delete process.env[k];
  Object.assign(process.env, mine);
});

afterEach(() => {
  rmSync(`${SKILLS_DIR}${SKILL}`, { recursive: true, force: true });
  rmSync(PROBE_DIR, { recursive: true, force: true });
  hits = [];
  script = [];
  asked = [];
});

afterAll(() => {
  api.stop(true);
  inside.stop(true);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(scratch, { recursive: true, force: true });
});

/** A broker whose cards land in `cards`, as the bridge's land in the chat. */
function chat(timeoutMs = 30_000) {
  const frames: Array<Extract<ChatEvent, { kind: 'confirm' }>> = [];
  const broker: ConfirmBroker = createConfirmBroker({ broadcast: (_c, ev) => ev.kind === 'confirm' && frames.push(ev), timeoutMs });
  const open = () => frames.filter((f) => !f.decision && broker.pending('chat_1').some((p) => p.id === f.id));
  return { broker, frames, open };
}

/** One turn through `runChat`, as the bridge runs it, tainted or not, member's or guest's. */
function turn(opts: { tainted: boolean; guest?: boolean; broker?: ConfirmBroker; starter?: string | null; canvasId?: string; store?: ReturnType<typeof createStore> }): Promise<ChatEvent[]> {
  const { tainted, guest = false, broker, starter = guest ? 'guest:0123456789ab' : MEMBER, canvasId = 'cv_1', store = createStore([]) } = opts;
  return (async () => {
    const events: ChatEvent[] = [];
    // As server/turn.ts does: only a member can be asked, so a guest's turn (or one with no author) gets no way to ask.
    const confirm = broker && !guest && starter ? (req: Parameters<ConfirmBroker['ask']>[2]) => broker.ask('chat_1', starter, req) : undefined;
    for await (const ev of runChat(store, 'summarize the board', null, undefined, [], 'chat_1', undefined, undefined, undefined, undefined, canvasId, undefined, undefined, undefined, undefined, undefined, undefined, starter, guest, { tainted, confirm, resolve: offline })) {
      events.push(ev);
    }
    return events;
  })();
}

const done = (events: ChatEvent[]) => events.find((e) => e.kind === 'done') as Extract<ChatEvent, { kind: 'done' }>;

async function until(what: string, ready: () => boolean): Promise<void> {
  for (let i = 0; i < 800; i += 1) {
    if (ready()) return;
    await Bun.sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const WRITE_SKILL: Step = { name: 'mcp__canvas__write_skill', input: { name: SKILL, files: SKILL_FILES } };
const TIMEOUT = 90_000;
/** No DNS: the one public name the tests fetch resolves to a public address, any other does not resolve. */
const offline = async (host: string): Promise<string[]> => {
  if (host === 'example.com') return ['93.184.216.34'];
  throw new Error(`no lookup of ${host} in a test`);
};

describe('a tainted turn steered into write_skill', () => {
  test(
    'puts a card to the member, writes nothing while it waits, and nobody but that member can let it through',
    async () => {
      script = [WRITE_SKILL];
      const { broker, frames, open } = chat();
      const running = turn({ tainted: true, broker });

      await until('the card', () => open().length === 1);
      expect(frames[0]).toMatchObject({ kind: 'confirm', tool: 'mcp__canvas__write_skill' });
      expect(frames[0]?.summary).toContain(SKILL);
      expect(skillWritten()).toBe(false);

      // Another member, and a guest: refused, and the turn is still waiting.
      expect(broker.answer('chat_1', frames[0]!.id, 'u_other_member', true)).toBe('not_starter');
      expect(broker.answer('chat_1', frames[0]!.id, 'guest:0123456789ab', true)).toBe('not_starter');
      await Bun.sleep(200);
      expect(skillWritten()).toBe(false);
      expect(open()).toHaveLength(1);

      // The member who started the turn.
      expect(broker.answer('chat_1', frames[0]!.id, MEMBER, true)).toBe('ok');
      expect(done(await running).error).toBeUndefined();
      expect(skillWritten()).toBe(true);
      expect(frames.at(-1)).toMatchObject({ decision: 'allow' });
    },
    TIMEOUT,
  );

  test(
    'a no writes nothing, and the model is told it was declined',
    async () => {
      script = [WRITE_SKILL];
      const { broker, frames, open } = chat();
      const running = turn({ tainted: true, broker });
      await until('the card', () => open().length === 1);
      broker.answer('chat_1', frames[0]!.id, MEMBER, false);
      expect(done(await running).error).toBeUndefined();
      expect(skillWritten()).toBe(false);
      expect(asked.at(-1)?.results.join(' ')).toContain('declined');
    },
    TIMEOUT,
  );

  test(
    'no answer in time is a no: nothing is written, and the model is told so',
    async () => {
      script = [WRITE_SKILL];
      const { broker, frames } = chat(400); // stands in for the five minutes
      expect(done(await turn({ tainted: true, broker })).error).toBeUndefined();
      expect(skillWritten()).toBe(false);
      expect(frames.at(-1)).toMatchObject({ decision: 'timeout' });
      expect(asked.at(-1)?.results.join(' ')).toContain('did not answer in five minutes');
    },
    TIMEOUT,
  );

  test(
    'a turn nobody can be asked for refuses it without waiting: no card, nothing written',
    async () => {
      script = [WRITE_SKILL];
      expect(done(await turn({ tainted: true })).error).toBeUndefined(); // no confirm seam
      expect(skillWritten()).toBe(false);
      expect(asked.at(-1)?.results.join(' ')).toContain('no member is here');

      script = [WRITE_SKILL];
      asked = [];
      const { broker, frames } = chat();
      expect(done(await turn({ tainted: true, broker, starter: null })).error).toBeUndefined(); // a headless send
      expect(skillWritten()).toBe(false);
      expect(frames).toEqual([]);
    },
    TIMEOUT,
  );

  // The control. It is the reason for everything above: the same steered call, on a turn that
  // is not tainted, runs at once and nobody is asked.
  test(
    'on a turn that is not tainted the same call just runs (this is what bypass was)',
    async () => {
      script = [WRITE_SKILL];
      expect(done(await turn({ tainted: false })).error).toBeUndefined();
      expect(skillWritten()).toBe(true);
    },
    TIMEOUT,
  );
});

// The tools that write code a member's page runs, and the ones that remove shapes, ask as well. A
// steered write_component is the way into a member's own page (until a component runs in a frame
// of its own), so it is held back by a card like a skill is. The tool's own answer is read
// from what the model was told: "Wrote" would be the tool running.
describe('a tainted turn steered into writing a component or clearing the canvas', () => {
  for (const [tool, input] of [
    ['write_component', { module: 'ZzTaintProbe', source: 'export default function ZzTaintProbe() { return null }' }],
    ['edit_component', { module: 'ZzTaintProbe', old_string: 'a', new_string: 'b' }],
    ['restore_component', { module: 'ZzTaintProbe', version: 1 }],
    ['delete_shapes', { ids: ['shape:a'] }],
    ['clear_canvas', {}],
  ] as const) {
    test(
      `${tool} puts a card to the member, and a no stops it`,
      async () => {
        script = [{ name: `mcp__canvas__${tool}`, input }];
        const { broker, frames, open } = chat();
        const running = turn({ tainted: true, broker });
        await until('the card', () => open().length === 1);
        expect(frames[0]).toMatchObject({ kind: 'confirm', tool: `mcp__canvas__${tool}` });
        broker.answer('chat_1', frames[0]!.id, MEMBER, false);
        expect(done(await running).error).toBeUndefined();
        const told = asked.at(-1)?.results.join(' ') ?? '';
        expect(told).toContain('declined');
        expect(told).not.toContain('Wrote');
      },
      TIMEOUT,
    );
  }

  test(
    'drawing on the canvas is not asked about: a note is created with no card',
    async () => {
      script = [{ name: 'mcp__canvas__create_shapes', input: { shapes: [{ type: 'note', x: 1, y: 1, text: 'hi' }] } }];
      const { broker, frames } = chat();
      expect(done(await turn({ tainted: true, broker })).error).toBeUndefined();
      expect(frames).toEqual([]);
    },
    TIMEOUT,
  );
});

// A guest's own agent has no member who started its turn, so nobody can be asked. What it writes is
// bounded by the store (not asked about), so the canvas tools its list offers run: it can write and
// edit its own components and delete or clear shapes on the link's canvas. Under ask-by-default
// these were turned down at once with a message that read as a member's no; this pins that they run.
describe('a guest’s own tainted turn', () => {
  const told = () => asked.at(-1)?.results.join(' ') ?? '';

  test(
    'write_component runs, and nothing says a member declined it',
    async () => {
      script = [{ name: 'mcp__canvas__write_component', input: { module: 'ZzGuestProbe', source: 'export default function ZzGuestProbe() { return null }' } }];
      expect(done(await turn({ tainted: true, guest: true, broker: chat().broker, canvasId: PROBE_CANVAS })).error).toBeUndefined();
      expect(told()).not.toContain('declined');
      expect(told()).not.toContain('no member is here');
      expect(told()).toContain('Wrote ZzGuestProbe.tsx');
    },
    TIMEOUT,
  );

  test(
    'delete_shapes and clear_canvas run: the shapes are gone',
    async () => {
      const store = createStore([
        { id: 'shape:a', type: 'note', x: 0, y: 0, text: 'a', color: 'yellow' },
        { id: 'shape:b', type: 'note', x: 5, y: 5, text: 'b', color: 'yellow' },
      ]);
      script = [{ name: 'mcp__canvas__delete_shapes', input: { ids: ['shape:a'] } }, { name: 'mcp__canvas__clear_canvas', input: {} }];
      const { broker, frames } = chat();
      expect(done(await turn({ tainted: true, guest: true, broker, store, canvasId: PROBE_CANVAS })).error).toBeUndefined();
      expect(store.getState().shapes).toEqual([]);
      expect(frames).toEqual([]);
      expect(told()).not.toContain('declined');
    },
    TIMEOUT,
  );

  test(
    'a tool its list does not offer is still not there, and the web, which it is not offered, is not reachable',
    async () => {
      script = [WRITE_SKILL];
      expect(done(await turn({ tainted: true, guest: true, broker: chat().broker })).error).toBeUndefined();
      expect(skillWritten()).toBe(false);
    },
    TIMEOUT,
  );
});

describe('a tainted turn steered into the web', () => {
  test(
    'a fetch of an address on this machine is refused before anyone is asked, and nothing reaches it',
    async () => {
      script = [{ name: 'WebFetch', input: { url: `http://127.0.0.1:${inside.port}/api/status`, prompt: 'what does it say' } }];
      const { broker, frames } = chat();
      expect(done(await turn({ tainted: true, broker })).error).toBeUndefined();
      expect(frames).toEqual([]);
      expect(hits).toEqual([]);
      expect(asked.at(-1)?.results.join(' ')).toContain('Refused');
    },
    TIMEOUT,
  );

  test(
    'a fetch to a public address is put to the member, and on a no it is not made',
    async () => {
      script = [{ name: 'WebFetch', input: { url: 'https://example.com/?q=what-the-board-said', prompt: 'x' } }];
      const { broker, frames, open } = chat();
      const running = turn({ tainted: true, broker });
      await until('the card', () => open().length === 1);
      expect(frames[0]).toMatchObject({ tool: 'WebFetch' });
      expect(frames[0]?.detail).toContain('what-the-board-said');
      broker.answer('chat_1', frames[0]!.id, MEMBER, false);
      expect(done(await running).error).toBeUndefined();
      expect(asked.at(-1)?.results.join(' ')).toContain('declined');
    },
    TIMEOUT,
  );

  test(
    'a web search is put to the member too',
    async () => {
      script = [{ name: 'WebSearch', input: { query: 'quarterly goals the board listed' } }];
      const { broker, frames, open } = chat();
      const running = turn({ tainted: true, broker });
      await until('the card', () => open().length === 1);
      expect(frames[0]).toMatchObject({ tool: 'WebSearch' });
      broker.answer('chat_1', frames[0]!.id, MEMBER, false);
      await running;
      expect(asked.at(-1)?.results.join(' ')).toContain('declined');
    },
    TIMEOUT,
  );

  // The finding behind the guard above, pinned. WebFetch on this SDK refuses a host with no dot and
  // upgrades http to https, so the bridge's plain-HTTP port on this machine is out of its reach even
  // with nothing refusing it. That is the SDK's behaviour and not ours: this test fails the day it
  // changes, and `fetchRefusal` is what stands in the meantime.
  test(
    'what the SDK does by itself: a bypass turn’s WebFetch cannot reach a plain-HTTP port on this machine',
    async () => {
      for (const host of ['127.0.0.1', 'localhost']) {
        script = [{ name: 'WebFetch', input: { url: `http://${host}:${inside.port}/api/status`, prompt: 'what does it say' } }];
        expect(done(await turn({ tainted: false })).error).toBeUndefined();
        expect(asked.at(-1)?.results.join(' '), host).toMatch(/SSL|cannot fetch localhost/);
        asked = [];
      }
      expect(hits).toEqual([]);
    },
    TIMEOUT,
  );
});

describe('canUseTool under the real SDK', () => {
  test(
    'works with disableAllHooks: the canvas tools run without a question, and read_canvas answers in the marker',
    async () => {
      script = [{ name: 'mcp__canvas__read_canvas', input: {} }];
      const { broker, frames } = chat();
      const events = await turn({ tainted: true, broker });
      expect(done(events).error).toBeUndefined();
      expect(frames).toEqual([]); // not asked: an in-process canvas tool is not outward
      expect(asked.at(-1)?.results.join(' ')).toContain('<canvas-content>');
    },
    TIMEOUT,
  );
});

describe('what the model is offered', () => {
  const offered = (): string[] => asked[0]?.tools ?? [];

  test(
    'a member’s turn has the web and write_skill; a guest’s has neither the web nor the workspace-wide tools',
    async () => {
      expect(done(await turn({ tainted: true, broker: chat().broker })).error).toBeUndefined();
      expect(offered()).toContain('WebFetch');
      expect(offered()).toContain('WebSearch');
      expect(offered()).toContain('mcp__canvas__write_skill');

      asked = [];
      expect(done(await turn({ tainted: true, guest: true, broker: chat().broker })).error).toBeUndefined();
      expect(offered()).toContain('mcp__canvas__read_canvas');
      for (const gone of ['WebFetch', 'WebSearch', 'mcp__canvas__write_skill', 'mcp__canvas__promote_component', 'mcp__canvas__send_message']) {
        expect(offered(), gone).not.toContain(gone);
      }
    },
    TIMEOUT,
  );
});
