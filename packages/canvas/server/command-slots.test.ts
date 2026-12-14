import { describe, expect, test } from 'bun:test';

import { CommandQueueTimeout, CommandSlots } from './command-slots.ts';

describe('CommandSlots', () => {
  test('gives out at most `max` at once and the next in the order asked when one comes back', async () => {
    const slots = new CommandSlots(2);
    const a = await slots.acquire(100);
    const b = await slots.acquire(100);
    expect(slots.held).toBe(2);
    const order: string[] = [];
    const c = slots.acquire(1000).then((release) => (order.push('c'), release));
    const d = slots.acquire(1000).then((release) => (order.push('d'), release));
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
    const held = await slots.acquire(10);
    const error = await slots.acquire(30).catch((e: Error) => e);
    expect(error).toBeInstanceOf(CommandQueueTimeout);
    expect((error as Error).message).toMatch(/too many commands are running at once \(1 at a time\)/);
    expect(slots.waiting).toBe(0);
    // The slot that was never given is not lost or double counted when the holder lets go.
    held();
    expect(slots.held).toBe(0);
    (await slots.acquire(10))();
  });

  test('giving a slot back twice gives back one', async () => {
    const slots = new CommandSlots(1);
    const release = await slots.acquire(10);
    release();
    release();
    const again = await slots.acquire(10);
    expect(slots.held).toBe(1);
    await expect(slots.acquire(20)).rejects.toBeInstanceOf(CommandQueueTimeout);
    again();
  });

  test('a count that is not a whole number of at least 1 is refused', () => {
    expect(() => new CommandSlots(0)).toThrow();
    expect(() => new CommandSlots(1.5)).toThrow();
  });
});
