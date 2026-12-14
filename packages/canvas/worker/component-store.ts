// Component policy over the Record port (ADR-0022). What a Component write MEANS — the
// name rule, the non-empty rule, which tier it lands in — lives here, above `RecordStore`
// and below the transport. It holds no SQL and no HTTP, so its rules are testable against
// the in-memory port with no database.
//
// This runs at the EDGE, deliberately: ADR-0022 says validation and tier rules are enforced
// on the side that owns the rows, never trusted from the container's payload.

import { assertComponentSourceSize, COMPONENT_NAME_RE, COMPONENT_SOURCE_MAX_BYTES, utf8Bytes } from '../shared/bridge-wire.ts';
import { describeOutsideAuthor, isOutsideAuthor } from '../shared/guest-author.ts';
import type { ComponentVersion } from '../shared/platform-rpc.ts';
import type { RecordKey, RecordStore } from './record-store.ts';

/** A Component's coordinates. `canvasId: null` is the workspace shared tier. */
export type ComponentKey = RecordKey;

/** Promote and adopt always name a real canvas — one end of the move is its own library. */
export type TierMove = { workspaceId: string; canvasId: string; name: string; userId: string | null };

export interface ComponentStore {
  /** Create or overwrite an own- or shared-tier Component. Throws on an invalid name or
   *  an empty source: a Component write that cannot be persisted must FAIL, never lie.
   *
   *  A writer that is not a member (a guest, or the voice agent once a guest is in its
   *  room: `shared/guest-author.ts`) writes only what no member has written, in its own
   *  canvas's library: over a Component whose current version a member wrote, and in the
   *  shared tier, it throws `GuestWriteRefused` (canvas ADR-0021). */
  write(input: ComponentKey & { source: string; userId: string | null }): Promise<{ rev: number }>;
  /** A Component's current source, or null when that tier holds none. */
  read(key: ComponentKey): Promise<string | null>;
  /** Every version of a Component, newest first; empty when it has none. Answers for a
   *  soft-deleted Component too — history is what a deletion must not be able to destroy.
   *  Deliberately WITHOUT the source: "what happened to this" must not cost every revision
   *  of the text, and a restore (#362) names a version rather than carrying one. */
  history(key: ComponentKey): Promise<ComponentVersion[]>;
  /** Make an earlier version current again, returning the NEW revision — or null when that
   *  Component has no such version. A FORWARD WRITE: the named source is put as the current
   *  one and a further version is appended, so nothing after it is erased and the restore is
   *  itself undoable. Reading the source happens HERE, on the side that owns the rows — the
   *  caller names a version, never a source, so a restore cannot be forged by composing one.
   *  Tier-agnostic like every other method here: the key it is given already names the tier.
   *  A restore is a write by whoever asked, so the rule on `write` applies to it. */
  restore(input: ComponentKey & { version: number; userId: string | null }): Promise<{ rev: number } | null>;
  /** Move a canvas's Component into the workspace shared library: ONE change of tier, so
   *  the Component is never in both libraries and never in neither. Refused for a
   *  non-member asking, and while the current version is a non-member's: the shared library
   *  is imported by canvases its writer was never invited to, so a member has to have written
   *  the Component first (any change of theirs does). */
  promote(input: TierMove): Promise<{ rev: number }>;
  /** Copy a shared Component into a canvas's own library so that canvas can diverge from
   *  it deliberately. The shared source is untouched: this is a copy, not a move. A copy
   *  over a Component a member wrote is a write, so the rule on `write` applies to it. */
  adopt(input: TierMove): Promise<{ rev: number }>;
}

/** The same message the filesystem module has always thrown, so the agent-facing tool
 *  error text does not change with the storage migration. */
export function assertComponentName(name: string): void {
  if (!COMPONENT_NAME_RE.test(name)) {
    throw new Error(`invalid component name "${name}" — use letters/digits/_/- and no extension`);
  }
}

/** A write by a non-member that no non-member may make (canvas ADR-0021): over what a member
 *  wrote, or into the workspace's shared library. A refusal with a reason to read and a way
 *  forward, not a store failure to retry. */
