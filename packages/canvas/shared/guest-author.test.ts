import { describe, expect, test } from 'bun:test';

import { HUDDLE_AUTHOR, UNKNOWN_GUEST_AUTHOR, describeOutsideAuthor, guestAuthor, isGuestAuthor, isOutsideAuthor } from './guest-author.ts';

describe('the author mark of a writer who is not a member', () => {
  test('a link has one stable mark, and it is not the link id', async () => {
    const mark = await guestAuthor('sl_secret_link_id');
    expect(mark).toMatch(/^guest:[0-9a-f]{12}$/);
    expect(mark).toBe(await guestAuthor('sl_secret_link_id'));
    expect(mark).not.toContain('sl_secret_link_id');
    expect(await guestAuthor('sl_another')).not.toBe(mark);
  });

  test('a guest and the voice agent are outside; a member, and an unknown author, are not', async () => {
    expect(isOutsideAuthor(await guestAuthor('sl_1'))).toBe(true);
    expect(isOutsideAuthor(UNKNOWN_GUEST_AUTHOR)).toBe(true);
    expect(isOutsideAuthor(HUDDLE_AUTHOR)).toBe(true);
    for (const member of ['u_ada', 'kJ8sP2xQ', 'huddler', 'aguest:1']) expect(isOutsideAuthor(member)).toBe(false);
    // Null is every Component from before authors were recorded: holding those would blank them.
    expect(isOutsideAuthor(null)).toBe(false);
    expect(isOutsideAuthor(undefined)).toBe(false);
    expect(isGuestAuthor(HUDDLE_AUTHOR)).toBe(false);
  });

  test('the placeholder says who, in words', async () => {
    expect(describeOutsideAuthor(HUDDLE_AUTHOR)).toBe('the voice agent, in a huddle a guest had joined');
    expect(describeOutsideAuthor(UNKNOWN_GUEST_AUTHOR)).toBe('a guest');
    expect(describeOutsideAuthor('guest:0123456789ab')).toBe('a guest (share link 0123456789ab)');
  });
});
