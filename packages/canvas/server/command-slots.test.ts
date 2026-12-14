import { describe, expect, test } from 'bun:test';

import { CommandQueueTimeout, CommandSlots } from './command-slots.ts';

describe('CommandSlots', () => {
  test('gives out at most `max` at once and the next in the order asked when one comes back', async () => {
    const slots = new CommandSlots(2);
    // Two canvases, so that neither is at its share of one.
    const a = await slots.acquire(100, 'x');
    const b = await slots.acquire(100, 'y');
    expect(slots.held).toBe(2);
    const order: string[] = [];
    const c = slots.acquire(1000, 'x').then((release) => (order.push('c'), release));
    const d = slots.acquire(1000, 'y').then((release) => (order.push('d'), release));
    await Bun.sleep(20);
    expect(order).toEqual([]);
    expect(slots.waiting).toBe(2);
    a();
    const gotC = await c;
    expect(order).toEqual(['c']);
    expect(slots.held).toBe(2);
    b();
    const gotD = await d;
    expect(order).toEqual(['c', 'd']);
    gotC();
    gotD();
    expect([slots.held, slots.waiting]).toEqual([0, 0]);
  });

  test('a call that waits too long is refused, clearly, and leaves the queue', async () => {
    const slots = new CommandSlots(1);
    const held = await slots.acquire(10, 'x');
    const error = await slots.acquire(30, 'x').catch((e: Error) => e);
    expect(error).toBeInstanceOf(CommandQueueTimeout);
    expect((error as Error).message).toMatch(/too many commands are running at once \(1 at a time\)/);
    expect(slots.waiting).toBe(0);
    // The slot that was never given is not lost or double counted when the holder lets go.
    held();
    expect(slots.held).toBe(0);
    (await slots.acquire(10, 'x'))();
  });

  test('giving a slot back twice gives back one', async () => {
    const slots = new CommandSlots(1);
    const release = await slots.acquire(10, 'x');
    release();
    release();
    const again = await slots.acquire(10, 'x');
    expect(slots.held).toBe(1);
    await expect(slots.acquire(20, 'x')).rejects.toBeInstanceOf(CommandQueueTimeout);
    again();
  });

  test('a count that is not a whole number of at least 1 is refused', () => {
    expect(() => new CommandSlots(0)).toThrow();
    expect(() => new CommandSlots(1.5)).toThrow();
  });
});

