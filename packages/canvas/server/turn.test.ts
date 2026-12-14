// The turn lifecycle (server/turn.ts), tested under fakes — the settle path that was previously
// reachable ONLY through a live SDK turn. runTurnAsync is the awaitable form; a fake runChat
// stands in for the agent so we assert the phase ORDER (setup → run → settle).

import { describe, expect, test } from 'bun:test';

import type { ChatEvent } from './agent.ts';
import { type TurnDeps, type TurnInput, runTurnAsync } from './turn.ts';

// The room store the turn opens. The fake runChat ignores it, so a marker object suffices.
const fakeRoomStore = () =>
  ({
    getState: () => ({ version: 0, shapes: [] }),
    upsert: () => 0,
    remove: () => 0,
    clear: () => 0,
    flush: async () => {},
  }) as unknown as Awaited<ReturnType<TurnDeps['openCanvasRoom']>>;

/** A recording deps bag: every collaborator pushes its name to `calls` so we can assert order. */
function recordingDeps(overrides: Partial<TurnDeps> = {}): { deps: TurnDeps; calls: string[] } {
  const calls: string[] = [];
  const deps: TurnDeps = {
    aborters: new Map(),
    materializeSkills: async () => {
      calls.push('materializeSkills');
    },
    requestScreenshot: () => async () => null,
    selectPage: () => () => 0,
    openCanvasRoom: async () => {
      calls.push('openCanvasRoom');
      return fakeRoomStore();
    },
    defaultCanvasId: 'default',
    // Default fake turn: init (assigns the session id) then done. Overridable per test.
    runChat: (async function* () {
      calls.push('runChat');
      yield { kind: 'init', sessionId: 'sess_1' } satisfies ChatEvent;
      yield { kind: 'done', sessionId: 'sess_1', costUsd: 0 } satisfies ChatEvent;
    }) as unknown as TurnDeps['runChat'],
    broadcast: (_chatId, ev) => calls.push(`broadcast:${ev.kind}`),
    onSessionStart: () => calls.push('onSessionStart'),
    stampSession: () => calls.push('stampSession'),
    onTurnComplete: async () => {
      calls.push('onTurnComplete');
    },
    backupTranscript: async () => {
      calls.push('backupTranscript');
    },
    materializeTranscript: async () => {
      calls.push('materializeTranscript');
    },
    ...overrides,
  };
  return { deps, calls };
}

const input = (over: Partial<TurnInput> = {}): TurnInput => ({
  chatId: 'chat_1',
  message: 'draw a box',
  sessionId: null,
  images: [],
  canvasId: 'default',
  ...over,
});

describe('runTurnAsync: the turn phase order', () => {
  test('setup → run (broadcast each event) → settle, in that order', async () => {
    const { deps, calls } = recordingDeps();

    await runTurnAsync(input(), deps);

    expect(calls).toEqual([
      // ADR-0022 / #361: the workspace's skill tree is rendered from its Records BEFORE
      // anything else, because the SDK discovers skills by scanning the filesystem while
      // `runChat` builds the turn's options — a skill that is not on disk by then does not
      // exist for this turn. There is no lazy request to hang materialization off, as there
      // is for a Component module.
      'materializeSkills',
      'openCanvasRoom',
      'runChat',
      'onSessionStart', // on the init event
      'broadcast:init',
      'broadcast:done',
      // settle, after the run drains:
      'stampSession', // null → 'sess_1' is a change, so the resume pointer is stamped
      'onTurnComplete',
      'backupTranscript',
    ]);
  });

  test('the AbortController is registered synchronously and cleared at settle', async () => {
    const { deps } = recordingDeps();
    const p = runTurnAsync(input({ chatId: 'chat_sync' }), deps);

    // Set BEFORE the first await resolves — a concurrent /send must see the in-flight turn.
    expect(deps.aborters.has('chat_sync')).toBe(true);

    await p;
    expect(deps.aborters.has('chat_sync')).toBe(false); // cleared in finally
  });

  test('a resume (sessionId unchanged) does NOT re-stamp the resume pointer', async () => {
    // runChat echoes the SAME session id it was resumed with — no new/forked id.
    const runChat = (async function* () {
      yield { kind: 'done', sessionId: 'sess_keep', costUsd: 0 } satisfies ChatEvent;
    }) as unknown as TurnDeps['runChat'];
    const { deps, calls } = recordingDeps({ runChat });

    await runTurnAsync(input({ sessionId: 'sess_keep' }), deps);

    expect(calls).not.toContain('stampSession');
    expect(calls).toContain('backupTranscript');
  });
});

