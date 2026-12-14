// A Component a guest wrote does not reach a member's browser as code (canvas ADR-0015: a
// guest is invited to one canvas, and the pad that imports a Component carries the member's
// whole session). These pin the edge's half: which requests are answered with the stand-in,
// what the stand-in is, and what lifts the hold.

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createClient } from '@libsql/client';
import { makeDb } from '../web-poc/lib/db/index.ts';
import * as canvasRegistry from '../web-poc/lib/db/queries/canvases.ts';
import { addWorkspaceMember, createWorkspace } from '../web-poc/lib/db/queries/workspaces.ts';
import { user } from '../web-poc/lib/db/schema.ts';
import { HELD_COMPONENT_HEADER } from '../shared/component-module-paths.ts';
import { HUDDLE_AUTHOR } from '../shared/guest-author.ts';
import { PlatformRpcRequest } from '../shared/platform-rpc.ts';
import { HeldComponentError, componentStore } from './component-store.ts';
import {
  handleComponentApprove,
  handleHeldSource,
  heldModuleSource,
  parseApprovePath,
  parseHeldSourcePath,
  parseOwnComponentPath,
  serveHeldComponent,
} from './held-components.ts';
import { d1RecordStore, memRecordStore, type RecordStore } from './record-store.ts';

const WS = 'ws_1';
const CV = 'cv_1';
const GUEST = 'guest:0123456789ab';
const GUEST_SOURCE = 'export default function Card() { return "written by a guest" }\n';
const LATER_GUEST_SOURCE = 'export default function Card() { return "a later guest edit" }\n';
const MEMBER_SOURCE = 'export default function Card() { return "written by a member" }\n';
const url = (module = 'Card') => `/src/canvas-${CV}/components/${module}.tsx`;

async function setup(author: string | null = GUEST) {
  const records = memRecordStore();
  const store = componentStore(records);
  await store.write({ workspaceId: WS, canvasId: CV, name: 'Card', source: GUEST_SOURCE, userId: author });
  return { records, store, serve: (pathname: string, workspaceId = WS) => serveHeldComponent(() => records, workspaceId, pathname) };
}

