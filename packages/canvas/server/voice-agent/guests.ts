// Whether a guest is, or has been, in this huddle.
//
// The voice agent acts on what it hears, and it cannot tell a member's voice from a guest's.
// Its tools reach the bridge from inside the container, where a call carries none of the
// edge's guest stamps, so the bridge would take every one of them for a member's. A guest on a
// `guestHuddle` link could then ask Cedar aloud to overwrite a shared component.
//
// So the worker watches who is in the room. A participant's identity comes from the room token
// the EDGE minted (a guest's is HUDDLE_GUEST_IDENTITY_PREFIX and the link id, worker/huddle.ts)
// and cannot be chosen by the participant. Once one guest has been seen, every bridge call the
// worker makes is marked (HUDDLE_GUEST_HEADER) for the rest of its life, and the bridge holds a
// marked call to what a guest's chat turn may do. It stays marked after the guest leaves: what
// they asked for may still be on its way.

import { CANVAS_ID_HEADER, HUDDLE_GUEST_HEADER, HUDDLE_GUEST_IDENTITY_PREFIX } from '../../shared/bridge-wire.ts';

export type GuestWatch = { readonly seen: boolean };

/** `present`: who is in the room now. `onJoin`: subscribe to who joins after. */
export function watchHuddleGuests(present: Iterable<string>, onJoin: (cb: (identity: string) => void) => void): GuestWatch {
  let seen = false;
  const note = (identity: string) => {
    if (identity.startsWith(HUDDLE_GUEST_IDENTITY_PREFIX)) seen = true;
  };
  for (const identity of present) note(identity);
  onJoin(note);
  return {
    get seen() {
      return seen;
    },
  };
}

/** The headers of one bridge call by the huddle's agent worker. */
export function huddleBridgeHeaders(canvasId: string, guests: GuestWatch): Record<string, string> {
  return {
    [CANVAS_ID_HEADER]: canvasId,
    'content-type': 'application/json',
    ...(guests.seen ? { [HUDDLE_GUEST_HEADER]: '1' } : {}),
  };
}