describe('the slots are shared out by canvas', () => {
  /** Whether the promise is settled yet, without waiting for it. */
  const settled = async (p: Promise<unknown>): Promise<boolean> => (await Promise.race([p.then(() => true, () => true), Bun.sleep(20).then(() => false)]));

  test('a canvas never holds all of them: the last one is there for a canvas that has none', async () => {
    const slots = new CommandSlots(3);
    expect(slots.share).toBe(2);
    const a1 = await slots.acquire(1000, 'a');
    const a2 = await slots.acquire(1000, 'a');
    const a3 = slots.acquire(1000, 'a');
    expect(await settled(a3)).toBe(false);
    expect([slots.held, slots.waiting]).toEqual([2, 1]);
    // Another canvas's call runs at once.
    const b = await slots.acquire(1000, 'b');
    expect([slots.held, slots.waiting]).toEqual([3, 1]);
    // The slot b gives back is not a's third: it stays free for a canvas that has none.
    b();
    expect(await settled(a3)).toBe(false);
    expect([slots.held, slots.waiting]).toEqual([2, 1]);
    // a's own call gets one when a gives one back.
    a1();
    const got = await a3;
    a2();
    got();
    expect([slots.held, slots.waiting]).toEqual([0, 0]);
  });

  test('a flood from one canvas does not keep another out: the freed slot goes to the canvas that holds the fewest', async () => {
    const slots = new CommandSlots(3);
    const a = [await slots.acquire(1000, 'a'), await slots.acquire(1000, 'a')];
    const b = await slots.acquire(1000, 'b');
    const order: string[] = [];
    const flood = Array.from({ length: 5 }, (_, i) => slots.acquire(1000, 'a').then((release) => (order.push(`a${i}`), release)));
    // c asks last, after a's five.
    const c = slots.acquire(1000, 'c').then((release) => (order.push('c'), release));
    await Bun.sleep(20);
    expect(order).toEqual([]);
    // a gives one back: a holds 1, b 1, c 0, so c is next, ahead of all five of a's.
    a[0]!();
    const gotC = await c;
    expect(order).toEqual(['c']);
    // c lets go: now a holds 1, b 1, c 0 with only a waiting: a's first.
    gotC();
    const first = await flood[0]!;
    expect(order).toEqual(['c', 'a0']);
    first();
    a[1]!();
    b();
    // Drain: the rest come in the order they asked.
    for (const p of flood.slice(1)) (await p)();
    expect(order).toEqual(['c', 'a0', 'a1', 'a2', 'a3', 'a4']);
    expect([slots.held, slots.waiting]).toEqual([0, 0]);
  });

  test('canvases that hold the same are served in the order they asked, and calls of one canvas in the order they asked', async () => {
    const slots = new CommandSlots(3);
    const hold = [await slots.acquire(1000, 'x'), await slots.acquire(1000, 'y'), await slots.acquire(1000, 'z')];
    const order: string[] = [];
    const ask = (canvas: string, name: string) => slots.acquire(1000, canvas).then((release) => (order.push(name), release));
    // y asks first, then x twice, then y again.
    const waiting = [ask('y', 'y1'), ask('x', 'x1'), ask('x', 'x2'), ask('y', 'y2')];
    await Bun.sleep(20);
    hold[0]!(); // x holds 0 now, y holds 1: x1 (fewest) is served although y1 asked first.
    const gotX1 = await waiting[1]!;
    expect(order).toEqual(['x1']);
    gotX1(); // x 0, y 1, z 1: x2.
    const gotX2 = await waiting[2]!;
    expect(order).toEqual(['x1', 'x2']);
    gotX2(); // Only y waits now, and y1 asked before y2.
    const gotY1 = await waiting[0]!;
    expect(order).toEqual(['x1', 'x2', 'y1']);
    hold[1]!(); // y gave one back, so y2 may have one.
    const gotY2 = await waiting[3]!;
    expect(order).toEqual(['x1', 'x2', 'y1', 'y2']);
    gotY1();
    gotY2();
    hold[2]!();
    expect([slots.held, slots.waiting]).toEqual([0, 0]);
  });

  test('with two slots a canvas holds one, and its second call does not keep another canvas out', async () => {
    const slots = new CommandSlots(2);
    expect(slots.share).toBe(1);
    const a = await slots.acquire(1000, 'a');
    const a2 = slots.acquire(1000, 'a');
    expect(await settled(a2)).toBe(false);
    const b = await slots.acquire(1000, 'b');
    expect(slots.held).toBe(2);
    a();
    b();
    (await a2)();
  });

  test('with one slot, the canvases take turns in the order they asked', async () => {
    const slots = new CommandSlots(1);
    expect(slots.share).toBe(1);
    const first = await slots.acquire(1000, 'a');
    const order: string[] = [];
    const ask = (canvas: string) => slots.acquire(1000, canvas).then((release) => (order.push(canvas), release));
    const p = [ask('b'), ask('a'), ask('b')];
    first();
    for (const next of p) (await next)();
    expect(order).toEqual(['b', 'a', 'b']);
  });

  test('a call that gives up while queued does not take a slot or lose its canvas its place', async () => {
    const slots = new CommandSlots(2);
    const a = await slots.acquire(1000, 'a');
    const gaveUp = slots.acquire(20, 'a').catch((e: Error) => e);
    expect(await gaveUp).toBeInstanceOf(CommandQueueTimeout);
    expect(slots.waiting).toBe(0);
    // a's share is still the one it holds: a second call of a waits, b's does not.
    const b = await slots.acquire(1000, 'b');
    a();
    b();
    expect([slots.held, slots.waiting]).toEqual([0, 0]);
  });
});
