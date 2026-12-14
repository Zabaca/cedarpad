import { BRIDGE_ROUTES } from '../shared/bridge-wire.ts';
import { guestMayFetchModule } from '../shared/component-module-paths.ts';
import type { GuestCapabilities } from '../shared/guest-capabilities.ts';
import type { GuestSession } from './guest-session.ts';

// The guest confinement boundary (canvas ADR-0015, PRD #220 slice 4). PURE — unit-tested
// off a DB, like decideGate. DEFAULT-DENY: a guest session reaches ONLY what this module
// explicitly allows, scoped to the link's canvas. Every new edge or bridge route is
// guest-denied until deliberately listed here; guest-gate.test.ts is the spec.
//
// Accepted consequence (ADR-0015): allowing the vite module paths exposes the PAD's own
// source to a guest — the pad IS served by the vite dev server, so it cannot boot
// without them. That is a scoped relaxation of PRD #42's pre-auth-disclosure goal:
// post-capability (a member minted the link), never anonymous. It does NOT extend to
// Components' source: another canvas's component files sit in the same tree, and the gate
// answers a guest for them only through `shared/component-module-paths.ts`, the one list the
// pad's component frames are answered from too (this canvas's folder, the shared library named
// for it, the platform tier and the dependencies). `/@fs/` reaches packages only.

export type GuestGate = { decision: 'allow' } | { decision: 'deny' };

/** What the gate needs to know about the request: path, method, and which canvas the
 * client addressed (`x-canvas-id` header, else `?canvas=` — the bridge's own selection
 * contract). Null when the request names no canvas. */
export interface GuestRequest {
  pathname: string;
  /** The URL's query (`?c=…`), for the one module path whose answer depends on it. */
  search?: string;
  method: string;
  canvas: string | null;
}

/** GET-only vite dev-server surface — the pad's own modules. /shared/ is the pad app's
 * second import root (shared/chat-store.ts etc.), omitting it 401'd the module graph.
 * A prefix is only the first test: `guestMayFetchModule` decides which paths under it a guest
 * is sent, because Components' source lives in the same tree (see below). */
const VITE_PREFIXES = ['/src/', '/shared/', '/@vite/', '/@fs/', '/@id/', '/node_modules/'];

/** Bridge API ops a guest may use, ALWAYS scoped to the link's canvas via the request's
 * canvas selection. No default-canvas fallback for guests: an unaddressed request is
 * denied outright (the write_component canvas_id lesson — a wrong-canvas write is
 * invisible until something 404s; force the address, surface the mistake).
 *
 * READ-ONLY since ADR-0019 / #297. Two things happened at once and they had to move
 * together:
 *
 *  - The canvas READS a guest used to make here (`GET /api/canvas`, `GET
 *    /api/canvas/stream`) are served by the read-only room connection now (#294). Leaving
 *    them listed would have authorized a guest to reach a route that no longer answers.
 *  - The canvas WRITES (`/api/canvas/shapes`, `/shapes/create`, `/shapes/update`,
 *    `/api/canvas/delete`, `/api/components/place`, and later `/api/components/call`) contradicted #294's read-only
 *    WebSocket, and since #305 they wrote to the room under the CONTAINER's service
 *    credential — a guest's write, authorized as the container. Closed here.
 *
 * What is left is exactly a read: list the library. What a guest SHOULD be allowed to do
 * is answered by `shared/guest-capabilities.ts` (#320); this list is only what makes the
 * doors say the same thing. */
const CANVAS_API = new Set([`GET ${BRIDGE_ROUTES.components}`]);

/** Per-module component READS (own-dir source + data for THAT canvas). */
const COMPONENT_MODULE = /^\/api\/components\/(?:data\/)?([^/]+)$/;
/** Just the OWN-tier module path — no `data/` sibling. `guest_edit_source` re-opens PUT
 * here and nowhere else (#320): the data-file route is authoring with no grant behind it,
 * and promote/adopt reach the workspace-shared tier, outside the invite under every flag. */