describe("a member's request for a Component a guest wrote", () => {
  test('is answered with a stand-in module that carries none of the source', async () => {
    const { serve } = await setup();
    const res = await serve(url());
    expect(res).not.toBeNull();
    expect(res!.headers.get('content-type')).toContain('text/javascript');
    expect(res!.headers.get('cache-control')).toBe('no-store');
    const body = await res!.text();
    expect(res!.headers.get('x-content-type-options')).toBe('nosniff');
    expect(body).toBe(heldModuleSource({ canvasId: CV, module: 'Card', by: GUEST, rev: 1 }));
    expect(body).toContain("from '/src/held-component.tsx'");
    expect(body).not.toContain('written by a guest');
  });

  // The page, not the card's frame, shows the placeholder, so the stand-in says what it is in a
  // header the page's module fetcher reads (`src/component-frame/module-fetch.ts`). The value is
  // data: URL-encoded JSON, ASCII whatever the author column holds, and it round-trips.
  test('is marked in a header with who held it and at which version, in a form no author text can break', async () => {
    for (const by of [GUEST, 'guest:"}\n <img src=x>é']) {
      const { serve } = await setup(by);
      const res = await serve(url());
      const header = res!.headers.get(HELD_COMPONENT_HEADER);
      expect(header).not.toBeNull();
      expect(header).toMatch(/^[\x21-\x7e]*$/);
      expect(JSON.parse(decodeURIComponent(header as string))).toEqual({ module: 'Card', canvasId: CV, by, rev: 1 });
    }
  });

  test('a Component that is not held carries no mark', async () => {
    const { serve } = await setup(null);
    expect(await serve(url())).toBeNull();
  });

  // The stand-in is the one thing a member's browser runs for a held Component, and the
  // author column is the one value in it that did not come from the edge's own parsing. So
  // it goes in as data: a JSON literal, nothing of it a statement, and no `<` in the text.
  test('whatever the author column holds, the stand-in is one call with one JSON literal', async () => {
    const by = 'guest:"});globalThis.ran=1;({"x":"</script><img src=x onerror=1>\u2028';
    const { serve } = await setup(by);
    const body = await (await serve(url()))!.text();
    expect(body).not.toContain('<');
    const lines = body.trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("import { heldStub } from '/src/held-component.tsx';");
    const literal = /^export default heldStub\((.*)\);$/.exec(lines[1] as string)?.[1] as string;
    expect(JSON.parse(literal)).toEqual({ module: 'Card', canvasId: CV, by, rev: 1 });
    // Run it as the module it is, with a recording heldStub: one call, and nothing else ran.
    const calls: unknown[] = [];
    const scope = { ran: 0 };
    new Function('heldStub', 'globalThis', lines[1]!.replace('export default ', ''))((info: unknown) => calls.push(info), scope);
    expect(calls).toEqual([{ module: 'Card', canvasId: CV, by, rev: 1 }]);
    expect(scope.ran).toBe(0);
  });

  test('the voice agent is held the same way: anyone in a huddle can ask it for a component', async () => {
    const { serve } = await setup(HUDDLE_AUTHOR);
    expect(await serve(url())).not.toBeNull();
  });

  test('a Component a member wrote, or one with no recorded author, goes to the container as before', async () => {
    for (const author of ['u_ada', null]) {
      const { serve } = await setup(author);
      expect(await serve(url())).toBeNull();
    }
  });

  test('only that Component, on that canvas, in that workspace', async () => {
    const { serve } = await setup();
    expect(await serve(url('Other'))).toBeNull();
    expect(await serve('/src/canvas-cv_2/components/Card.tsx')).toBeNull();
    expect(await serve(url(), 'ws_2')).toBeNull();
    expect(await serve('/shared/components/Card.tsx')).toBeNull();
    expect(await serve('/src/canvas-components/Card.tsx')).toBeNull();
    expect(await serve('/src/App.tsx')).toBeNull();
  });

  // The dev server accepts more than one spelling of a file's path. None of them may be a way
  // to the code: a path that could name the module is judged as naming it.
  test.each([
    [`/src/canvas-${CV}/components/Card.tsx`],
    [`/src/canvas-${CV}/components/Card`],
    [`/src/canvas-${CV}/components/Card.jsx`],
    [`/src/canvas-${CV}/components/Car%64.tsx`],
    [`/src//canvas-${CV}//components//Card.tsx`],
    [`/@fs/app/agent-canvas/packages/canvas/src/canvas-${CV}/components/Card.tsx`],
    [`/src/canvas-${CV}%2Fcomponents%2FCard.tsx`],
    [`/src/canvas-${CV}/components/Card.tsx.json`],
    [`/src/canvas-${CV}/components/Card.json.tsx`],
  ])('%s is held too', async (pathname) => {
    const { serve } = await setup();
    expect(await serve(pathname)).not.toBeNull();
  });

  // A data file is data: its own name is not the Component beside it, and asking for it
  // costs no lookup at all (nor does any path that is not a canvas's own component file).
  test('a data file named like a held Component is not answered with the stand-in, and no path but an own component costs a read', async () => {
    const { serve } = await setup();
    for (const name of ['Card.json', 'Card.csv', 'Card.txt', 'Card.md']) expect(await serve(`/src/canvas-${CV}/components/${name}`)).toBeNull();
    const never = () => {
      throw new Error('the store was asked');
    };
    for (const pathname of [
      `/src/canvas-${CV}/components/Card.json`,
      '/shared/components/Card.tsx',
      '/src/canvas-components/Card.tsx',
      '/src/App.tsx',
      '/node_modules/.vite/deps/react.js',
      '/api/components',
    ]) {
      expect(await serveHeldComponent(never as never, WS, pathname)).toBeNull();
    }
  });

  test('a store that cannot answer is an error, never a pass', async () => {
    const failing = () => {
      throw new Error('d1 unavailable');
    };
    await expect(serveHeldComponent(failing as never, WS, url())).rejects.toThrow('d1 unavailable');
  });
});

