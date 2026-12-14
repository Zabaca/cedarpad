// The ask and the answer of a confirm card (server/confirm-broker.ts), on a clock of their own
// (a few milliseconds stand in for the five minutes): who may answer, what a silence is, and
// what a stopped turn leaves behind.

import { describe, expect, test } from 'bun:test';

import type { ChatEvent } from '../shared/chat-wire.ts';
import { CONFIRM_TIMEOUT_MS, createConfirmBroker } from './confirm-broker.ts';

const MEMBER = 'u_member';
const OTHER = 'u_other';
const GUEST = 'guest:0123456789ab';

function setup(timeoutMs = 5_000) {
  const sent: Array<{ chatId: string; ev: Extract<ChatEvent, { kind: 'confirm' }> }> = [];
  let n = 0;
  const broker = createConfirmBroker({
    broadcast: (chatId, ev) => ev.kind === 'confirm' && sent.push({ chatId, ev }),
    timeoutMs,
    newId: () => `c${(n += 1)}`,
  });
  const ask = (chatId = 'chat_1', starter: string | null = MEMBER, signal = new AbortController().signal) =>
    broker.ask(chatId, starter, { tool: 'mcp__canvas__write_skill', summary: 'Save the workspace skill "x"', detail: '{}', signal });
  return { broker, sent, ask };
}

describe('the five minutes', () => {
  test('is five minutes', () => {
    expect(CONFIRM_TIMEOUT_MS).toBe(300_000);
  });
});

describe('a card is put in the chat and the turn waits for its member', () => {
  test('the card is broadcast with an id, and no decision, to the chat it was asked in', async () => {
    const { broker, sent, ask } = setup();
    const asked = ask('chat_a');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.chatId).toBe('chat_a');
    expect(sent[0]?.ev).toMatchObject({ kind: 'confirm', id: 'c1', tool: 'mcp__canvas__write_skill', summary: 'Save the workspace skill "x"', detail: '{}' });
    expect(sent[0]?.ev.decision).toBeUndefined();
    expect(broker.pending('chat_a').map((c) => c.id)).toEqual(['c1']);
    expect(broker.pending('chat_b')).toEqual([]);
    broker.answer('chat_a', 'c1', MEMBER, true);
    await asked;
  });

  test('the member who started the turn answers allow, and the card is closed with that decision', async () => {
    const { broker, sent, ask } = setup();
    const asked = ask();
    expect(broker.answer('chat_1', 'c1', MEMBER, true)).toBe('ok');
    expect(await asked).toBe('allow');
    expect(sent.at(-1)?.ev).toMatchObject({ id: 'c1', decision: 'allow' });
    expect(broker.pending('chat_1')).toEqual([]);
  });

  test('and deny', async () => {
    const { broker, ask } = setup();
    const asked = ask();
    broker.answer('chat_1', 'c1', MEMBER, false);
    expect(await asked).toBe('deny');
  });
});

describe('only the member who started the turn can answer', () => {
  test('another member, a guest and a request that names nobody are refused, and the ask stays open', async () => {
    const { broker, sent, ask } = setup();
    const asked = ask();
    expect(broker.answer('chat_1', 'c1', OTHER, true)).toBe('not_starter');
    expect(broker.answer('chat_1', 'c1', GUEST, true)).toBe('not_starter');
    expect(broker.answer('chat_1', 'c1', null, true)).toBe('not_starter');
    expect(broker.pending('chat_1')).toHaveLength(1);
    expect(sent).toHaveLength(1); // nobody closed it
    expect(broker.answer('chat_1', 'c1', MEMBER, true)).toBe('ok');
    expect(await asked).toBe('allow');
  });

  test('a card id from another chat, or one never asked, is unknown', async () => {
    const { broker, ask } = setup();
    const asked = ask('chat_1');
    expect(broker.answer('chat_2', 'c1', MEMBER, true)).toBe('unknown');
    expect(broker.answer('chat_1', 'nope', MEMBER, true)).toBe('unknown');
    broker.answer('chat_1', 'c1', MEMBER, false);
    await asked;
    expect(broker.answer('chat_1', 'c1', MEMBER, true)).toBe('unknown'); // answered once, and that is that
  });

  test('a turn whose starter is a guest, the voice agent or nobody is denied at once, with no card', async () => {
    const { sent, ask } = setup();
    for (const starter of [GUEST, 'huddle', null]) expect(await ask('chat_1', starter), String(starter)).toBe('deny');
    expect(sent).toEqual([]);
  });
});

describe('no answer is a no', () => {
  test('after the timeout the ask resolves timeout and the card closes saying so', async () => {
    const { broker, sent, ask } = setup(20);
    expect(await ask()).toBe('timeout');
    expect(sent.at(-1)?.ev).toMatchObject({ id: 'c1', decision: 'timeout' });
    expect(broker.pending('chat_1')).toEqual([]);
    expect(broker.answer('chat_1', 'c1', MEMBER, true)).toBe('unknown'); // too late to be a yes
  });

  test('an answer in time stops the clock', async () => {
    const { broker, sent, ask } = setup(30);
    const asked = ask();
    broker.answer('chat_1', 'c1', MEMBER, true);
    await asked;
    await Bun.sleep(60);
    expect(sent.filter((s) => s.ev.decision)).toHaveLength(1); // closed once, not again by the clock
  });
});

describe('a stopped turn leaves no card behind', () => {
  test('aborting the turn closes the card as a no', async () => {
    const { broker, sent, ask } = setup();
    const ac = new AbortController();
    const asked = ask('chat_1', MEMBER, ac.signal);
    ac.abort();
    expect(await asked).toBe('deny');
    expect(sent.at(-1)?.ev.decision).toBe('deny');
    expect(broker.pending('chat_1')).toEqual([]);
  });

  test('a turn that is already stopped is not asked at all', async () => {
    const { broker, ask } = setup();
    const ac = new AbortController();
    ac.abort();
    expect(await ask('chat_1', MEMBER, ac.signal)).toBe('deny');
    expect(broker.pending('chat_1')).toEqual([]);
  });

  test('settle closes every card still open for that chat, and no other chat’s', async () => {
    const { broker, ask } = setup();
    const a = ask('chat_a');
    const b = ask('chat_b');
    broker.settle('chat_a');
    expect(await a).toBe('deny');
    expect(broker.pending('chat_b')).toHaveLength(1);
    broker.settle('chat_b');
    await b;
  });
});
