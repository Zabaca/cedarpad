// Held Components: what a MEMBER's browser is served in place of a Component whose current
// version was written by someone who is not a member (`shared/guest-author.ts`).
//
// A Component is JavaScript the pad imports into its own page, and that page carries the
// viewer's session: for a member, the session that reaches every workspace they belong to. A
// guest is invited to one canvas (canvas ADR-0015), so code a guest wrote, or had an agent
// write, must not run with a member's session just because the member opened that canvas.
//
// The decision is made HERE, at the edge, for the reason ADR-0015 gives for every guest rule:
// the edge is the one door every request passes, and the only side that knows whether the
// request is a member's. A member's request for a held module is answered with a small module
// that renders a placeholder and never reaches the container; a guest's request is proxied as
// before, so the people the link invited still see what they built, with a guest session that
// reaches that canvas and nothing else.
//
// A member can read the held version first, as text (`handleHeldSource`). The hold lifts when a
// member approves the Component (`handleComponentApprove`, a member-attributed version of the
// same source) or when a version a member wrote is restored. No write lifts it, a member's own
// included (`worker/component-store.ts`).

import { z } from 'zod';

import { DATA_FILE_NAME_RE } from '../shared/bridge-wire.ts';
import { HELD_COMPONENT_HEADER } from '../shared/component-module-paths.ts';
import type { Database } from '../web-poc/lib/db/index.ts';
import { getWorkspace } from '../web-poc/lib/db/queries/workspaces.ts';
import { resolveCanvas } from './access.ts';
import { componentStore } from './component-store.ts';
import { d1RecordStore, type RecordStore } from './record-store.ts';
import { DEFAULT_CANVAS_ID } from './shell-routing.ts';

/** Any path that ends in a canvas's own component directory and one file name, whatever
 *  prefix the dev server would accept in front of it (`/src/`, `/@fs/<absolute>/src/`) and
 *  with or without an extension. Deliberately wider than the URL the pad builds
 *  (`src/component-loader.ts`): a held module must not be reachable by spelling its path
 *  another way, and answering a placeholder for a path that is not quite a module costs
 *  nothing. */
const OWN_COMPONENT_FILE = /(?:^|\/)canvas-([A-Za-z0-9][A-Za-z0-9_-]*)\/components\/([A-Za-z][A-Za-z0-9_-]*)((?:\.[^/]*)?)$/;

/** Pure: the own-tier Component a request path could name, else null. A data file's own name
 *  (`Sales.json`, the closed set of extensions a data file may have) names the data file, not
 *  the Component `Sales` beside it: data is not code, is not held, and costs no lookup. */
export function parseOwnComponentPath(pathname: string): { canvasId: string; module: string } | null {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const m = OWN_COMPONENT_FILE.exec(path.replace(/\\/g, '/').replace(/\/{2,}/g, '/'));
  if (!m || DATA_FILE_NAME_RE.test(`${m[2]}${m[3]}`)) return null;
  return { canvasId: m[1] as string, module: m[2] as string };
}

/** The module a member is served for a held Component. It imports the pad's own placeholder
 *  (image code, `src/held-component.tsx`) and nothing else; the values are data, written as a
 *  JSON literal with `<` and the two line separators JSON leaves raw escaped, so no part of
 *  them reads as markup or as a line break wherever this text is looked at. `rev` is the
 *  version the member is being shown a placeholder FOR: an approval names it back. */
export function heldModuleSource(info: { module: string; canvasId: string; by: string; rev: number }): string {
  const data = JSON.stringify(info).replace(/[<\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `import { heldStub } from '/src/held-component.tsx';\nexport default heldStub(${data});\n`;
}

/**
 * The answer to a member's GET, when it names a held Component; null when what the container
 * answered may go to the member. A store failure is NOT caught: a request that cannot be
 * judged is not answered with the container's response.
 *
 * Asked AFTER the container has answered (`worker/index.ts`), not before. A write reaches the
 * store before it reaches the container's disk, so by the time the container has read a file
 * a guest wrote, the store already says a guest wrote it. Asked before, a guest's write could
 * land between the question and the container reading the file.
 */
export async function serveHeldComponent(
  /** Opened only for a path that names a Component, so every other request costs nothing. */
  records: () => RecordStore,
  workspaceId: string,
  pathname: string,
): Promise<Response | null> {
  const named = parseOwnComponentPath(pathname);
  if (!named) return null;
  const held = await componentStore(records()).held({ workspaceId, canvasId: named.canvasId, name: named.module });
  if (!held) return null;
  const info = { ...named, ...held };
  return new Response(heldModuleSource(info), {
    headers: {
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      [HELD_COMPONENT_HEADER]: encodeURIComponent(JSON.stringify({ module: info.module, canvasId: info.canvasId, by: info.by, rev: info.rev })),
    },
  });
}

/** `/api/components/:module/approve` → the module name, else null. Two segments, so the
 *  guest gate's one-segment component routes never match it: no link reaches this door. */
export function parseApprovePath(pathname: string): string | null {
  const m = /^\/api\/components\/([^/]+)\/approve$/.exec(pathname);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1] as string);
  } catch {
    return null;
  }
}

/** `/api/components/:module/held-source` → the module name, else null. Two segments, like the
 *  approval: no share link's allowlist reaches it. */
export function parseHeldSourcePath(pathname: string): string | null {
  const m = /^\/api\/components\/([^/]+)\/held-source$/.exec(pathname);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1] as string);
  } catch {
    return null;
  }
}

/** This site's own page is asking: the request says it is same-origin. */
function fromThisSite(request: Request): boolean {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (origin === null && site === null) return false;
  if (origin !== null && origin !== new URL(request.url).origin) return false;
  return site === null || site === 'same-origin';
}