describe('what lifts the hold', () => {
  test("a member's approval: the same source, now by the member, with the guest's version still in the history", async () => {
    const { store, serve } = await setup();
    const key = { workspaceId: WS, canvasId: CV, name: 'Card' };
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 1 });
    const approved = await store.approve({ ...key, rev: 1, userId: 'u_ada' });
    expect(approved).toEqual({ rev: 2 });
    expect(await store.held(key)).toBeNull();
    expect(await store.read(key)).toBe(GUEST_SOURCE);
    expect((await store.history(key)).map((v) => v.createdBy)).toEqual(['u_ada', GUEST]);
    expect(await serve(url())).toBeNull();
  });

  test('approving what is not held writes nothing', async () => {
    const { store } = await setup('u_ada');
    const key = { workspaceId: WS, canvasId: CV, name: 'Card' };
    expect(await store.approve({ ...key, rev: 1, userId: 'u_kim' })).toEqual({ refused: 'not_held' });
    expect(await store.approve({ ...key, name: 'Absent', rev: 1, userId: 'u_kim' })).toEqual({ refused: 'not_held' });
    expect(await store.history(key)).toHaveLength(1);
  });

  // An approval is of ONE version: the one the member's page was shown the placeholder for.
  test('an approval names the version it is for: a guest edit since then is not approved by it', async () => {
    const { store, serve } = await setup();
    const key = { workspaceId: WS, canvasId: CV, name: 'Card' };
    await store.write({ ...key, source: LATER_GUEST_SOURCE, userId: GUEST });
    expect(await store.approve({ ...key, rev: 1, userId: 'u_ada' })).toEqual({ refused: 'changed' });
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 2 });
    expect((await store.history(key)).map((v) => v.createdBy)).toEqual([GUEST, GUEST]);
    expect(await serve(url())).not.toBeNull();
  });

  test('a guest edit that lands while the approval is being made is not carried along', async () => {
    const records = memRecordStore();
    // The guest's write lands after the approval has read the Record and before it changes it.
    const racing: RecordStore = {
      ...records,
      head: async (k) => {
        const row = await records.head(k);
        await records.put({ ...k, kind: 'component', source: LATER_GUEST_SOURCE, updatedBy: GUEST });
        return row;
      },
    };
    const key = { workspaceId: WS, canvasId: CV, name: 'Card' };
    await componentStore(records).write({ ...key, source: GUEST_SOURCE, userId: GUEST });
    expect(await componentStore(racing).approve({ ...key, rev: 1, userId: 'u_ada' })).toEqual({ refused: 'changed' });
    expect(await componentStore(records).held(key)).toEqual({ by: GUEST, rev: 2 });
    expect(await componentStore(records).read(key)).toBe(LATER_GUEST_SOURCE);
  });

  test('a guest edit after an approval is held again, and the approval does not cover it', async () => {
    const { store, serve } = await setup();
    const key = { workspaceId: WS, canvasId: CV, name: 'Card' };
    expect(await store.approve({ ...key, rev: 1, userId: 'u_ada' })).toEqual({ rev: 2 });
    expect(await serve(url())).toBeNull();
    await store.write({ ...key, source: LATER_GUEST_SOURCE, userId: GUEST });
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 3 });
    const stub = await (await serve(url()))!.text();
    expect(stub).toContain('"rev":3');
    expect(stub).not.toContain('later');
    // Approving again with the version already approved does nothing.
    expect(await store.approve({ ...key, rev: 2, userId: 'u_ada' })).toEqual({ refused: 'changed' });
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 3 });
  });

  test('only a member approves: a guest or huddle mark as the approver is refused and writes nothing', async () => {
    const { store } = await setup();
    const key = { workspaceId: WS, canvasId: CV, name: 'Card' };
    for (const approver of [GUEST, 'guest:unknown', HUDDLE_AUTHOR]) {
      await expect(store.approve({ ...key, rev: 1, userId: approver })).rejects.toThrow('only a member can approve');
    }
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 1 });
    expect(await store.history(key)).toHaveLength(1);
  });

  // A writer that has read the guest's text can write it back, so no write takes a held
  // Component unless it is the guest's side writing again: not a member's turn, a member's
  // outside agent, a member's own request, or a writer with no author at all. Nothing is
  // written, and the reason says what a person can do.
  test("no write takes it: with a member's id or with no author at all", async () => {
    const { store, serve } = await setup();
    const key = { workspaceId: WS, canvasId: CV, name: 'Card' };
    for (const userId of ['u_ada', null]) {
      const refused = store.write({ ...key, source: GUEST_SOURCE.replace('written by a guest', 'tweaked'), userId });
      await expect(refused).rejects.toBeInstanceOf(HeldComponentError);
      await expect(refused).rejects.toThrow(/Approve button/);
      await expect(refused).rejects.not.toThrow(/write_component/);
    }
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 1 });
    expect(await store.history(key)).toHaveLength(1);
    expect(await serve(url())).not.toBeNull();
  });

  // The contract carries no way to say "this one is allowed": a field that claims so is not
  // part of a write, so nothing a container sends can talk the store into it.
  test('there is no flag on a write that lets one through', async () => {
    const { store } = await setup();
    const key = { workspaceId: WS, canvasId: CV, name: 'Card' };
    const claimed = { ...key, source: MEMBER_SOURCE, userId: 'u_ada', person: true, approved: true, force: true };
    await expect(store.write(claimed)).rejects.toBeInstanceOf(HeldComponentError);
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 1 });
  });

  test('restoring a version a member wrote lifts it, and a guest writing over a member holds it again', async () => {
    const { store, serve } = await setup('u_ada'); // v1, a member's
    const key = { workspaceId: WS, canvasId: CV, name: 'Card' };
    await store.write({ ...key, source: LATER_GUEST_SOURCE, userId: GUEST });
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 2 });
    expect(await store.restore({ ...key, version: 1, userId: 'u_kim' })).toEqual({ rev: 3 });
    expect(await store.held(key)).toBeNull();
    expect(await serve(url())).toBeNull();
    expect((await store.history(key)).map((v) => v.createdBy)).toEqual(['u_kim', GUEST, 'u_ada']);
    // Not held any more, so a write on a member's turn is an ordinary write again.
    await store.write({ ...key, source: MEMBER_SOURCE, userId: 'u_ada' });
    await store.write({ ...key, source: GUEST_SOURCE, userId: GUEST });
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 5 });
  });

  test('a guest still writes over their own held Component, and it stays held', async () => {
    const { store } = await setup();
    const key = { workspaceId: WS, canvasId: CV, name: 'Card' };
    await store.write({ ...key, source: LATER_GUEST_SOURCE, userId: GUEST });
    await store.write({ ...key, source: LATER_GUEST_SOURCE, userId: HUDDLE_AUTHOR });
    expect(await store.held(key)).toEqual({ by: HUDDLE_AUTHOR, rev: 3 });
  });

  test('a guest restoring an earlier version is still a guest writing', async () => {
    const { store } = await setup('u_ada');
    const key = { workspaceId: WS, canvasId: CV, name: 'Card' };
    await store.restore({ ...key, version: 1, userId: GUEST });
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 2 });
  });

  // Bringing a text back is not approving it: whoever asks, a version a guest wrote comes
  // back as the guest's, and a member's version comes back as whoever restored it.
  test('a member restoring a version a guest wrote brings it back held', async () => {
    const { store, serve } = await setup();
    const key = { workspaceId: WS, canvasId: CV, name: 'Card' };
    expect(await store.approve({ ...key, rev: 1, userId: 'u_ada' })).toEqual({ rev: 2 });
    expect(await serve(url())).toBeNull();
    expect(await store.restore({ ...key, version: 1, userId: 'u_ada' })).toEqual({ rev: 3 });
    expect(await store.read(key)).toBe(GUEST_SOURCE);
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 3 });
    expect(await serve(url())).not.toBeNull();
    // The version a member approved is a member's, and restoring THAT is not held.
    expect(await store.approve({ ...key, rev: 3, userId: 'u_ada' })).toEqual({ rev: 4 });
    await store.write({ ...key, source: MEMBER_SOURCE, userId: 'u_ada' });
    expect(await store.restore({ ...key, version: 4, userId: 'u_kim' })).toEqual({ rev: 6 });
    expect(await store.held(key)).toBeNull();
    expect((await store.history(key)).map((v) => v.createdBy)).toEqual(['u_kim', 'u_ada', 'u_ada', GUEST, 'u_ada', GUEST]);
  });

  test('a held Component cannot be promoted into the shared library', async () => {
    const { store } = await setup();
    await expect(store.promote({ workspaceId: WS, canvasId: CV, name: 'Card', userId: 'u_ada' })).rejects.toThrow(/no member has approved/);
    expect(await store.read({ workspaceId: WS, canvasId: null, name: 'Card' })).toBeNull();
  });
});

