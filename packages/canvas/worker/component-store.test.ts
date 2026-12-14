import { describe, expect, test } from 'bun:test';

import { COMPONENT_SOURCE_MAX_BYTES } from '../shared/bridge-wire.ts';
import { componentStore, GuestWriteRefused } from './component-store.ts';
import { memRecordStore, type RecordStore } from './record-store.ts';

// The Component policy layer: what a Component write MEANS, independent of where the rows
// live. Driven against the in-memory Record port, so none of this needs a database.

describe('ComponentStore: a source past the cap', () => {
  test('is refused, whoever writes it, and leaves no version', async () => {
    const records = memRecordStore();
    const store = componentStore(records);
    const key = { workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Huge' };
    const big = `export default () => null; // ${'x'.repeat(COMPONENT_SOURCE_MAX_BYTES)}`;
    await expect(store.write({ ...key, source: big, userId: 'u_1' })).rejects.toThrow(/too large/);
    await expect(store.write({ ...key, source: big, userId: 'guest:0123456789ab' })).rejects.toThrow(/too large/);
    expect(await store.read(key)).toBeNull();
  });
});

describe('ComponentStore: a Component already over the cap', () => {
  test('is let through by an edit that keeps or reduces its size, and refused when it grows', async () => {
    const records = memRecordStore();
    const store = componentStore(records);
    const key = { workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Old' };
    const over = `export default () => null; // ${'x'.repeat(COMPONENT_SOURCE_MAX_BYTES)}`;
    // As if saved before the cap: put straight into the records.
    await records.put({ ...key, kind: 'component', source: over, updatedBy: 'u_1' });
    await store.write({ ...key, source: over.replace('null', 'nul2'), userId: 'u_1' });
    await store.write({ ...key, source: over.slice(0, -10), userId: 'u_1' });
    await expect(store.write({ ...key, source: over + 'xxxxxxxx', userId: 'u_1' })).rejects.toThrow(/may keep or reduce its size but not grow it/);
    const kept = await store.read(key);
    expect(kept).toBe(over.slice(0, -10));
  });
});

describe('ComponentStore — an own-tier Component round-trips', () => {
  test('a written Component reads back with its source', async () => {
    const store = componentStore(memRecordStore());
    await store.write({ workspaceId: 'ws_a', canvasId: 'cv_1', name: 'KpiCard', source: 'export default () => null;', userId: 'u_1' });

    expect(await store.read({ workspaceId: 'ws_a', canvasId: 'cv_1', name: 'KpiCard' })).toBe('export default () => null;');
  });

  test('a Component this canvas never wrote reads back as null', async () => {
    const store = componentStore(memRecordStore());
    expect(await store.read({ workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Absent' })).toBeNull();
  });

  test('rewriting a Component keeps the earlier source in history', async () => {
    const records = memRecordStore();
    const store = componentStore(records);
    const key = { workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Card' };
    await store.write({ ...key, source: 'v1', userId: 'u_1' });
    const second = await store.write({ ...key, source: 'v2', userId: 'u_1' });

    expect(second.rev).toBe(2);
    expect((await records.listVersions(key)).map((v) => v.source)).toEqual(['v2', 'v1']);
  });
});

// History is only useful if it can be ASKED FOR. `listVersions` on the port is where the rows
// are; `history` is the answer to the question a workspace owner actually has — "who last
// changed this Component, and when" — which nothing in this product could answer before.
describe('ComponentStore — a Component can be asked for its history', () => {
  test('history lists every version newest first, each with its author and time', async () => {
    const store = componentStore(memRecordStore());
    const key = { workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Card' };
    await store.write({ ...key, source: 'v1', userId: 'u_1' });
    await store.write({ ...key, source: 'v2', userId: 'u_2' });

    const history = await store.history(key);
    expect(history.map((v) => v.version)).toEqual([2, 1]);
    expect(history.map((v) => v.createdBy)).toEqual(['u_2', 'u_1']);
    expect(history.every((v) => v.createdAt instanceof Date)).toBe(true);
  });

  test('a Component nobody ever wrote has an empty history, not an error', async () => {
    const store = componentStore(memRecordStore());
    expect(await store.history({ workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Absent' })).toEqual([]);
  });

  test('a deleted Component still has its history — a deletion must not destroy the record of it', async () => {
    // The whole promise of soft delete (ADR-0022 decision 9): deleting a canvas hides its
    // own tier, and the thing that makes that safe is that the history is still there to
    // restore from. A `history` that answered through the live row would break it silently.
    const records = memRecordStore();
    const store = componentStore(records);
    const key = { workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Card' };
    await store.write({ ...key, source: 'v1', userId: 'u_1' });
    await records.softDelete(key);

    expect(await store.read(key)).toBeNull();
    expect((await store.history(key)).map((v) => v.version)).toEqual([1]);
  });

  test('history refuses a traversing name for the same reason a write does', async () => {
    const store = componentStore(memRecordStore());
    await expect(store.history({ workspaceId: 'ws_a', canvasId: 'cv_1', name: '../../etc/passwd' })).rejects.toThrow(
      /invalid component name/,
    );
  });
});

describe('ComponentStore — the three tiers, and moving between them', () => {
  const WS = 'ws_a';
  const CV = 'cv_1';
  const own = (name: string) => ({ workspaceId: WS, canvasId: CV, name });
  const shared = (name: string) => ({ workspaceId: WS, canvasId: null, name });

  test('a shared Component is visible to every canvas in the workspace', async () => {
    const store = componentStore(memRecordStore());
    await store.write({ ...shared('Legend'), source: 'shared source', userId: 'u_1' });

    expect(await store.read(shared('Legend'))).toBe('shared source');
    // Two different canvases, one library: neither owns it, both can resolve it.
    expect(await store.read(own('Legend'))).toBeNull();
    expect(await store.read({ workspaceId: WS, canvasId: 'cv_2', name: 'Legend' })).toBeNull();
  });

  test('a canvas owning the same name shadows the shared Component rather than overwriting it', async () => {
    const store = componentStore(memRecordStore());
    await store.write({ ...shared('Legend'), source: 'shared source', userId: 'u_1' });
    await store.write({ ...own('Legend'), source: 'my source', userId: 'u_1' });

    expect(await store.read(own('Legend'))).toBe('my source');
    expect(await store.read(shared('Legend'))).toBe('shared source');
  });

  test('promote moves the Component to the shared library and leaves no own-tier copy', async () => {
    const store = componentStore(memRecordStore());
    await store.write({ ...own('Legend'), source: 'v1', userId: 'u_1' });

    const { rev } = await store.promote({ workspaceId: WS, canvasId: CV, name: 'Legend', userId: 'u_2' });

    expect(rev).toBe(2); // derived from the store's confirmed write, not from having tried
    expect(await store.read(shared('Legend'))).toBe('v1');
    expect(await store.read(own('Legend'))).toBeNull();
  });

  test('promote appends a version, attributed to whoever promoted it', async () => {
    const records = memRecordStore();
    const store = componentStore(records);
    await store.write({ ...own('Legend'), source: 'v1', userId: 'u_1' });
    await store.promote({ workspaceId: WS, canvasId: CV, name: 'Legend', userId: 'u_2' });

    expect((await records.listVersions(shared('Legend'))).map((v) => [v.version, v.createdBy])).toEqual([
      [2, 'u_2'],
      [1, 'u_1'],
    ]);
  });

  test('promote refuses a Component this canvas does not own', async () => {
    const store = componentStore(memRecordStore());
    await expect(store.promote({ workspaceId: WS, canvasId: CV, name: 'Ghost', userId: null })).rejects.toThrow(/not in canvas/);
  });

  test('promote refuses a name the shared library already holds', async () => {
    const store = componentStore(memRecordStore());
    await store.write({ ...shared('Legend'), source: 'theirs', userId: 'u_1' });
    await store.write({ ...own('Legend'), source: 'mine', userId: 'u_1' });

    await expect(store.promote({ workspaceId: WS, canvasId: CV, name: 'Legend', userId: null })).rejects.toThrow(/already exists/);
    expect(await store.read(shared('Legend'))).toBe('theirs');
  });

  // The reported incident, as a test. `promote_component` reported success while the shared
  // write never landed — and because promote REMOVES the own copy, resolution fell through to
  // the read-only platform tier, where a same-named component rendered with the wrong props.
  // A missing card is visible; a wrong card is not. So: never give up tier 1 until tier 2 is
  // durable, and never report success from having attempted a write.
  test('when the store refuses the move, the Component is still in the canvas that owns it', async () => {
    const records = memRecordStore();
    const failing: RecordStore = { ...records, move: async () => { throw new Error('the workspace store refused this write'); } };
    const store = componentStore(failing);
    await store.write({ ...own('MarkdownCard'), source: 'my markdown card', userId: 'u_1' });

    await expect(store.promote({ workspaceId: WS, canvasId: CV, name: 'MarkdownCard', userId: null })).rejects.toThrow(/refused/);
    expect(await store.read(own('MarkdownCard'))).toBe('my markdown card');
    expect(await store.read(shared('MarkdownCard'))).toBeNull();
  });

  test('adopt copies the shared Component into the canvas and leaves the shared one intact', async () => {
    const store = componentStore(memRecordStore());
    await store.write({ ...shared('Legend'), source: 'shared source', userId: 'u_1' });

    const { rev } = await store.adopt({ workspaceId: WS, canvasId: CV, name: 'Legend', userId: 'u_2' });

    expect(rev).toBe(1);
    expect(await store.read(own('Legend'))).toBe('shared source');
    expect(await store.read(shared('Legend'))).toBe('shared source');
  });

  test('adopting then editing diverges this canvas without touching the shared source', async () => {
    const store = componentStore(memRecordStore());
    await store.write({ ...shared('Legend'), source: 'shared source', userId: 'u_1' });
    await store.adopt({ workspaceId: WS, canvasId: CV, name: 'Legend', userId: 'u_1' });
    await store.write({ ...own('Legend'), source: 'diverged', userId: 'u_1' });

    expect(await store.read(own('Legend'))).toBe('diverged');
    expect(await store.read(shared('Legend'))).toBe('shared source');
  });

  test('adopt refuses a Component the shared library does not hold', async () => {
    const store = componentStore(memRecordStore());
    await expect(store.adopt({ workspaceId: WS, canvasId: CV, name: 'Ghost', userId: null })).rejects.toThrow(/no shared component/);
  });
});

// A restore is what turns history into RECOVERY (#362) — the operation that would have made
// 2026-07-29 a five-minute fix. It is a FORWARD WRITE, never a rewind: it reads the named
// version's source and puts it as the new current, appending a further version. Anything that
// truncated the versions after it would be the destructive-overwrite shape this whole ADR
// exists to remove — recovery becoming a second way to lose work.
describe('ComponentStore — a Component can be restored to an earlier version', () => {
  const key = { workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Card' };

  test('restoring an earlier version makes its source current WITHOUT erasing what came after', async () => {
    const store = componentStore(memRecordStore());
    await store.write({ ...key, source: 'v1', userId: 'u_1' });
    await store.write({ ...key, source: 'v2', userId: 'u_1' });

    const restored = await store.restore({ ...key, version: 1, userId: 'u_2' });

    expect(restored?.rev).toBe(3);
    expect(await store.read(key)).toBe('v1');
    // Three versions, not one: the bad edit is still ON the record, which is what makes the
    // restore itself undoable rather than a second irreversible act.
    expect((await store.history(key)).map((v) => v.version)).toEqual([3, 2, 1]);
  });

  test('a restore is itself reversible — the version it replaced is still there to go back to', async () => {
    const store = componentStore(memRecordStore());
    await store.write({ ...key, source: 'v1', userId: 'u_1' });
    await store.write({ ...key, source: 'v2', userId: 'u_1' });
    await store.restore({ ...key, version: 1, userId: 'u_1' });

    expect(await store.restore({ ...key, version: 2, userId: 'u_1' })).toEqual({ rev: 4 });
    expect(await store.read(key)).toBe('v2');
  });

  test('the restore is attributed to whoever performed it, not to the original author', async () => {
    // The new version is a new event with a new actor: "u_2 put the old text back" is the
    // fact worth keeping. Copying u_1 forward would make the history claim u_1 acted today.
    const store = componentStore(memRecordStore());
    await store.write({ ...key, source: 'v1', userId: 'u_1' });
    await store.restore({ ...key, version: 1, userId: 'u_2' });

    expect((await store.history(key)).map((v) => v.createdBy)).toEqual(['u_2', 'u_1']);
  });

  test('restoring a soft-deleted Component brings it back into the tier', async () => {
    // Reachable because history SURVIVES a soft delete: deleting a canvas hides its own tier
    // and the versions are still there. Restore is a `put`, and a put undeletes — so recovery
    // after a delete is the same one operation, not a second "undelete" verb to discover.
    const records = memRecordStore();
    const store = componentStore(records);
    await store.write({ ...key, source: 'v1', userId: 'u_1' });
    await records.softDelete(key);
    expect(await store.read(key)).toBeNull();

    await store.restore({ ...key, version: 1, userId: 'u_1' });

    expect(await store.read(key)).toBe('v1');
    expect((await records.list({ workspaceId: key.workspaceId, canvasId: key.canvasId })).map((r) => r.name)).toEqual(['Card']);
  });

  test('a version that does not exist is null, and nothing is written', async () => {
    // Not a silent no-op that reports success, and not an exception the caller has to
    // pattern-match: absent is an ANSWER here, exactly as it is for a read.
    const store = componentStore(memRecordStore());
    await store.write({ ...key, source: 'v1', userId: 'u_1' });

    expect(await store.restore({ ...key, version: 7, userId: 'u_1' })).toBeNull();
    expect(await store.read(key)).toBe('v1');
    expect((await store.history(key)).map((v) => v.version)).toEqual([1]);
  });

  test('a version number belonging to a DIFFERENT Component does not restore this one', async () => {
    const store = componentStore(memRecordStore());
    await store.write({ workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Other', source: 'other v1', userId: 'u_1' });

    expect(await store.restore({ ...key, version: 1, userId: 'u_1' })).toBeNull();
    expect(await store.read(key)).toBeNull();
  });

  test('the shared tier restores the same way — the key it is given already names the tier', async () => {
    const store = componentStore(memRecordStore());
    const sharedKey = { workspaceId: 'ws_a', canvasId: null, name: 'Legend' };
    await store.write({ ...sharedKey, source: 'shared v1', userId: 'u_1' });
    await store.write({ ...sharedKey, source: 'shared v2', userId: 'u_1' });

    expect(await store.restore({ ...sharedKey, version: 1, userId: 'u_2' })).toEqual({ rev: 3 });
    expect(await store.read(sharedKey)).toBe('shared v1');
    // …and no own-tier Record was conjured: same name, different tier, different Record.
    expect(await store.read({ workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Legend' })).toBeNull();
  });

  test('restore refuses a traversing name for the same reason a write does', async () => {
    const store = componentStore(memRecordStore());
    await expect(store.restore({ ...key, name: '../../etc/passwd', version: 1, userId: null })).rejects.toThrow(
      /invalid component name/,
    );
  });
});

describe('ComponentStore — the edge validates, it does not trust the caller', () => {
  // The container names the Component; the edge decides whether that name is a Component
  // at all. A traversing name is how a "write" becomes a write to somewhere else.
  test.each([['../../etc/passwd'], ['a/b'], ['Card.tsx'], [''], ['1Card']])('rejects the name %p', async (name) => {
    const store = componentStore(memRecordStore());
    await expect(store.write({ workspaceId: 'ws_a', canvasId: 'cv_1', name, source: 'x', userId: null })).rejects.toThrow(/invalid component name/);
  });

  test('rejects an empty source rather than storing a blank Component', async () => {
    const store = componentStore(memRecordStore());
    await expect(
      store.write({ workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Card', source: '   \n', userId: null }),
    ).rejects.toThrow(/non-empty/);
  });

  test('a rejected write stores nothing', async () => {
    const records = memRecordStore();
    const store = componentStore(records);
    await expect(store.write({ workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Card', source: '', userId: null })).rejects.toThrow();
    expect(await records.get({ workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Card' })).toBeNull();
  });
});

// What is left of the hold on a guest's Component (canvas ADR-0021): a Component runs for
// members like any other, and a non-member's write is bounded by who wrote the current version
// and which tier it is in. The author marks are the vocabulary (`shared/guest-author.ts`).
describe('ComponentStore: what a non-member may write', () => {
  const GUEST = 'guest:0123456789ab';
  const OTHER_GUEST = 'guest:ba9876543210';
  const own = { workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Card' };
  const shared = { workspaceId: 'ws_a', canvasId: null, name: 'Card' };

  test("a guest does not write over a member's Component, and nothing changes", async () => {
    const records = memRecordStore();
    const store = componentStore(records);
    await store.write({ ...own, source: 'v1', userId: 'u_1' });
    await expect(store.write({ ...own, source: 'taken', userId: GUEST })).rejects.toBeInstanceOf(GuestWriteRefused);
    await expect(store.write({ ...own, source: 'taken', userId: 'huddle' })).rejects.toBeInstanceOf(GuestWriteRefused);
    expect(await store.read(own)).toBe('v1');
    expect(await records.listVersions(own)).toHaveLength(1);
  });

  test('a version from before authors were recorded counts as a member\'s', async () => {
    const records = memRecordStore();
    const store = componentStore(records);
    await records.put({ ...own, kind: 'component', source: 'old', updatedBy: null });
    await expect(store.write({ ...own, source: 'taken', userId: GUEST })).rejects.toBeInstanceOf(GuestWriteRefused);
    expect(await store.read(own)).toBe('old');
  });

  test("a guest writes a new Component, and its own, including another guest's or the voice agent's", async () => {
    const store = componentStore(memRecordStore());
    await store.write({ ...own, source: 'v1', userId: GUEST });
    await store.write({ ...own, source: 'v2', userId: GUEST });
    await store.write({ ...own, source: 'v3', userId: OTHER_GUEST });
    await store.write({ ...own, source: 'v4', userId: 'huddle' });
    expect(await store.read(own)).toBe('v4');
  });

  test('a member writes over a guest\'s, which makes it theirs: the guest is then out again', async () => {
    const records = memRecordStore();
    const store = componentStore(records);
    await store.write({ ...own, source: 'v1', userId: GUEST });
    await store.write({ ...own, source: 'v2', userId: 'u_1' });
    expect((await records.get(own))?.updatedBy).toBe('u_1');
    await expect(store.write({ ...own, source: 'v3', userId: GUEST })).rejects.toBeInstanceOf(GuestWriteRefused);
  });

  test('a member writes over one with no author at all, as before', async () => {
    const store = componentStore(memRecordStore());
    await store.write({ ...own, source: 'v1', userId: null });
    await store.write({ ...own, source: 'v2', userId: 'u_1' });
    expect(await store.read(own)).toBe('v2');
  });

  test('a deleted member Component does not protect its name', async () => {
    const records = memRecordStore();
    const store = componentStore(records);
    await store.write({ ...own, source: 'v1', userId: 'u_1' });
    await records.softDelete(own);
    await store.write({ ...own, source: 'v2', userId: GUEST });
    expect(await store.read(own)).toBe('v2');
  });

  test('another canvas\'s Component of the same name is another Component', async () => {
    const store = componentStore(memRecordStore());
    await store.write({ ...own, canvasId: 'cv_2', source: 'v1', userId: 'u_1' });
    await store.write({ ...own, source: 'v1', userId: GUEST });
    expect(await store.read(own)).toBe('v1');
  });

  test('the shared library is not a guest\'s to write, new name or not, and is a member\'s', async () => {
    const store = componentStore(memRecordStore());
    await expect(store.write({ ...shared, source: 'v1', userId: GUEST })).rejects.toBeInstanceOf(GuestWriteRefused);
    await expect(store.write({ ...shared, source: 'v1', userId: 'huddle' })).rejects.toBeInstanceOf(GuestWriteRefused);
    expect(await store.read(shared)).toBeNull();
    await store.write({ ...shared, source: 'v1', userId: 'u_1' });
    expect(await store.read(shared)).toBe('v1');
  });

  test('a restore is a write by whoever asked: refused for a guest over a member\'s; a version a guest wrote comes back the guest\'s, whoever asks', async () => {
    const records = memRecordStore();
    const store = componentStore(records);
    await store.write({ ...own, source: 'by guest', userId: GUEST });
    await store.write({ ...own, source: 'by member', userId: 'u_1' });
    await expect(store.restore({ ...own, version: 1, userId: GUEST })).rejects.toBeInstanceOf(GuestWriteRefused);
    expect(await store.read(own)).toBe('by member');
    // A member bringing a guest's text back is not taking it over: it is still the guest's, so
    // it cannot be promoted on the strength of the restore, and a member's own version is theirs.
    expect(await store.restore({ ...own, version: 1, userId: 'u_1' })).toEqual({ rev: 3 });
    expect((await records.get(own))?.updatedBy).toBe(GUEST);
    await expect(store.promote({ workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Card', userId: 'u_1' })).rejects.toThrow(/no member has changed it since/);
    expect(await store.restore({ ...own, version: 2, userId: 'u_1' })).toEqual({ rev: 4 });
    expect((await records.get(own))?.updatedBy).toBe('u_1');
    // An absent version is still an answer, not a refusal, whoever asks.
    expect(await store.restore({ ...own, version: 9, userId: GUEST })).toBeNull();
  });

  test("a version a guest wrote is not restored into the shared library by anyone; a member's version is", async () => {
    const records = memRecordStore();
    const store = componentStore(records);
    const sharedKey = { workspaceId: 'ws_a', canvasId: null, name: 'Legend' };
    // Shared history that holds a guest's version (a canvas's component that a member changed
    // and promoted): written straight to the store, since no guest writes the shared tier.
    await records.put({ ...sharedKey, kind: 'component', source: 'by guest', updatedBy: GUEST });
    await store.write({ ...sharedKey, source: 'by member', userId: 'u_1' });
    await expect(store.restore({ ...sharedKey, version: 1, userId: 'u_1' })).rejects.toBeInstanceOf(GuestWriteRefused);
    expect(await store.read(sharedKey)).toBe('by member');
    expect(await store.restore({ ...sharedKey, version: 2, userId: 'u_1' })).toEqual({ rev: 3 });
    expect((await records.get(sharedKey))?.updatedBy).toBe('u_1');
  });

  // A check and then a write are two steps; the write is made only if nothing changed in
  // between, so a member's write that lands there is not replaced by a guest's.
  describe('a guest write that a member write outruns', () => {
    /** A store whose `head` lets one write land after it answers: the member's, in the gap. */
    function racing(onHead: (inner: RecordStore) => Promise<void>) {
      const inner = memRecordStore();
      let armed = false;
      const records: RecordStore = {
        ...inner,
        head: async (key) => {
          const head = await inner.head(key);
          if (armed) {
            armed = false;
            await onHead(inner);
          }
          return head;
        },
      };
      return { inner, store: componentStore(records), arm: () => void (armed = true) };
    }

    test('over a guest-written Component: the guest is refused, and the member\'s text stays', async () => {
      const { inner, store, arm } = racing(async (i) => {
        await i.put({ ...own, kind: 'component', source: 'member text', updatedBy: 'u_1' });
      });
      await store.write({ ...own, source: 'v1', userId: GUEST });
      arm();
      await expect(store.write({ ...own, source: 'guest, late', userId: GUEST })).rejects.toThrow(/written by a member/);
      expect((await inner.get(own))?.source).toBe('member text');
      expect((await inner.get(own))?.updatedBy).toBe('u_1');
    });

    test('into a name nobody had: the member\'s new Component is not replaced', async () => {
      const { inner, store, arm } = racing(async (i) => {
        await i.put({ ...own, kind: 'component', source: 'member text', updatedBy: 'u_1' });
      });
      arm();
      await expect(store.write({ ...own, source: 'guest, late', userId: GUEST })).rejects.toThrow(/written by a member/);
      expect((await inner.get(own))?.source).toBe('member text');
    });

    test('a restore is outrun the same way', async () => {
      const { inner, store, arm } = racing(async (i) => {
        await i.put({ ...own, kind: 'component', source: 'member text', updatedBy: 'u_1' });
      });
      await inner.put({ ...own, kind: 'component', source: 'v1', updatedBy: GUEST });
      arm();
      await expect(store.restore({ ...own, version: 1, userId: GUEST })).rejects.toThrow(/written by a member/);
      expect((await inner.get(own))?.source).toBe('member text');
    });

    test('a promote moves the version it judged: a guest write in between is not promoted as a member\'s', async () => {
      const move = { workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Card' };
      const inner = memRecordStore();
      await inner.put({ ...own, kind: 'component', source: 'member text', updatedBy: 'u_1' });
      let raced = false;
      const records: RecordStore = {
        ...inner,
        get: async (key) => {
          const row = await inner.get(key);
          if (!raced && key.canvasId === 'cv_1') {
            raced = true;
            await inner.put({ ...own, kind: 'component', source: 'guest, between', updatedBy: GUEST });
          }
          return row;
        },
      };
      await expect(componentStore(records).promote({ ...move, userId: 'u_1' })).rejects.toBeInstanceOf(GuestWriteRefused);
      expect(await inner.get(shared)).toBeNull();
      expect((await inner.get(own))?.updatedBy).toBe(GUEST);
    });
  });

  test('adopt copies the shared Component into the canvas as a write: refused for a guest over a member\'s own copy', async () => {
    const store = componentStore(memRecordStore());
    await store.write({ ...shared, source: 'shared', userId: 'u_1' });
    await store.write({ ...own, source: 'mine', userId: 'u_1' });
    const move = { workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Card' };
    await expect(store.adopt({ ...move, userId: GUEST })).rejects.toBeInstanceOf(GuestWriteRefused);
    expect(await store.read(own)).toBe('mine');
    await store.adopt({ ...move, userId: 'u_1' });
    expect(await store.read(own)).toBe('shared');
  });

  describe('promotion to the shared library', () => {
    const move = { workspaceId: 'ws_a', canvasId: 'cv_1', name: 'Card' };

    test('a guest cannot promote, not even its own Component', async () => {
      const store = componentStore(memRecordStore());
      await store.write({ ...own, source: 'v1', userId: GUEST });
      await expect(store.promote({ ...move, userId: GUEST })).rejects.toBeInstanceOf(GuestWriteRefused);
      await expect(store.promote({ ...move, userId: 'huddle' })).rejects.toBeInstanceOf(GuestWriteRefused);
      expect(await store.read(shared)).toBeNull();
      expect(await store.read(own)).toBe('v1');
    });

    test("a guest cannot promote a member's Component either: the asker is checked, not only the text", async () => {
      const store = componentStore(memRecordStore());
      await store.write({ ...own, source: 'v1', userId: 'u_1' });
      await expect(store.promote({ ...move, userId: GUEST })).rejects.toThrow(/a guest cannot promote/);
      await expect(store.promote({ ...move, userId: 'huddle' })).rejects.toThrow(/a guest cannot promote/);
      expect(await store.read(shared)).toBeNull();
      expect(await store.read(own)).toBe('v1');
    });

    test("a member cannot promote what a guest wrote until a member has changed it; then it moves", async () => {
      const store = componentStore(memRecordStore());
      await store.write({ ...own, source: 'v1', userId: GUEST });
      await expect(store.promote({ ...move, userId: 'u_1' })).rejects.toThrow(/no member has changed it since/);
      expect(await store.read(shared)).toBeNull();
      await store.write({ ...own, source: 'v2', userId: 'u_1' });
      await store.promote({ ...move, userId: 'u_1' });
      expect(await store.read(shared)).toBe('v2');
      expect(await store.read(own)).toBeNull();
    });
  });
});