const canOpen = async (db: Database, user: { id: string }, workspaceId: string, canvasId: string): Promise<boolean> =>
  canvasId === DEFAULT_CANVAS_ID ? (await getWorkspace(db, workspaceId, user.id)) !== null : (await resolveCanvas(db, workspaceId, canvasId, user.id)) !== null;

/** Text for a person to read, and nothing a browser will do anything else with: plain text,
 *  never sniffed into another type, never cached, and inert even if opened as a page. */
const asText = (text: string, extra: Record<string, string> = {}): Response =>
  new Response(text, {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; sandbox",
      ...extra,
    },
  });

const NOT_WAITING = 'this component is not waiting for approval';
const CHANGED = 'this component changed after you opened it; reload the canvas to see the current one';

/**
 * A member reads what they are being asked to approve: the text of ONE version of a held
 * Component (`?rev=`, the version their page shows the placeholder for), so that "Approve and
 * run" is not a decision made blind. `?part=base` answers instead the newest earlier version
 * that ran for members, for the card to show what changed; 404 when there is none.
 *
 * Members only, and by the same three checks as the approval: routed below the gate (a guest's
 * cookie and an anonymous request never get here), on a canvas the caller can open, asked by
 * this site's own page. It is answered at the edge from the store and the container is not
 * involved, so nothing a turn's agent or a connected agent can call returns this text: for an
 * agent it stays unread, because a held source is text a non-member wrote and could be
 * written to steer whoever reads it. The answer is text/plain and the card shows it as text.
 */
export async function handleHeldSource(
  request: Request,
  db: Database,
  user: { id: string },
  workspaceId: string,
  canvasId: string,
  module: string,
): Promise<Response> {
  if (request.method !== 'GET') return Response.json({ error: 'method not allowed' }, { status: 405 });
  if (!fromThisSite(request)) return Response.json({ error: 'forbidden' }, { status: 403 });
  if (!(await canOpen(db, user, workspaceId, canvasId))) return Response.json({ error: 'canvas not found' }, { status: 404 });
  const params = new URL(request.url).searchParams;
  const rev = z.coerce.number().int().positive().safeParse(params.get('rev') ?? undefined);
  if (!rev.success) return Response.json({ error: 'name the version to read: ?rev=' }, { status: 400 });
  try {
    const held = await componentStore(d1RecordStore(db)).heldSource({ workspaceId, canvasId, name: module, rev: rev.data });
    if ('refused' in held) return Response.json({ error: held.refused === 'changed' ? CHANGED : NOT_WAITING }, { status: 409 });
    if (params.get('part') === 'base') {
      return held.base
        ? asText(held.base.source, { 'x-component-version': String(held.base.version) })
        : Response.json({ error: 'no earlier version ran for members' }, { status: 404 });
    }
    return asText(held.source, { 'x-component-version': String(held.rev), ...(held.base ? { 'x-component-base': String(held.base.version) } : {}) });
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 400 });
  }
}

const ApproveBody = z.object({ rev: z.number().int().positive() });

/** This site's own page asking, with a JSON body: the two things a form or a script on another
 *  site cannot both do with a member's cookie. The cookie is SameSite=Lax, which already
 *  keeps it off another site's POST; this does not rest on that alone. */
const fromThisSiteAsJson = (request: Request): boolean =>
  fromThisSite(request) && (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() === 'application/json';

/**
 * A member approves ONE version of a held Component on a canvas they can open. Members only,
 * and decided here, not by who is shown a button: the caller is a verified member session
 * (this is routed below the gate, which sends a guest's cookie and an anonymous request to the
 * login page), never a turn's agent (no tool reaches it) and never the container (the platform
 * RPC has no such verb). 404s a canvas the caller may not read, like every edge route; 409
 * when the Component is no longer at the version the member named.
 *
 * `render` asks the workspace's container to write the module's file again from the store.
 * It runs BEFORE the approval is recorded and must succeed: the container serves and imports
 * the file, not the Record, so the file is made to be the version being approved first. A
 * write that lands after that changes the Record's version, and the approval is then refused.
 */
export async function handleComponentApprove(
  request: Request,
  db: Database,
  user: { id: string },
  workspaceId: string,
  canvasId: string,
  module: string,
  render: () => Promise<boolean>,
): Promise<Response> {
  if (request.method !== 'POST') return Response.json({ error: 'method not allowed' }, { status: 405 });
  if (!fromThisSiteAsJson(request)) return Response.json({ error: 'forbidden' }, { status: 403 });
  if (!(await canOpen(db, user, workspaceId, canvasId))) return Response.json({ error: 'canvas not found' }, { status: 404 });
  const body = ApproveBody.safeParse(await request.json().catch(() => null));
  if (!body.success) return Response.json({ error: 'name the version to approve: { rev }' }, { status: 400 });
  const notWaiting = () => Response.json({ error: NOT_WAITING }, { status: 409 });
  const changed = () => Response.json({ error: CHANGED }, { status: 409 });
  try {
    const store = componentStore(d1RecordStore(db));
    const key = { workspaceId, canvasId, name: module };
    const held = await store.held(key);
    if (!held) return notWaiting();
    if (held.rev !== body.data.rev) return changed();
    if (!(await render().catch(() => false))) {
      return Response.json({ error: 'the workspace could not be reached to prepare this component; try again' }, { status: 502 });
    }
    const result = await store.approve({ ...key, rev: body.data.rev, userId: user.id });
    if ('rev' in result) return Response.json({ ok: true, rev: result.rev });
    return result.refused === 'changed' ? changed() : notWaiting();
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 400 });
  }
}