// The approval door itself, against a real platform data layer built from the migrations: who
// may approve is decided here from the verified session's user, not from who is shown a button.
const MIGRATIONS_DIR = fileURLToPath(new URL('../web-poc/lib/db/migrations', import.meta.url));
async function freshDb() {
  const client = createClient({ url: ':memory:' });
  for (const f of readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith('.sql')).sort()) {
    for (const part of readFileSync(`${MIGRATIONS_DIR}/${f}`, 'utf8').split('--> statement-breakpoint')) {
      const stmt = part.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').trim();
      if (stmt) await client.execute(stmt);
    }
  }
  return makeDb(client);
}

/** A workspace with an owner and a member, a canvas in it holding a guest's Card, and an
 *  account that belongs to neither. */
async function world() {
  const db = await freshDb();
  for (const id of ['u_owner', 'u_member', 'u_stranger']) await db.insert(user).values({ id, name: id, email: `${id}@example.com` });
  const workspaceId = (await createWorkspace(db, { name: 'W', ownerUserId: 'u_owner' })).id;
  await addWorkspaceMember(db, { workspaceId, userId: 'u_member' });
  const canvasId = (await canvasRegistry.create(db, { workspaceId, name: 'Invited', createdBy: 'u_owner' })).id;
  const store = componentStore(d1RecordStore(db));
  const key = { workspaceId, canvasId, name: 'Card' };
  await store.write({ ...key, source: GUEST_SOURCE, userId: GUEST });
  /** What the container was asked, and what the store held at that moment. */
  const rendered: Array<{ by: string; rev: number } | null> = [];
  const world = { containerUp: true };
  const approve = (
    userId: string,
    body: unknown = { rev: 1 },
    method = 'POST',
    headers: Record<string, string> = { origin: 'https://app.cedarpad.com', 'content-type': 'application/json' },
  ) =>
    handleComponentApprove(
      new Request('https://app.cedarpad.com/api/components/Card/approve', { method, headers, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) }),
      db,
      { id: userId },
      workspaceId,
      canvasId,
      'Card',
      async () => {
        rendered.push(await store.held(key));
        return world.containerUp;
      },
    );
  /** A member's page asking to read the held version (`sec-fetch-site` is what a browser puts
   *  on its own page's fetch). */
  const readSource = (
    userId: string,
    query = '?rev=1',
    init: { method?: string; headers?: Record<string, string> } = {},
  ) =>
    handleHeldSource(
      new Request(`https://app.cedarpad.com/api/components/Card/held-source${query}`, {
        method: init.method ?? 'GET',
        headers: init.headers ?? { 'sec-fetch-site': 'same-origin' },
      }),
      db,
      { id: userId },
      workspaceId,
      canvasId,
      'Card',
    );
  return { store, key, approve, rendered, world, readSource, db, workspaceId, canvasId };
}

