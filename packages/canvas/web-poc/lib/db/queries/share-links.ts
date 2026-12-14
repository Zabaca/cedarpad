import { and, desc, eq, isNull, or } from "drizzle-orm";
import type { Database } from "../client.js";
import { type ShareLinkRow, shareLinks } from "../schema.js";

/**
 * Canvas share links (canvas ADR-0015, PRD #220). A link is a member-minted,
 * revocable capability for exactly one canvas. `getActiveShareLink` is what the
 * `/share/<id>` door AND the gate's per-request revocation recheck read — a
 * revoked or unknown id resolves to null, indistinguishable on purpose.
 */

export async function createShareLink(
  db: Database,
  input: {
    canvasId: string;
    workspaceId: string;
    createdBy: string;
    guestChat: boolean;
    guestHuddle?: boolean;
    /* #320. Omitted = the column defaults: interact on, both edits off. */
    guestInteract?: boolean;
    guestEdit?: boolean;
    guestEditSource?: boolean;
    shapeId?: string | null;
  },
): Promise<ShareLinkRow> {
  const rows = await db
    .insert(shareLinks)
    // Explicit ms timestamp: the column's SQL default (`unixepoch() * 1000`) is
    // second-resolution, which lets two same-second links tie in newest-first sort.
    .values({ id: `sl_${crypto.randomUUID()}`, createdAt: new Date(), ...input })
    .returning();
  return rows[0] as ShareLinkRow;
}

/** The link if it exists AND is not revoked; null otherwise. */
export async function getActiveShareLink(db: Database, id: string): Promise<ShareLinkRow | null> {
  const rows = await db
    .select()
    .from(shareLinks)
    .where(and(eq(shareLinks.id, id), isNull(shareLinks.revokedAt)));
  return rows[0] ?? null;
}

/** All links ever minted for a canvas, newest first (revoked ones included, tombstoned). */
export async function listShareLinks(db: Database, canvasId: string): Promise<ShareLinkRow[]> {
  return db
    .select()
    .from(shareLinks)
    .where(eq(shareLinks.canvasId, canvasId))
    .orderBy(desc(shareLinks.createdAt));
}

/**
 * Has this canvas ever had a link that lets a guest put text in front of an agent: one that
 * grants interact, edit, edit-source, chat or a huddle? Revoked links count. Revoking stops the
 * guest writing from then on and takes back nothing already written, so a canvas that once had
 * such a link is still one whose text a guest could have authored. A huddle counts too: the
 * voice agent in it writes notes from what a guest says (`huddleGuestMayWrite`, server/bridge.ts),
 * so a huddle-only link is a way for a guest's words to reach the canvas. Read from the columns,
 * not from `guestCapabilities`, because a component-scoped link's chat grant (denied at the door)
 * is still a grant on the row.
 */
export async function canvasIsExposed(db: Database, canvasId: string): Promise<boolean> {
  const rows = await db
    .select({ id: shareLinks.id })
    .from(shareLinks)
    .where(
      and(
        eq(shareLinks.canvasId, canvasId),
        or(eq(shareLinks.guestInteract, true), eq(shareLinks.guestEdit, true), eq(shareLinks.guestEditSource, true), eq(shareLinks.guestChat, true), eq(shareLinks.guestHuddle, true)),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** Tombstone a link. Idempotent: revoking twice keeps the first timestamp. */
export async function revokeShareLink(db: Database, id: string): Promise<void> {
  await db
    .update(shareLinks)
    .set({ revokedAt: new Date() })
    .where(and(eq(shareLinks.id, id), isNull(shareLinks.revokedAt)));
}