// #356: boot no longer downloads transcripts, so the session a turn resumes has to be fetched
// by the turn itself — one object, at the moment it is needed. Before the sink was retired the
// boot restore of `sessions.tar` supplied it, which is why a cold container could resume at all.
describe('runTurnAsync: resume materializes its own session', () => {
  test('a resumed turn fetches its session BEFORE the agent runs', async () => {
    const fetched: string[] = [];
    const { deps, calls } = recordingDeps({
      materializeTranscript: async (sessionId) => {
        fetched.push(sessionId);
        calls.push('materializeTranscript');
      },
    });

    await runTurnAsync(input({ sessionId: 'sess_cold' }), deps);

    expect(fetched).toEqual(['sess_cold']);
    expect(calls.indexOf('materializeTranscript')).toBeLessThan(calls.indexOf('runChat'));
  });

  test('a fresh chat (no session yet) fetches nothing', async () => {
    const { deps, calls } = recordingDeps();

    await runTurnAsync(input({ sessionId: null }), deps);

    expect(calls).not.toContain('materializeTranscript');
  });

  // The remaining restore path must not fail OPEN (ADR-0022, "what this does NOT fix"): a fetch
  // that failed must never let the turn proceed as if the session had no history, because the
  // agent would answer from nothing and the reply would look like an ordinary one.
  test('a fetch that fails aborts the turn loudly instead of resuming with no history', async () => {
    const errors: string[] = [];
    const { deps, calls } = recordingDeps({
      materializeTranscript: async () => {
        throw new Error('R2 unreachable');
      },
      broadcast: (_chatId, ev) => {
        calls.push(`broadcast:${ev.kind}`);
        if (ev.kind === 'done' && ev.error) errors.push(ev.error);
      },
    });

    await runTurnAsync(input({ sessionId: 'sess_flaky' }), deps);

    expect(calls).not.toContain('runChat');
    expect(errors).toEqual(['R2 unreachable']);
  });
});

// #310: the agent's writes must land in the canvas's ROOM, not in the in-memory session store
// (which no browser has read since #290). The turn opens a room-backed store and hands THAT to
// runChat; the tool layer settles it after every tool call.
describe('runTurnAsync: the agent draws into the room (#310)', () => {
  test('runChat gets a room-backed store with settle points, not the raw room store', async () => {
    let handed: unknown = null;
    const raw = fakeRoomStore();
    const { deps } = recordingDeps({
      openCanvasRoom: async () => raw,
      runChat: (async function* (store: unknown) {
        handed = store;
        yield { kind: 'done', sessionId: null, costUsd: 0 } satisfies ChatEvent;
      }) as unknown as TurnDeps['runChat'],
    });

    await runTurnAsync(input(), deps);

    expect(handed).not.toBe(raw);
    expect(typeof (handed as { commit?: unknown }).commit).toBe('function');
  });

  test('the room is opened for the turn\'s OWN canvas', async () => {
    const opened: string[] = [];
    const { deps } = recordingDeps({
      openCanvasRoom: async (id: string) => {
        opened.push(id);
        return fakeRoomStore();
      },
    });

    await runTurnAsync(input({ canvasId: 'canvas_42' }), deps);
    expect(opened).toEqual(['canvas_42']);
  });

  // #297 removed the fallback that used to stand behind an absent opener (the in-memory
  // session store). A room that cannot be opened now fails the turn, loudly.
  test('a room that will not open fails the turn instead of drawing nowhere', async () => {
    const broadcasts: ChatEvent[] = [];
    const { deps } = recordingDeps({
      openCanvasRoom: async () => {
        throw new Error('room unreachable');
      },
      broadcast: (_chatId, ev) => broadcasts.push(ev),
    });

    await runTurnAsync(input(), deps);

    expect(broadcasts.find((e) => e.kind === 'done' && e.error)).toMatchObject({ error: 'room unreachable' });
  });

  // Canvas ids are global and the container's room credential reaches any room, so outside the
  // `default` workspace (defaultCanvasId null) a turn that names no canvas must fail rather than
  // draw into the `default` workspace's room.
  test('no canvas named and no default canvas ⇒ the turn fails and opens no room', async () => {
    const broadcasts: ChatEvent[] = [];
    const opened: string[] = [];
    const { deps } = recordingDeps({
      defaultCanvasId: null,
      openCanvasRoom: async (id: string) => {
        opened.push(id);
        return fakeRoomStore();
      },
      broadcast: (_chatId, ev) => broadcasts.push(ev),
    });

    await runTurnAsync(input({ canvasId: undefined }), deps);

    expect(opened).toEqual([]);
    expect(broadcasts.find((e) => e.kind === 'done' && e.error)).toMatchObject({
      error: expect.stringContaining('names no canvas'),
    });
  });
});