describe('the approval route', () => {
  test('a member of the workspace approves the version they name', async () => {
    const { store, key, approve, rendered } = await world();
    const res = await approve('u_member');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, rev: 2 });
    // The container wrote the file from the store once, while the Record was still the
    // guest's version 1: before the approval took effect, not after.
    expect(rendered).toEqual([{ by: GUEST, rev: 1 }]);
    expect(await store.held(key)).toBeNull();
    expect(await store.read(key)).toBe(GUEST_SOURCE);
    expect((await store.history(key)).map((v) => v.createdBy)).toEqual(['u_member', GUEST]);
  });

  test('a signed-in account that is not a member of the workspace is told the canvas does not exist', async () => {
    const { store, key, approve } = await world();
    const res = await approve('u_stranger');
    expect(res.status).toBe(404);
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 1 });
    expect(await store.history(key)).toHaveLength(1);
  });

  test('no version named, or not a POST: refused, nothing written', async () => {
    const { store, key, approve, rendered } = await world();
    for (const body of [{}, { rev: '1' }, { rev: 0 }, { rev: 1.5 }, null]) expect((await approve('u_member', body)).status).toBe(400);
    expect((await approve('u_member', undefined, 'GET')).status).toBe(405);
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 1 });
    expect(rendered).toEqual([]);
  });

  // The member's cookie is not enough: the request has to be this site's own page asking, with
  // a JSON body. A form or a script on another site can do neither with that cookie.
  test.each([
    ['no Origin and no Sec-Fetch-Site', { 'content-type': 'application/json' }],
    ['another site as Origin', { origin: 'https://example.com', 'content-type': 'application/json' }],
    ['a sibling host as Origin', { origin: 'https://admin.cedarpad.com', 'content-type': 'application/json' }],
    ['Origin null', { origin: 'null', 'content-type': 'application/json' }],
    ['this Origin but a cross-site fetch', { origin: 'https://app.cedarpad.com', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }],
    ['a same-site (not same-origin) fetch', { 'sec-fetch-site': 'same-site', 'content-type': 'application/json' }],
    ['a form body', { origin: 'https://app.cedarpad.com', 'content-type': 'application/x-www-form-urlencoded' }],
    ['text/plain, which a cross-site form can send', { origin: 'https://app.cedarpad.com', 'content-type': 'text/plain' }],
    ['no content type', { origin: 'https://app.cedarpad.com' }],
  ])('a request with %s is refused before anything is looked up', async (_what, headers) => {
    const { store, key, approve, rendered } = await world();
    const res = await approve('u_member', { rev: 1 }, 'POST', headers);
    expect(res.status).toBe(403);
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 1 });
    expect(rendered).toEqual([]);
  });

  test('a same-origin fetch that sends no Origin, and a JSON content type with a charset, are this site asking', async () => {
    const { approve } = await world();
    const res = await approve('u_member', { rev: 1 }, 'POST', { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json; charset=utf-8' });
    expect(res.status).toBe(200);
  });

  // The container serves and imports the FILE. If it cannot be made to hold the version being
  // approved, the approval does not happen: an approved Record over an unknown file is the
  // state this exists to prevent.
  test('when the container cannot write the file from the store, nothing is approved', async () => {
    const { store, key, approve, world: w } = await world();
    w.containerUp = false;
    const res = await approve('u_member');
    expect(res.status).toBe(502);
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 1 });
    expect(await store.history(key)).toHaveLength(1);
  });

  test('the version the member was shown is the only one approved: after a guest edit it is a 409', async () => {
    const { store, key, approve, rendered } = await world();
    await store.write({ ...key, source: LATER_GUEST_SOURCE, userId: GUEST });
    const res = await approve('u_member', { rev: 1 });
    expect(res.status).toBe(409);
    expect(rendered).toEqual([]); // a stale approval does not even reach the container
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 2 });
    // Shown the current one, the member can approve that.
    expect((await approve('u_member', { rev: 2 })).status).toBe(200);
    expect(await store.read(key)).toBe(LATER_GUEST_SOURCE);
  });

  test('a guest edit after the approval is held again', async () => {
    const { store, key, approve } = await world();
    expect((await approve('u_owner')).status).toBe(200);
    await store.write({ ...key, source: LATER_GUEST_SOURCE, userId: GUEST });
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 3 });
    expect((await approve('u_owner', { rev: 2 })).status).toBe(409);
    expect(await store.held(key)).toEqual({ by: GUEST, rev: 3 });
  });

  test('approving what a member wrote is a 409 and writes nothing', async () => {
    const { store, key, approve } = await world();
    expect((await approve('u_owner')).status).toBe(200); // version 2 is now a member's
    expect((await approve('u_member', { rev: 2 })).status).toBe(409);
    expect(await store.history(key)).toHaveLength(2);
  });

  // The container holds a workspace bearer and serves a guest's turn. Its door into the
  // platform is the RPC, a closed list of verbs: approving is not one of them.
  test("the container's door has no verb that approves", () => {
    for (const op of ['component.approve', 'component.reattribute', 'component.unhold']) {
      expect(PlatformRpcRequest.safeParse({ op, input: { workspaceId: WS, canvasId: CV, name: 'Card', rev: 1, userId: 'u_ada' } }).success).toBe(false);
    }
  });
});