export class GuestWriteRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GuestWriteRefused';
  }
}

/** What a non-member's write may not do. Nothing for a member's write: a member may write over
 *  what a guest wrote, which makes it theirs. */
async function assertMayWrite(records: RecordStore, key: ComponentKey, userId: string | null): Promise<void> {
  if (!isOutsideAuthor(userId)) return;
  if (key.canvasId === null) {
    throw new GuestWriteRefused(`component "${key.name}" is in the workspace's shared library, which is imported by canvases a guest was never invited to, so a guest cannot write it`);
  }
  const head = await records.head(key);
  // A version with no author (from before authors were recorded) is a member's, as far as
  // anyone can tell: a guest writes over it no more than over one a member signed.
  if (head?.kind === 'component' && !isOutsideAuthor(head.updatedBy)) {
    throw new GuestWriteRefused(
      `component "${key.name}" was written by a member, so a guest cannot change or replace it. Write a component with another name instead (a copy of this one, changed), and place that.`,
    );
  }
}

export function componentStore(records: RecordStore): ComponentStore {
  return {
    write: async ({ source, userId, ...key }) => {
      assertComponentName(key.name);
      if (typeof source !== 'string' || source.trim().length === 0) throw new Error('source must be non-empty');
      if (utf8Bytes(source) > COMPONENT_SOURCE_MAX_BYTES) assertComponentSourceSize(source, (await records.get(key))?.source ?? null);
      await assertMayWrite(records, key, userId);
      const row = await records.put({ ...key, kind: 'component', source, updatedBy: userId });
      return { rev: row.rev };
    },
    read: async (key) => {
      assertComponentName(key.name);
      return (await records.get(key))?.source ?? null;
    },
    history: async (key) => {
      assertComponentName(key.name);
      return (await records.listVersions(key)).map(({ version, createdAt, createdBy }) => ({ version, createdAt, createdBy }));
    },
    restore: async ({ version, userId, ...key }) => {
      assertComponentName(key.name);
      const prior = await records.getVersion(key, version);
      if (!prior) return null;
      await assertMayWrite(records, key, userId);
      // A `put`, deliberately: the same write every other author goes through, so it appends
      // a version, undeletes the Record, and is attributed to whoever asked for the restore
      // rather than to the author of the text being brought back.
      const row = await records.put({ ...key, kind: 'component', source: prior.source, updatedBy: userId });
      return { rev: row.rev };
    },
    promote: async ({ workspaceId, canvasId, name, userId }) => {
      assertComponentName(name);
      if (isOutsideAuthor(userId)) throw new GuestWriteRefused(`a guest cannot promote "${name}": the shared library is imported by canvases a guest was never invited to`);
      const own = { workspaceId, canvasId, name };
      const shared = { workspaceId, canvasId: null, name };
      const row = await records.get(own);
      if (!row) throw new Error(`component "${name}" is not in canvas "${canvasId}" to promote`);
      if (isOutsideAuthor(row.updatedBy)) {
        throw new GuestWriteRefused(
          `component "${name}" was last written by ${describeOutsideAuthor(row.updatedBy)} and no member has changed it since, so it cannot go into the shared library, which every canvas of the workspace imports. Read it and change it first (any edit of a member's makes it theirs), then promote it.`,
        );
      }
      if (await records.get(shared)) throw new Error(`a shared component "${name}" already exists`);
      // The move is one operation on purpose (see `RecordStore.move`). The rev returned is
      // the one the store assigned, so "promoted" can only be said of a write that landed —
      // the reported incident was a promote that announced success it had not earned.
      return { rev: (await records.move(own, shared, userId)).rev };
    },
    adopt: async ({ workspaceId, canvasId, name, userId }) => {
      assertComponentName(name);
      const source = (await records.get({ workspaceId, canvasId: null, name }))?.source;
      if (source === undefined) throw new Error(`no shared component "${name}" to copy`);
      await assertMayWrite(records, { workspaceId, canvasId, name }, userId);
      const row = await records.put({ workspaceId, canvasId, name, kind: 'component', source, updatedBy: userId });
      return { rev: row.rev };
    },
  };
}
