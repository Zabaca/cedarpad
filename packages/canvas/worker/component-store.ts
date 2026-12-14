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
   *  Over a HELD Component (see `held`) it throws `HeldComponentError` unless the writer is
   *  itself a non-member (their write stays held). No other write takes a held Component,
   *  whoever it is by and whichever door it came through: a writer that has read the held
   *  text can write it back, and saving that under a member's name would be an approval
   *  nobody gave. The hold lifts by `approve`, or by `restore` of a version a member wrote. */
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
   *  Tier-agnostic like every other method here: the key it is given already names the tier. */
  restore(input: ComponentKey & { version: number; userId: string | null }): Promise<{ rev: number } | null>;
  /** The held state of a Component: the mark of the non-member who wrote the CURRENT version
   *  (`shared/guest-author.ts`) and that version's number. Null when the Component is absent
   *  or its current version is a member's. Non-null means held: not served to a member's
   *  browser as code, and not imported by the server. */
  held(key: ComponentKey): Promise<{ by: string; rev: number } | null>;
  /** What a member is shown before deciding: the text of a held Component at the version
   *  they are asked to approve (`rev`, the one their page was shown the placeholder for), and
   *  `base`, the newest earlier version that ran for members (written or approved by a member,
   *  or from before authors were marked), which is what approving would replace for them.
   *  Refused like an approval: `not_held`, or `changed` when the Component has moved on.
   *  Text only, for a person to read. Nothing here is for an agent (`shared/guest-author.ts`). */
  heldSource(
    input: ComponentKey & { rev: number },
  ): Promise<{ by: string; rev: number; source: string; base: { version: number; source: string } | null } | { refused: 'not_held' | 'changed' }>;
  /** A member takes ONE version of a held Component as their own: that version's source is
   *  put again, by them, so the history shows who wrote it and who let it run. The member
   *  names the version they were shown (`rev`), and only its source can become theirs: if the
   *  Component has changed since, nothing is written (`changed`), so an edit that landed
   *  after the member looked is never what they approved. `not_held` when there is nothing to
   *  approve (absent, or current version already a member's). */
  approve(input: ComponentKey & { rev: number; userId: string }): Promise<{ rev: number } | { refused: 'not_held' | 'changed' }>;
  /** Move a canvas's Component into the workspace shared library: ONE change of tier, so
   *  the Component is never in both libraries and never in neither. Refuses a held one: the
   *  shared library is imported by canvases its writer was never invited to. */
  promote(input: TierMove): Promise<{ rev: number }>;
  /** Copy a shared Component into a canvas's own library so that canvas can diverge from
   *  it deliberately. The shared source is untouched — this is a copy, not a move. */
  adopt(input: TierMove): Promise<{ rev: number }>;
}

/** The same message the filesystem module has always thrown, so the agent-facing tool
 *  error text does not change with the storage migration. */
export function assertComponentName(name: string): void {
  if (!COMPONENT_NAME_RE.test(name)) {
    throw new Error(`invalid component name "${name}" — use letters/digits/_/- and no extension`);
  }
}

/** A write over a held Component, which no write may make: the hold lifts by a member's
 *  approval or by restoring a version a member wrote. A refusal with a reason to read, not a
 *  store failure to retry. */
export class HeldComponentError extends Error {
  constructor(name: string, by: string) {
    super(
      `component "${name}" was written by ${describeOutsideAuthor(by)} and is waiting for a member's approval, so it cannot be changed or replaced here. A member approves it with the Approve button on its card on the canvas, or restore_component brings back a version a member wrote. Do not copy its source into another component.`,
    );
    this.name = 'HeldComponentError';
  }
}

export function componentStore(records: RecordStore): ComponentStore {
  return {
    write: async ({ source, userId, ...key }) => {
      assertComponentName(key.name);
      if (typeof source !== 'string' || source.trim().length === 0) throw new Error('source must be non-empty');
      if (utf8Bytes(source) > COMPONENT_SOURCE_MAX_BYTES) assertComponentSourceSize(source, (await records.get(key))?.source ?? null);
      if (!isOutsideAuthor(userId)) {
        const head = await records.head(key);
        if (head?.kind === 'component' && isOutsideAuthor(head.updatedBy)) throw new HeldComponentError(key.name, head.updatedBy);
      }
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
      // A `put`, deliberately: the same write every other author goes through, so it appends
      // a version, undeletes the Record, and is attributed to whoever asked for the restore
      // rather than to the author of the text being brought back. One exception: a version a
      // non-member wrote comes back as that non-member's (shared/guest-author.ts), whoever
      // asked. Bringing a text back is not approving it, so it is held like the original.
      const updatedBy = isOutsideAuthor(prior.createdBy) ? prior.createdBy : userId;
      const row = await records.put({ ...key, kind: 'component', source: prior.source, updatedBy });
      return { rev: row.rev };
    },
    held: async (key) => {
      assertComponentName(key.name);
      const row = await records.head(key);
      return row && row.kind === 'component' && isOutsideAuthor(row.updatedBy) ? { by: row.updatedBy, rev: row.rev } : null;
    },
    heldSource: async ({ rev, ...key }) => {
      assertComponentName(key.name);
      const row = await records.head(key);
      if (!row || row.kind !== 'component' || !isOutsideAuthor(row.updatedBy)) return { refused: 'not_held' };
      if (row.rev !== rev) return { refused: 'changed' };
      // Newest first. A version is never rewritten, so one that lands after the read above
      // changes nothing about the two looked for here.
      const versions = await records.listVersions(key);
      const shown = versions.find((v) => v.version === rev);
      if (!shown) return { refused: 'changed' };
      const base = versions.find((v) => v.version < rev && !isOutsideAuthor(v.createdBy)) ?? null;
      return { by: row.updatedBy, rev, source: shown.source, base: base && { version: base.version, source: base.source } };
    },
    approve: async ({ userId, rev, ...key }) => {
      assertComponentName(key.name);
      // An approver is a member. The edge passes a verified session's user id; a mark here
      // would be a held Component "approved" into still being held, or worse a caller error.
      if (isOutsideAuthor(userId)) throw new Error('only a member can approve a component');
      const row = await records.head(key);
      if (!row || row.kind !== 'component' || !isOutsideAuthor(row.updatedBy)) return { refused: 'not_held' };
      if (row.rev !== rev) return { refused: 'changed' };
      // The store changes the author only while the Record is still at `rev`, in one step
      // (`RecordStore.reattribute`): a write that lands between the read above and here is
      // not what the member was shown, so it is refused, never carried along.
      const taken = await records.reattribute(key, rev, userId);
      return taken ? { rev: taken.rev } : { refused: 'changed' };
    },
    promote: async ({ workspaceId, canvasId, name, userId }) => {
      assertComponentName(name);
      const own = { workspaceId, canvasId, name };
      const shared = { workspaceId, canvasId: null, name };
      const row = await records.get(own);
      if (!row) throw new Error(`component "${name}" is not in canvas "${canvasId}" to promote`);
      if (isOutsideAuthor(row.updatedBy)) {
        throw new Error(`component "${name}" was written by ${describeOutsideAuthor(row.updatedBy)} and no member has approved it yet; a member approves it on the canvas first`);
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
      const row = await records.put({ workspaceId, canvasId, name, kind: 'component', source, updatedBy: userId });
      return { rev: row.rev };
    },
  };
}