describe('runTurnAsync: the turn is attributed to whoever started it', () => {
  // The Records a turn's tools land name its author (ADR-0022 decision 4); runChat binds the
  // canvas tools' stores to it. A guest send has none, and nothing stands in for it.
  // Two of runChat's arguments (17 and 18, before `permissions`): who the turn is by,
  // then whether it is a guest's.
  const lastArgs = async (over: Partial<TurnInput>) => {
    let seen: unknown[] = ['unset'];
    const runChat = (async function* (...args: unknown[]): AsyncGenerator<ChatEvent> {
      seen = args.slice(17, 19);
      yield { kind: 'done', sessionId: 'sess_1', costUsd: 0 } satisfies ChatEvent;
    }) as unknown as TurnDeps['runChat'];
    await runTurnAsync(input(over), recordingDeps({ runChat }).deps);
    return seen;
  };

  test('the send’s author reaches runChat', async () => {
    expect((await lastArgs({ author: 'u_ada' }))[0]).toBe('u_ada');
  });

  test('no author ⇒ null, never a fixed user', async () => {
    expect((await lastArgs({}))[0]).toBeNull();
  });

  // A guest's turn is told so in its own argument: a missing author also describes the voice
  // agent and a headless send, and neither of those loses the workspace tools.
  test('a guest send reaches runChat as a guest turn; any other send does not', async () => {
    expect(await lastArgs({ guest: true })).toEqual([null, true]);
    expect(await lastArgs({})).toEqual([null, false]);
    expect(await lastArgs({ author: 'u_ada' })).toEqual(['u_ada', false]);
  });
});

describe('runTurnAsync: the error path', () => {
  test('runChat throwing broadcasts a done-error frame and still runs onTurnComplete', async () => {
    const runChat = (async function* () {
      yield { kind: 'init', sessionId: 'sess_err' } satisfies ChatEvent;
      throw new Error('agent blew up');
      // eslint-disable-next-line no-unreachable
    }) as unknown as TurnDeps['runChat'];

    const broadcasts: ChatEvent[] = [];
    const { deps, calls } = recordingDeps({
      runChat,
      broadcast: (_chatId, ev) => broadcasts.push(ev),
    });

    await runTurnAsync(input(), deps);

    const errFrame = broadcasts.find((e) => e.kind === 'done' && e.error);
    expect(errFrame).toMatchObject({ kind: 'done', error: 'agent blew up' });
    // The finally still settles (the init assigned a session id, so the transcript is backed up).
    expect(calls).toContain('onTurnComplete');
    expect(calls).toContain('backupTranscript');
    // And the aborter is cleaned up even on the error path.
    expect(deps.aborters.has('chat_1')).toBe(false);
  });

  test('an error before any session id is known skips the transcript backup', async () => {
    const runChat = (async function* (): AsyncGenerator<ChatEvent> {
      throw new Error('died before init');
    }) as unknown as TurnDeps['runChat'];
    const { deps, calls } = recordingDeps({ runChat });

    await runTurnAsync(input(), deps);

    expect(calls).toContain('onTurnComplete'); // persistence still flushes
    expect(calls).not.toContain('backupTranscript');
  });
});

