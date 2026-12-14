/**
 * Who a Component version is by, when it is not by a member.
 *
 * A Record's author (`updated_by` / `created_by`, ADR-0022 decision 4) is a Better Auth user
 * id when a member wrote it. Two writers are not members: a guest (a share link, by its own
 * door or through its conversation's agent) and the huddle's voice agent once a guest has been
 * in its room, because it cannot tell a member's voice from a guest's
 * (`server/voice-agent/guests.ts`). Their versions carry one of the marks below. The mark
 * bounds what the writer may write (`worker/component-store.ts`, canvas ADR-0021): not the
 * shared library, and not over a Component whose current version a member wrote. It does not
 * hide or hold the Component: a guest's Component renders and runs for members in the
 * sandbox like any other. A Better Auth id never contains a colon and is never the bare word,
 * so neither mark can collide with a person.
 *
 * The edge writes the mark; this module is only the vocabulary, shared so the edge, the bridge
 * and the pad read it the same way.
 */

const GUEST_PREFIX = 'guest:';

/** The voice agent's mark (ADR-0017), for a call it made with a guest in its room: the bridge
 *  writes it for a request that carries HUDDLE_GUEST_HEADER, so that header stays the one
 *  marking of such a call. One value: the worker does not say which guest. */
export const HUDDLE_AUTHOR = 'huddle';

/** A guest request that reached the bridge without the edge's mark. Still a guest. */
export const UNKNOWN_GUEST_AUTHOR = `${GUEST_PREFIX}unknown`;

const hex = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * The mark for one share link: `guest:<tag>`. The tag is a digest of the link id, never the
 * id itself, because the id IS the capability (`/share/<linkId>`) and an author is readable by
 * everyone who can read a Component's history, another link's guest included.
 */
export async function guestAuthor(linkId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`guest-author/v1:${linkId}`));
  return `${GUEST_PREFIX}${hex(digest).slice(0, 12)}`;
}

export const isGuestAuthor = (author: string | null | undefined): author is string => !!author && author.startsWith(GUEST_PREFIX);

/** True when the author is not a member: the test for who is bound by the store's rules for a
 *  guest. Null (unknown, or from before authors were recorded) is NOT outside: those are
 *  older Components, and a guest does not get to write over them. */
export const isOutsideAuthor = (author: string | null | undefined): author is string =>
  !!author && (author.startsWith(GUEST_PREFIX) || author === HUDDLE_AUTHOR);

/** Who wrote it, in words a member reads in a refusal. */
export function describeOutsideAuthor(author: string): string {
  if (author === HUDDLE_AUTHOR) return 'the voice agent, in a huddle a guest had joined';
  // Only a tag of the shape the edge mints is shown. Anything else in that column is not
  // something to put in front of a member, so it reads as a guest and nothing more.
  const tag = author.slice(GUEST_PREFIX.length);
  return author.startsWith(GUEST_PREFIX) && /^[0-9a-f]{12}$/.test(tag) ? `a guest (share link ${tag})` : 'a guest';
}
