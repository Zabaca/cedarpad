import { describe, expect, test } from 'bun:test';
import { createChatHomeIndex, shapeIdsInHistory } from './chat-home.ts';
import type { CanvasShape } from '../src/shapes.ts';

const card = (id: string, chatId?: string): CanvasShape => ({ id, type: 'chat', x: 0, y: 0, w: 380, h: 460, title: 'chat', ...(chatId ? { chatId } : {}) }) as CanvasShape;
const note = (id: string): CanvasShape => ({ id, type: 'note', x: 0, y: 0, text: 'n', color: 'yellow' }) as CanvasShape;

/** Rooms by canvas id, counting every open. A canvas named `down` cannot be read. */
function rooms(byCanvas: Record<string, CanvasShape[]>) {
  const opened: string[] = [];
  return {
    opened,
    openRoom: async (canvasId: string) => {
      opened.push(canvasId);
      if (canvasId === 'down') throw new Error('down');
      return { getState: () => ({ shapes: byCanvas[canvasId] ?? [] }) };
    },
  };
}
const made = (...ids: string[]) => async () => new Set(ids) as ReadonlySet<string>;

describe('the home of a chat that kept no canvas', () => {
  test('the one canvas holding its card', async () => {
    const r = rooms({ a: [card('c1')], b: [] });
    const homes = createChatHomeIndex({ ...r, madeShapeIds: made(), ttlMs: 1000 });
    expect(await homes.homeOf('c1', ['a', 'b'])).toBe('a');
  });

  test('an attached card (chatId) holds it too', async () => {
    const r = rooms({ a: [card('shape:x', 'c1')] });
    const homes = createChatHomeIndex({ ...r, madeShapeIds: made(), ttlMs: 1000 });
    expect(await homes.homeOf('c1', ['a'])).toBe('a');
  });

  test('two cards nothing tells apart are no home', async () => {
    const r = rooms({ a: [card('c1')], b: [card('c1')] });
    const homes = createChatHomeIndex({ ...r, madeShapeIds: made(), ttlMs: 1000 });
    expect(await homes.homeOf('c1', ['a', 'b'])).toBeNull();
  });

  test('no card is no home', async () => {
    const r = rooms({ a: [], b: [] });
    const homes = createChatHomeIndex({ ...r, madeShapeIds: made(), ttlMs: 1000 });
    expect(await homes.homeOf('c1', ['a', 'b'])).toBeNull();
  });

  test('a room that cannot be read leaves it unknown', async () => {
    const r = rooms({ a: [card('c1')] });
    const homes = createChatHomeIndex({ ...r, madeShapeIds: made(), ttlMs: 1000 });
    expect(await homes.homeOf('c1', ['a', 'down'])).toBeNull();
  });

  test('the card whose room holds what the chat made beats one that does not', async () => {
    const r = rooms({ forged: [card('c1')], real: [card('c1'), note('shape:agent_1')] });
    const homes = createChatHomeIndex({ ...r, madeShapeIds: made('shape:agent_1'), ttlMs: 1000 });
    expect(await homes.homeOf('c1', ['forged', 'real'])).toBe('real');
  });

  test('a card that has the chat\'s shapes copied beside the real one is no home', async () => {
    const r = rooms({ forged: [card('c1'), note('shape:agent_1')], real: [card('c1'), note('shape:agent_1')] });
    const homes = createChatHomeIndex({ ...r, madeShapeIds: made('shape:agent_1'), ttlMs: 1000 });
    expect(await homes.homeOf('c1', ['forged', 'real'])).toBeNull();
  });

  test('a history that cannot be read vouches for nothing', async () => {
    const r = rooms({ a: [card('c1')], b: [] });
    const homes = createChatHomeIndex({ ...r, madeShapeIds: async () => Promise.reject(new Error('no file')), ttlMs: 1000 });
    expect(await homes.homeOf('c1', ['a', 'b'])).toBe('a');
  });
});

describe('the answer is kept', () => {
  test('found or not, it is not read again until it expires', async () => {
    const r = rooms({ a: [card('c1')], b: [card('c1')] });
    let clock = 0;
    const homes = createChatHomeIndex({ ...r, madeShapeIds: made(), ttlMs: 1000, now: () => clock });
    expect(await homes.homeOf('c1', ['a', 'b'])).toBeNull();
    expect(r.opened).toEqual(['a', 'b']);
    clock = 999;
    expect(await homes.homeOf('c1', ['a', 'b'])).toBeNull();
    expect(r.opened).toHaveLength(2);
    clock = 1000;
    await homes.homeOf('c1', ['a', 'b']);
    expect(r.opened).toHaveLength(4);
  });

  test('two asks at once read the rooms once', async () => {
    const r = rooms({ a: [card('c1')], b: [] });
    const homes = createChatHomeIndex({ ...r, madeShapeIds: made(), ttlMs: 1000 });
    const [x, y] = await Promise.all([homes.homeOf('c1', ['a', 'b']), homes.homeOf('c1', ['a', 'b'])]);
    expect([x, y]).toEqual(['a', 'a']);
    expect(r.opened).toHaveLength(2);
  });
});

describe('what the chat made, read from its history', () => {
  // The minimal producer shape: an SDK JSONL line whose tool result carries createShapesOp's text.
  const line = (text: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: text }] } });

  test('the ids in a create result, old and new', () => {
    const jsonl = [
      line('Created 2 shape(s): note#shape:agent_217, rectangle#shape:agent_a1b2c3d4e5f60718 (placed beside the chat and linked with an arrow)'),
      '{"torn',
    ].join('\n');
    expect(shapeIdsInHistory(jsonl)).toEqual(new Set(['shape:agent_217', 'shape:agent_a1b2c3d4e5f60718']));
  });

  test('a mention of a shape that is not a create result is not one made', () => {
    expect(shapeIdsInHistory(line('Updated shape:agent_9')).size).toBe(0);
  });
});