// The EXPLICIT request canvas is both the routing target and the chat→canvas binding; an
// unaddressed turn routes to the default store but binds nothing.
describe('the request canvas: routing vs binding', () => {
  test('an addressed turn routes to that canvas and binds the chat to it', async () => {
    const routed: string[] = [];
    const claimed: Array<string | undefined> = [];
    const { deps } = recordingDeps({
      openCanvasRoom: async (id) => {
        routed.push(id);
        return fakeRoomStore();
      },
      onSessionStart: (_c, _s, canvasId) => void claimed.push(canvasId),
    });
    await runTurnAsync(input({ canvasId: 'cv_7' }), deps);
    expect(routed).toEqual(['cv_7']);
    expect(claimed).toEqual(['cv_7']);
  });

  test('an unaddressed turn routes to the default but binds nothing', async () => {
    const routed: string[] = [];
    const claimed: Array<string | undefined> = [];
    const { deps } = recordingDeps({
      openCanvasRoom: async (id) => {
        routed.push(id);
        return fakeRoomStore();
      },
      onSessionStart: (_c, _s, canvasId) => void claimed.push(canvasId),
    });
    await runTurnAsync(input({ canvasId: undefined }), deps);
    expect(routed).toEqual(['default']);
    expect(claimed).toEqual([undefined]);
  });
});

// ADR-0013 train 2 (#176): `input.mcpTokens` is whatever rode the request (decoded from the
// edge's x-mcp-tokens header, server/bridge.ts); the turn hands it to runChat as-is.
describe('mcpTokens reach runChat', () => {
  const recordTokens = () => {
    const seen: unknown[] = [];
    const runChat = (async function* (...args: unknown[]): AsyncGenerator<ChatEvent> {
      seen.push(args[12]);
      yield { kind: 'init', sessionId: 'sess_1' } satisfies ChatEvent;
      yield { kind: 'done', sessionId: 'sess_1', costUsd: 0 } satisfies ChatEvent;
    }) as unknown as TurnDeps['runChat'];
    return { seen, runChat };
  };

  test('the request’s tokens pass through to runChat', async () => {
    const { seen, runChat } = recordTokens();
    await runTurnAsync(input({ mcpTokens: { ledgerbot: 'tok_a' } }), recordingDeps({ runChat }).deps);
    expect(seen).toEqual([{ ledgerbot: 'tok_a' }]);
  });

  test('no mcpTokens on the request ⇒ undefined reaches runChat', async () => {
    const { seen, runChat } = recordTokens();
    await runTurnAsync(input(), recordingDeps({ runChat }).deps);
    expect(seen).toEqual([undefined]);
  });
});