// Approving blind is not approving. A member can read the held version first: its text, from
// the store, as plain text. The same people who may approve may read, and nobody else; an
// agent has no way to this text at all (it is answered at the edge to a member's session, and
// the container, where every agent's calls land, has no such route and refuses the read it
// does have: server/held-component-turn.test.ts).
describe("reading a held Component's source before approving", () => {
  const HOSTILE = '</pre></script><script>alert(1)</script><img src=x onerror=alert(1)>\n<!-- --> \u2028 &amp;\n';

  test('a member of the workspace is answered the text of the version they name, as plain text and nothing else', async () => {
    const { readSource } = await world();
    for (const userId of ['u_member', 'u_owner']) {
      const res = await readSource(userId);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(GUEST_SOURCE);
      expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
      expect(res.headers.get('x-component-version')).toBe('1');
      expect(res.headers.get('x-component-base')).toBeNull();
    }
  });

  // The bytes are the source's own, unchanged: it is the response's TYPE that keeps a browser
  // from doing anything with them, and the card that shows them as text (src/held-component.test.tsx).
  test('a source made of closing tags and script is answered byte for byte, still as plain text', async () => {
    const { store, key, readSource } = await world();
    await store.write({ ...key, source: HOSTILE, userId: GUEST });
    const res = await readSource('u_member', '?rev=2');
    expect(await res.text()).toBe(HOSTILE);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  test('a signed-in account that is not a member of the workspace is told the canvas does not exist, and is sent no text', async () => {
    const { readSource } = await world();
    const res = await readSource('u_stranger');
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain('written by a guest');
  });

  test('a member of the workspace asking through another canvas of it gets that canvas, where nothing is held', async () => {
    const { db, workspaceId } = await world();
    const other = (await canvasRegistry.create(db, { workspaceId, name: 'Other', createdBy: 'u_owner' })).id;
    const res = await handleHeldSource(
      new Request('https://app.cedarpad.com/api/components/Card/held-source?rev=1', { headers: { 'sec-fetch-site': 'same-origin' } }),
      db,
      { id: 'u_member' },
      workspaceId,
      other,
      'Card',
    );
    expect(res.status).toBe(409);
    expect(await res.text()).not.toContain('written by a guest');
  });

  test.each([
    ['no Sec-Fetch-Site and no Origin (a script or tool, not the page)', {}],
    ['a cross-site fetch', { 'sec-fetch-site': 'cross-site' }],
    ['a same-site (not same-origin) fetch', { 'sec-fetch-site': 'same-site' }],
    ['another origin', { origin: 'https://example.com' }],
  ] as const)('a request with %s is refused before anything is looked up', async (_what, headers) => {
    const { readSource } = await world();
    const res = await readSource('u_member', '?rev=1', { headers: { ...headers } });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain('written by a guest');
  });

  test('not a GET, or no version named: refused', async () => {
    const { readSource } = await world();
    expect((await readSource('u_member', '?rev=1', { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' } })).status).toBe(405);
    for (const query of ['', '?rev=', '?rev=0', '?rev=1.5', '?rev=abc', '?rev=-1']) expect((await readSource('u_member', query)).status, query).toBe(400);
  });

  test('only the version the card shows: an older or newer number is a 409, and so is a Component that is not held', async () => {
    const { store, key, readSource } = await world();
    await store.write({ ...key, source: LATER_GUEST_SOURCE, userId: GUEST });
    for (const query of ['?rev=1', '?rev=3']) {
      const res = await readSource('u_member', query);
      expect(res.status, query).toBe(409);
      expect(await res.text()).toContain('changed after you opened it');
    }
    expect(await (await readSource('u_member', '?rev=2')).text()).toBe(LATER_GUEST_SOURCE);
    // Once a member has approved it there is nothing waiting, and this door answers nothing.
    await store.approve({ ...key, rev: 2, userId: 'u_member' });
    const after = await readSource('u_member', '?rev=3');
    expect(after.status).toBe(409);
    expect(await after.text()).toContain('not waiting for approval');
  });

  // What approving would replace for members: the newest earlier version that ran for them.
  // A guest's own earlier versions never ran for members, so they are not it.
  test('the version it would replace: the newest earlier one a member wrote or approved, never a guest\'s', async () => {
    const { store, key, readSource } = await world(); // v1 guest
    expect((await readSource('u_member', '?rev=1&part=base')).status).toBe(404);
    await store.approve({ ...key, rev: 1, userId: 'u_member' }); // v2: v1's text, a member's
    await store.write({ ...key, source: MEMBER_SOURCE, userId: 'u_owner' }); // v3 member
    await store.write({ ...key, source: LATER_GUEST_SOURCE, userId: GUEST }); // v4 guest
    await store.write({ ...key, source: HOSTILE, userId: GUEST }); // v5 guest, held
    const held = await readSource('u_member', '?rev=5');
    expect(held.headers.get('x-component-base')).toBe('3');
    const base = await readSource('u_member', '?rev=5&part=base');
    expect(base.status).toBe(200);
    expect(await base.text()).toBe(MEMBER_SOURCE);
    expect(base.headers.get('x-component-version')).toBe('3');
    expect(base.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(base.headers.get('x-content-type-options')).toBe('nosniff');
    // The same checks stand in front of it.
    expect((await readSource('u_stranger', '?rev=5&part=base')).status).toBe(404);
    expect((await readSource('u_member', '?rev=5&part=base', { headers: {} })).status).toBe(403);
  });

  test('the path is two segments under one module name, like the approval', () => {
    expect(parseHeldSourcePath('/api/components/Card/held-source')).toBe('Card');
    expect(parseHeldSourcePath('/api/components/My%20Card/held-source')).toBe('My Card');
    expect(parseHeldSourcePath('/api/components/held-source')).toBeNull();
    expect(parseHeldSourcePath('/api/components/Card/held-source/x')).toBeNull();
    expect(parseHeldSourcePath('/api/components/%E0%A4%A/held-source')).toBeNull();
  });
});

describe('the paths', () => {
  test('an own-tier component path names its canvas and module', () => {
    expect(parseOwnComponentPath('/src/canvas-default/components/KpiCard.tsx')).toEqual({ canvasId: 'default', module: 'KpiCard' });
    expect(parseOwnComponentPath('/src/canvas-cv_1/components/sales.json')).toBeNull();
    expect(parseOwnComponentPath('/src/canvas-cv_1/components/sales.json.tsx')).toEqual({ canvasId: 'cv_1', module: 'sales' });
    expect(parseOwnComponentPath('/src/canvas-cv_1/components/sales.exe')).toEqual({ canvasId: 'cv_1', module: 'sales' });
    expect(parseOwnComponentPath('/src/canvas-components/KpiCard.tsx')).toBeNull();
    expect(parseOwnComponentPath('/src/canvas-cv_1/components/a/b.tsx')).toBeNull();
    expect(parseOwnComponentPath('/src/canvas-cv_1/components/%E0%A4%A.tsx')).toBeNull();
  });

  test('the approve route is two segments, so no guest route pattern matches it', () => {
    expect(parseApprovePath('/api/components/KpiCard/approve')).toBe('KpiCard');
    expect(parseApprovePath('/api/components/approve')).toBeNull();
    expect(parseApprovePath('/api/components/KpiCard')).toBeNull();
  });
});
