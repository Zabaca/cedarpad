// Where a chat that kept no canvas lives. Such a chat (one from before chats kept theirs) has a
// conversation and no recorded canvas, so the only trace of its home is its card: a `chat` shape
// whose id (or attached `chatId`) is the chat's. A card is only a claim, since anyone who knows a
// chat's id can put one on a canvas they can open, so the home is decided here, once, for everyone
// who asks, and not per caller:
//
//   - every canvas of the workspace is read (the caller's visible ones and the ones hidden from it
//     alike), and a room that cannot be read leaves the home unknown;
//   - a card VOUCHED for by the chat's own history (its room also holds a shape the chat's recorded
//     turns say it made) beats one that is not: a forger cannot copy shapes out of a room they
//     cannot open, and a forged card beside the real one no longer holds the chat's other callers off;
//   - what is left must be exactly one canvas. Several that cannot be told apart, or none, is no home.
//
// The answer is kept for a while, found or not, so a request for a chat with no home costs no room
// reads after the first, and a bind that succeeds is kept with the chat (bridge.ts `rememberCanvas`)
// and never asks again.

import type { CanvasShape } from '../src/shapes.ts';

export interface ChatHomeDeps {
  /** A canvas's room, for the one read of its shapes. Rejects when the room cannot be read. */
  openRoom: (canvasId: string) => Promise<{ getState: () => { shapes: CanvasShape[] } }>;
  /** The shape ids the chat's own recorded history says it made; empty when there is none to read. */
  madeShapeIds: (chatId: string) => Promise<ReadonlySet<string>>;
  /** How long an answer stands before the rooms are read again. */
  ttlMs: number;
  now?: () => number;
}

const holdsCard = (shapes: CanvasShape[], chatId: string) =>
  shapes.some((s) => s.type === 'chat' && (s.id === chatId || s.chatId === chatId));

export function createChatHomeIndex(deps: ChatHomeDeps) {
  const now = deps.now ?? Date.now;
  const settled = new Map<string, { home: string | null; until: number }>();
  const reading = new Map<string, Promise<string | null>>();

  async function read(chatId: string, canvasIds: string[]): Promise<string | null> {
    const made = await deps.madeShapeIds(chatId).catch((): ReadonlySet<string> => new Set());
    const rooms = await Promise.all(
      canvasIds.map(async (id) => {
        try {
          return { id, shapes: (await deps.openRoom(id)).getState().shapes };
        } catch {
          return { id, shapes: null };
        }
      }),
    );
    // A room that cannot be read might hold the real card, so nothing can be said.
    if (rooms.some((r) => r.shapes === null)) return null;
    const holders = rooms.filter((r) => holdsCard(r.shapes as CanvasShape[], chatId));
    const vouched = holders.filter((r) => (r.shapes as CanvasShape[]).some((s) => s.type !== 'chat' && made.has(s.id)));
    const claimants = vouched.length > 0 ? vouched : holders;
    return claimants.length === 1 ? (claimants[0] as { id: string }).id : null;
  }

  return {
    /** The canvas this chat's card says it lives on, or null when there is none to trust. */
    async homeOf(chatId: string, canvasIds: string[]): Promise<string | null> {
      const kept = settled.get(chatId);
      if (kept && kept.until > now()) return kept.home;
      let pending = reading.get(chatId);
      if (!pending) {
        pending = read(chatId, canvasIds)
          .then((home) => {
            settled.set(chatId, { home, until: now() + deps.ttlMs });
            return home;
          })
          .finally(() => reading.delete(chatId));
        reading.set(chatId, pending);
      }
      return pending;
    },
  };
}

/** The ids of shapes a session's recorded turns say the chat made: the agent's create results read
 *  `Created N shape(s): note#shape:agent_<id>, ...`. Read as text, since the record is the SDK's own
 *  JSONL and only the ids matter. */
export function shapeIdsInHistory(jsonl: string): Set<string> {
  return new Set([...jsonl.matchAll(/#(shape:[A-Za-z0-9_-]+)/g)].map((m) => m[1] as string));
}