const COMPONENT_SOURCE = /^\/api\/components\/([^/]+)$/;
const COMPONENT_DENY = new Set(['promote', 'adopt', 'place', 'call']);

/**
 * @param caps What this link permits, from `guestCapabilities(liveLinkRow)` — the ONE
 * derivation (#320). The gate never re-reads the row's booleans: its job is which ROUTES
 * a capability reaches, not which capabilities exist. Default-deny is unaffected — an
 * unlisted route is denied for every possible `caps`.
 */
export function decideGuestGate(req: GuestRequest, guest: GuestSession, caps: GuestCapabilities): GuestGate {
  const { pathname, method } = req;
  const allow: GuestGate = { decision: 'allow' };
  const deny: GuestGate = { decision: 'deny' };

  // The Shell SPA (guest mode renders from the same bundle) and its static assets.
  if (pathname === '/' || pathname.startsWith('/assets/')) return method === 'GET' ? allow : deny;

  // The guest's own pad — exact canvas + workspace, nothing else.
  if (pathname === `/w/${guest.workspaceId}/canvas/${guest.canvasId}/pad`) return allow;

  // Vite module surface, GET-only. The pad's own modules are the guest's to read; another
  // canvas's component source is not, whichever way the path is spelled, and `/@fs/` reaches
  // only packages (`shared/component-module-paths.ts`, the list the pad's frame host answers
  // from). This used to be the prefix alone, which served any canvas's private source.
  if (method === 'GET' && (VITE_PREFIXES.some((p) => pathname.startsWith(p)) || pathname === '/@react-refresh')) {
    return guestMayFetchModule(pathname, req.search ?? '', guest.canvasId) ? allow : deny;
  }

  // Chat surface (#220 slice 6). The shared SSE stream carries EVERY chat and an
  // EventSource can't stamp headers, so it's allowed path-wise here and confined
  // bridge-side: the edge stamps x-guest-canvas on the proxied request and the bridge
  // delivers only frames of chats bound to that canvas. Transcript reads are view-only
  // for every guest; send/interrupt exist only on links minted with guestChat, and the
  // bridge additionally rejects sends into member conversations (view-only rule).
  // Component-scoped links (PRD #221) share an artifact, not a conversation: the entire
  // chat surface is denied. (Their canvas API + module reuse below is the accepted v1
  // confinement gap — see the ADR-0015 amendment.)
  const componentScoped = !!guest.shapeId;
  if (pathname === '/api/chat/stream' && method === 'GET') return componentScoped ? deny : allow;
  const chatOp = /^\/api\/chat\/[^/]+\/(send|transcript|interrupt)$/.exec(pathname);
  if (chatOp) {
    if (componentScoped) return deny;
    if (chatOp[1] === 'transcript' && method === 'GET') return allow;
    if (caps.chat && method === 'POST' && req.canvas === guest.canvasId) return allow;
    return deny;
  }

  // The liveness ping is canvas-AGNOSTIC (the client sends no canvas address) and holds
  // no data — requiring the address here 401'd every guest keepalive.
  if (pathname === '/api/alive' && method === 'POST') return allow;

  // Canvas-addressed bridge ops: the request must explicitly name the link's canvas.
  if (req.canvas !== guest.canvasId) return deny;
  if (CANVAS_API.has(`${method} ${pathname}`)) return allow;
  const mod = COMPONENT_MODULE.exec(pathname);
  if (mod && !COMPONENT_DENY.has(mod[1] as string) && method === 'GET') return allow;
  // #320: the ONE write this door re-opens. The tier check is the bridge's (it owns the
  // filesystem and knows whether the module is shared); this only makes the route
  // unreachable without the grant.
  const src = COMPONENT_SOURCE.exec(pathname);
  if (caps.editSource && src && !COMPONENT_DENY.has(src[1] as string) && method === 'PUT') return allow;

  return deny;
}
