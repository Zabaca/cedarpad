import { describe, expect, spyOn, test } from 'bun:test';

import { CommandUids, CommandUidsExhausted } from './command-uids.ts';

const clean = async () => true;

describe('CommandUids', () => {
  test('gives out users counting down from the first, the first free one each time', () => {
    const uids = new CommandUids(100, 5, clean);
    expect([uids.take(), uids.take(), uids.take()]).toEqual([100, 99, 98]);
    expect(uids.live()).toEqual([98, 99, 100]);
    uids.discard(99);
    expect(uids.take()).toBe(99);
  });

  test('a user is cleaned before it is free, and not before its process is given back', async () => {
    const events: string[] = [];
    let finish!: () => void;
    const uids = new CommandUids(100, 5, (uid) => (events.push(`clean ${uid}`), new Promise<boolean>((resolve) => (finish = () => resolve(true)))));
    const uid = uids.take();
    expect(events).toEqual([]);
    const back = uids.giveBack(uid);
    // The cleaning is under way: the user is still taken, so the next call gets another.
    expect(events).toEqual(['clean 100']);
    expect(uids.take()).toBe(99);
    expect(uids.live()).toEqual([99, 100]);
    finish();
    await back;
    expect(uids.live()).toEqual([99]);
    expect(uids.take()).toBe(100);
  });

  test('a user that could not be cleaned is not used again, and says so', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const uids = new CommandUids(100, 5, async (uid) => uid !== 100);
      const first = uids.take();
      await uids.giveBack(first);
      expect(uids.live()).toEqual([]);
      expect(uids.take()).toBe(99);
      expect(log.mock.calls.some(([line]) => String(line).includes('user 100 could not be cleaned'))).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  test('a cleaning that throws is a user that could not be cleaned, and the reason is logged', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const uids = new CommandUids(100, 5, async () => {
        throw new Error('setpriv is gone');
      });
      await uids.giveBack(uids.take());
      expect(uids.take()).toBe(99);
      expect(log.mock.calls.some(([line]) => String(line).includes('setpriv is gone'))).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  test('when every user is taken or given up, a call is refused, and a user given back is there again', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const uids = new CommandUids(100, 3, async (uid) => uid === 98);
      const taken = [uids.take(), uids.take(), uids.take()];
      expect(() => uids.take()).toThrow(CommandUidsExhausted);
      await uids.giveBack(taken[0]!); // 100 cannot be cleaned: gone for good.
      await uids.giveBack(taken[1]!); // 99 neither.
      expect(() => uids.take()).toThrow(CommandUidsExhausted);
      await uids.giveBack(taken[2]!); // 98 can.
      expect(uids.take()).toBe(98);
      // The floor holds: no user below `first - count + 1` is ever given out.
      expect(() => uids.take()).toThrow(/every user a command process may run as/);
    } finally {
      log.mockRestore();
    }
  });
});