// A tainted turn (server/turn-permissions.ts): the turn tells runChat so, binds the confirm seam
// to the chat and to the member who started the turn, binds the sender's taint into send_message,
// and closes any card still open when it ends.
describe('a tainted turn', () => {
  const PERMISSIONS_ARG = 19; // runChat(…, author, guest, { tainted, confirm })
  const SEND_ARG = 13;

  /** A runChat that records what it was given, and asks once through the confirm seam it was handed. */
  const recording = (ask = false) => {
    const seen: unknown[][] = [];
    const runChat = (async function* (...args: unknown[]): AsyncGenerator<ChatEvent> {
      seen.push(args);
      if (ask) await ((args[PERMISSIONS_ARG] as { confirm: (r: unknown) => Promise<unknown> }).confirm)({ tool: 'WebSearch', summary: 's', signal: new AbortController().signal });
      yield { kind: 'done', sessionId: 'sess_1', costUsd: 0 } satisfies ChatEvent;
    }) as unknown as TurnDeps['runChat'];
    return { seen, runChat };
  };

  test('runChat is told it is tainted, and an ordinary turn is not', async () => {
    const tainted = recording();
    await runTurnAsync(input({ tainted: true }), recordingDeps({ runChat: tainted.runChat }).deps);
    expect((tainted.seen[0]?.[PERMISSIONS_ARG] as { tainted: boolean }).tainted).toBe(true);
    const plain = recording();
    await runTurnAsync(input(), recordingDeps({ runChat: plain.runChat }).deps);
    expect((plain.seen[0]?.[PERMISSIONS_ARG] as { tainted: boolean }).tainted).toBe(false);
  });

  test('a confirm asked by the agent goes to this chat, for the member who started the turn', async () => {
    const asked: unknown[][] = [];
    const confirms = { ask: async (...a: unknown[]) => (asked.push(a), 'deny' as const), settle: () => {} };
    const { runChat } = recording(true);
    await runTurnAsync(input({ chatId: 'chat_9', author: 'u_member', tainted: true }), recordingDeps({ runChat, confirms }).deps);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.[0]).toBe('chat_9');
    expect(asked[0]?.[1]).toBe('u_member');
  });

  // Only a member can be asked. A turn with no author, a guest's and the voice agent's are given no
  // way to ask, so the agent is told "no member is here to confirm it" rather than that a member declined.
  test('a turn nobody can be asked for is given no confirm seam: no author, a guest, a guest mark, the voice agent', async () => {
    for (const over of [{}, { guest: true, author: 'guest:0123456789ab' }, { author: 'guest:0123456789ab' }, { author: 'huddle' }, { guest: true }] as Array<Partial<TurnInput>>) {
      const confirms = { ask: async () => 'deny' as const, settle: () => {} };
      const { seen, runChat } = recording();
      await runTurnAsync(input({ tainted: true, ...over }), recordingDeps({ runChat, confirms }).deps);
      expect((seen[0]?.[PERMISSIONS_ARG] as { confirm?: unknown }).confirm, JSON.stringify(over)).toBeUndefined();
    }
    const { seen, runChat } = recording();
    await runTurnAsync(input({ tainted: true, author: 'u_member' }), recordingDeps({ runChat, confirms: { ask: async () => 'deny' as const, settle: () => {} } }).deps);
    expect(typeof (seen[0]?.[PERMISSIONS_ARG] as { confirm?: unknown }).confirm).toBe('function');
  });

  test('the cards still open for the chat are closed when the turn ends, even when it fails', async () => {
    const settled: string[] = [];
    const confirms = { ask: async () => 'deny' as const, settle: (c: string) => void settled.push(c) };
    await runTurnAsync(input({ chatId: 'chat_s', tainted: true }), recordingDeps({ confirms }).deps);
    const failing = (async function* () {
      throw new Error('model unreachable');
    }) as unknown as TurnDeps['runChat'];
    await runTurnAsync(input({ chatId: 'chat_f', tainted: true }), recordingDeps({ runChat: failing, confirms }).deps);
    expect(settled).toEqual(['chat_s', 'chat_f']);
  });

  test('what a tainted turn sends into another chat says it is tainted; an ordinary turn’s does not', async () => {
    const sent: unknown[][] = [];
    const sendToChat = ((...a: unknown[]) => (sent.push(a), { ok: true })) as unknown as TurnDeps['sendToChat'];
    for (const tainted of [true, false]) {
      const { seen, runChat } = recording();
      await runTurnAsync(input({ tainted }), recordingDeps({ runChat, sendToChat }).deps);
      (seen[0]?.[SEND_ARG] as (...a: unknown[]) => unknown)('chat_t', 'hello', 'cv_1', 'u_member');
    }
    expect(sent).toEqual([
      ['chat_t', 'hello', 'cv_1', 'u_member', true],
      ['chat_t', 'hello', 'cv_1', 'u_member'],
    ]);
  });
});
