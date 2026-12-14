import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';

import * as realAuthGate from './auth-gate.ts';
import * as realCanvases from '../web-poc/lib/db/queries/canvases.ts';
import * as realWorkspaces from '../web-poc/lib/db/queries/workspaces.ts';
import * as realShareLinks from '../web-poc/lib/db/queries/share-links.ts';
import { mintGuestCookie } from './guest-session.ts';
import { guestAuthor } from '../shared/guest-author.ts';
import { COMPONENTS_SANDBOXED_HEADER } from '../shared/component-module-paths.ts';
import type { SandboxCoords } from './sandbox-resolver.ts';

// The Worker's DISPATCH ORDER is security-load-bearing: `/health` and `/api/buildrev` are
// the only paths served ahead of the edge auth gate, and every container-proxying route —
// now including the Render Pad at `/w/:ws/canvas/:id/pad` (#105) — sits behind it, so an
// unauthenticated request can never cold-boot a container. We exercise the real handler
// with only its INTEGRATION seams stubbed: the container proxy, the Better Auth session
// lookup, and the two D1 ownership lookups. The pure decisions (`decideGate`,
// `decideCanvasRoute`, `parsePadRoute`) run for real.

let session: realAuthGate.ResolvedSession = { user: { id: 'u_1' } };
let workspaceRecord: { id: string } | null = null;
let canvasRecord: { workspaceId: string } | null = null;
let served: SandboxCoords[] = [];
let servedReqs: Array<{ path: string; method: string }> = [];
let servedMcpTokenHeaders: Array<string | null> = [];
let servedGuestCanvasHeaders: Array<string | null> = [];
let servedViewerHeaders: Array<string | null> = [];
let servedAuthorHeaders: Array<string | null> = [];
let servedExposedHeaders: Array<string | null> = [];
let servedAllowedHeaders: Array<string | null> = [];
let servedHiddenHeaders: Array<string | null> = [];
let servedPassive: boolean[] = [];
let servedContainer: SandboxCoords[] = [];
let assets: string[] = [];
// What the container's answer carries: a container that runs the frame and the sandbox says so
// in a header (`COMPONENTS_SANDBOXED_HEADER`), and an image from before them does not.
let containerAnswer: ResponseInit = {};
let mcpTokensByWorkspace: Record<string, Record<string, string>> = {};

mock.module('./sandbox-runtime.ts', () => ({
  serveWorkspace: (req: Request, _env: unknown, coords: SandboxCoords, opts?: { passive?: boolean }) => {
    served.push(coords);
    servedPassive.push(opts?.passive === true);
    const u = new URL(req.url);
    servedReqs.push({ path: u.pathname + u.search, method: req.method });
    servedMcpTokenHeaders.push(req.headers.get('x-mcp-tokens'));
    servedGuestCanvasHeaders.push(req.headers.get('x-guest-canvas'));
    servedViewerHeaders.push(req.headers.get('x-canvas-viewer'));
    servedAuthorHeaders.push(req.headers.get('x-canvas-author'));
    servedExposedHeaders.push(req.headers.get('x-canvas-exposed'));
    servedAllowedHeaders.push(req.headers.get('x-canvas-allowed'));
    servedHiddenHeaders.push(req.headers.get('x-canvas-hidden'));
    return new Response(containerAnswer.status === 304 ? null : 'pad-html', containerAnswer);
  },
  serveCanvasContainer: (_req: Request, _env: unknown, coords: SandboxCoords) => {
    servedContainer.push(coords);
    return new Response('container');
  },
}));
mock.module('./auth-gate.ts', () => ({
  ...realAuthGate,
  authenticate: () => Promise.resolve(session),
}));
// A minimal chainable query stub: every builder call returns itself and it awaits to
// an empty row set — enough for handlers that only need "no rows found" (e.g. the
// invite accept flow resolving an unknown token to its 404 page).
const emptyQuery: Record<string, unknown> = {};
for (const m of ['select', 'from', 'where', 'limit', 'orderBy', 'insert', 'values', 'returning', 'update', 'set']) {
  emptyQuery[m] = () => emptyQuery;
}
// Empty unless a test sets it: the rows every query of the next request answers with.
let queryRows: unknown[] = [];
(emptyQuery as { then: (resolve: (rows: unknown[]) => void) => void }).then = (resolve) => resolve(queryRows);
mock.module('../web-poc/worker/runtime.ts', () => ({ createDbForWorker: () => emptyQuery }));
// Delegate through a swappable impl and RESTORE after this file: bun's mock.module
// rebinds the module for every later test file in the same process (#170's leak class),
// so a canned getWorkspace here would silently break real-DB tests (e.g.
// invitations.test.ts) that run after this one in a full-suite pass.
// CAPTURE BY VALUE before mock.module below: `realWorkspaces` is a LIVE namespace —
// after the mock installs, `realWorkspaces.getWorkspace` IS the delegating wrapper, and
// restoring from it would make the wrapper call itself (a proper-tail-call infinite
// loop that hangs the whole test process, no stack overflow).
const realGetWorkspace = realWorkspaces.getWorkspace;
let getWorkspaceImpl: typeof realGetWorkspace = () => Promise.resolve(workspaceRecord as never);
mock.module('../web-poc/lib/db/queries/workspaces.ts', () => ({
  ...realWorkspaces,
  getWorkspace: (...args: Parameters<typeof realGetWorkspace>) => getWorkspaceImpl(...args),
}));
afterAll(() => {
  getWorkspaceImpl = realGetWorkspace;
});
// Same delegate-and-restore treatment as getWorkspace above: share-links-api.test.ts
// runs the REAL canvases.get against its own in-memory DB later in the same process.
const realGetCanvas = realCanvases.get;
let getCanvasImpl: typeof realGetCanvas = () => Promise.resolve(canvasRecord as never);
mock.module('../web-poc/lib/db/queries/canvases.ts', () => ({
  ...realCanvases,
  get: (...args: Parameters<typeof realGetCanvas>) => getCanvasImpl(...args),
}));
afterAll(() => {
  getCanvasImpl = realGetCanvas;
});
// #220 slice 4: the guest branch's per-request revocation recheck reads the share-links
// query — swappable + restored like the two above (guest-session.test.ts and
// share-links-api.test.ts run the REAL one against their own in-memory DBs).
const realGetActiveShareLink = realShareLinks.getActiveShareLink;
let shareLinkRow: { id: string; canvasId: string } | null = null;
let getActiveShareLinkImpl: typeof realGetActiveShareLink = () => Promise.resolve(shareLinkRow as never);
// The exposed-canvas lookup (the edge stamps x-canvas-exposed from it) is swappable the same
// way; its own query is tested against a real DB in share-links.test.ts (web-poc).
const realCanvasIsExposed = realShareLinks.canvasIsExposed;
let exposedCanvases = new Set<string>();
let exposedAsked: string[] = [];
let canvasIsExposedImpl: typeof realCanvasIsExposed = (_db, canvasId) => {
  exposedAsked.push(canvasId);
  return Promise.resolve(exposedCanvases.has(canvasId));
};
mock.module('../web-poc/lib/db/queries/share-links.ts', () => ({
  ...realShareLinks,
  getActiveShareLink: (...args: Parameters<typeof realGetActiveShareLink>) => getActiveShareLinkImpl(...args),
  canvasIsExposed: (...args: Parameters<typeof realCanvasIsExposed>) => canvasIsExposedImpl(...args),
}));
afterAll(() => {
  getActiveShareLinkImpl = realGetActiveShareLink;
  canvasIsExposedImpl = realCanvasIsExposed;
});
// ADR-0013 train 2 (#176): the chat-send fallthrough reads a workspace's connected
// external-MCP tokens before attaching them to a chat send —
// stubbed by workspaceId so a test can assert connect/no-connect/isolation. See
// mcp-tokens-api.test.ts for the owner-consent API's ownership check.
mock.module('../web-poc/lib/db/queries/mcp-tokens.ts', () => ({
  listTokens: (_db: unknown, workspaceId: string) => Promise.resolve(mcpTokensByWorkspace[workspaceId] ?? {}),
  setToken: () => Promise.resolve(),
  clearToken: () => Promise.resolve(),
}));

const worker = (await import('./index.ts')).default;
const { resolve, DEFAULT_WORKSPACE } = await import('./sandbox-resolver.ts');

// The Workers static-assets binding, recorded by file path so we can assert WHICH file
// the Shell SPA routes serve — and, crucially, that they never touch `serveWorkspace`.
//
// This models real Workers static-assets `html_handling` ("auto-trailing-slash", the
// default): an explicit `/index.html` request gets 307'd to its canonical `/`, same as a
// real deploy — a naive always-200 stub let a redirect loop reach production undetected
// (an authenticated `/` asking ASSETS for `/index.html` got that 307 back and returned it
// verbatim, so the browser followed it to `/`, which asked for `/index.html` again, forever).
const env = {
  BETTER_AUTH_SECRET: 'test-secret-at-least-32-characters-long!!',
  BETTER_AUTH_URL: 'https://app.cedarpad.com',
  WEB_ORIGIN: 'https://app.cedarpad.com',
  ASSETS: {
    fetch: (req: Request) => {
      const path = new URL(req.url).pathname;
      assets.push(path);
      if (path === '/index.html') return new Response(null, { status: 307, headers: { location: '/' } });
      return new Response('asset');
    },
  },
} as unknown as Parameters<typeof worker.fetch>[1];
const GET = (path: string) => worker.fetch(new Request(`https://app.cedarpad.com${path}`), env);

// A Component a guest wrote is served to a member like any other (canvas ADR-0021) behind a
// container that runs it in the card's sandboxed frame, which has no session. Behind an image
// from before the frame, whose pad imports it into the member's own page, the edge still answers
// a stand-in (worker/old-container-hold.ts): the one-release bridge.
describe("a Component a guest wrote and a member's browser", () => {
  const asMember = (path: string, init?: RequestInit) =>
    worker.fetch(new Request(`https://app.cedarpad.com${path}`, { ...init, headers: { cookie: 'cs_workspace=ws_1', ...(init?.headers as Record<string, string>) } }), env);
  const moduleUrl = '/src/canvas-cv_1/components/Card.tsx?r=3&n=7';
  const record = (updatedBy: string | null, name = 'Card') => ({
    workspaceId: 'ws_1',
    canvasId: 'cv_1',
    name,
    kind: 'component',
    source: 'export default () => null',
    rev: 1,
    updatedAt: new Date(0),
    updatedBy,
    deletedAt: null,
  });
  const GUEST = 'guest:0123456789ab';
  const frameContainer = { headers: { [COMPONENTS_SANDBOXED_HEADER]: '1' } };
  afterEach(() => {
    containerAnswer = {};
    queryRows = [];
  });

  // What a browser sends for each kind of load. The frame pad reads module source with `fetch()`
  // (`Sec-Fetch-Dest: empty`); the v0.5.7 pad `import()`s it (`script`). Page code cannot set the
  // header, which is why the edge judges by it.
  const FETCH = { 'sec-fetch-dest': 'empty' };
  const SCRIPT = { 'sec-fetch-dest': 'script' };

  test("a container that runs the frame and the frame pad's own fetch: the module goes to the member as it is, and the edge asks the store nothing", async () => {
    session = { user: { id: 'u_1' } };
    workspaceRecord = { id: 'ws_1' };
    containerAnswer = frameContainer;
    // Every lookup would answer "written by a guest": the edge must not ask.
    queryRows = [record(GUEST)];
    served = [];
    const res = await asMember(moduleUrl, { headers: FETCH });
    expect(await res.text()).toBe('pad-html');
    expect(served).toHaveLength(1);
  });

  // A tab left open from before the update keeps the old pad (a background tab is not reloaded
  // until it is shown), and that pad imports the module into the member's own page.
  test("a container that runs the frame but a script load (the old pad of a tab left open): a guest's module is answered with the stand-in", async () => {
    session = { user: { id: 'u_1' } };
    workspaceRecord = { id: 'ws_1' };
    containerAnswer = frameContainer;
    queryRows = [record(GUEST)];
    const res = await asMember(moduleUrl, { headers: SCRIPT });
    const body = await res.text();
    expect(body).toContain('heldStub(');
    expect(body).not.toContain('pad-html');
  });

  test('a request that says nothing about its destination (an old browser, curl) is not the frame pad: the stand-in, even from a container that runs the frame', async () => {
    session = { user: { id: 'u_1' } };
    workspaceRecord = { id: 'ws_1' };
    containerAnswer = frameContainer;
    queryRows = [record(GUEST)];
    expect(await (await asMember(moduleUrl)).text()).toContain('heldStub(');
  });

  test('every destination but empty gets the stand-in (document, worker, style, image, iframe)', async () => {
    session = { user: { id: 'u_1' } };
    workspaceRecord = { id: 'ws_1' };
    containerAnswer = frameContainer;
    queryRows = [record(GUEST)];
    for (const dest of ['document', 'iframe', 'worker', 'sharedworker', 'style', 'image', 'script', 'EMPTY', '']) {
      expect(await (await asMember(moduleUrl, { headers: { 'sec-fetch-dest': dest } })).text()).toContain('heldStub(');
    }
  });

  test("a script load of a member's own Component, or one with no author, or a data file, or another tier, is proxied as it is", async () => {
    session = { user: { id: 'u_1' } };
    workspaceRecord = { id: 'ws_1' };
    containerAnswer = frameContainer;
    for (const author of ['u_2', null]) {
      queryRows = [record(author)];
      expect(await (await asMember(moduleUrl, { headers: SCRIPT })).text()).toBe('pad-html');
    }
    queryRows = [record(GUEST)];
    for (const path of ['/src/canvas-cv_1/components/Card.json', '/shared/components/Card.tsx', '/src/canvas-components/Card.tsx', '/src/main.tsx']) {
      expect(await (await asMember(path, { headers: SCRIPT })).text()).toBe('pad-html');
    }
  });

  test('only a GET is a module load: a HEAD is proxied as it is', async () => {
    session = { user: { id: 'u_1' } };
    workspaceRecord = { id: 'ws_1' };
    containerAnswer = frameContainer;
    queryRows = [record(GUEST)];
    expect(await (await asMember(moduleUrl, { method: 'HEAD', headers: SCRIPT })).text()).toBe('pad-html');
  });

  // The store is asked after the container has answered (a write reaches the store before the
  // container's disk), and what the container answered is dropped: none of it is in what the
  // member receives.
  test("a container that does not say so (an older image): a guest's module is answered with the stand-in and nothing of the container's answer", async () => {
    session = { user: { id: 'u_1' } };
    workspaceRecord = { id: 'ws_1' };
    containerAnswer = {};
    queryRows = [record(GUEST)];
    served = [];
    const res = await asMember(moduleUrl);
    expect(res.headers.get('content-type')).toContain('text/javascript');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.text();
    expect(body).toBe("import { heldStub } from '/src/held-component.tsx';\nexport default heldStub({\"canvasId\":\"cv_1\",\"module\":\"Card\",\"by\":\"guest:0123456789ab\",\"rev\":1});\n");
    expect(body).not.toContain('pad-html');
    expect(served).toHaveLength(1);
  });

  test('the same container, the voice agent as the author: the stand-in too', async () => {
    session = { user: { id: 'u_1' } };
    workspaceRecord = { id: 'ws_1' };
    queryRows = [record('huddle')];
    expect(await (await asMember(moduleUrl)).text()).toContain('heldStub(');
  });

  test("an older image's answer to a member's own Component, or one with no author, is proxied as it is", async () => {
    session = { user: { id: 'u_1' } };
    workspaceRecord = { id: 'ws_1' };
    for (const author of ['u_2', null]) {
      queryRows = [record(author)];
      expect(await (await asMember(moduleUrl)).text()).toBe('pad-html');
    }
  });

  test('a data file beside it, a shared module and a platform module are proxied without a lookup', async () => {
    session = { user: { id: 'u_1' } };
    workspaceRecord = { id: 'ws_1' };
    queryRows = [record(GUEST)]; // every lookup would answer "by a guest"
    for (const path of ['/src/canvas-cv_1/components/Card.json', '/shared/components/Card.tsx', '/src/canvas-components/Card.tsx']) {
      expect(await (await asMember(path)).text()).toBe('pad-html');
    }
  });

  // The dev server answers a conditional request (a member's reload asks for the same URL again,
  // and so does a module imported again after the page's reuse window) with a 304 BEFORE it sets
  // its response headers, so the 304 has no `x-components-sandboxed`. Swapping it for the
  // stand-in would break the card on every reload.
  test("a 304 to the frame pad's fetch, with no container header, passes untouched", async () => {
    session = { user: { id: 'u_1' } };
    workspaceRecord = { id: 'ws_1' };
    containerAnswer = { status: 304 };
    queryRows = [record(GUEST)];
    const res = await asMember(moduleUrl, { headers: { ...FETCH, 'if-none-match': 'W/"abc"' } });
    expect(res.status).toBe(304);
    expect(await res.text()).toBe('');
  });

  test('a 304 to a script load (the old pad) is still the stand-in, and so is one to a request that says nothing', async () => {
    session = { user: { id: 'u_1' } };
    workspaceRecord = { id: 'ws_1' };
    containerAnswer = { status: 304 };
    queryRows = [record(GUEST)];
    for (const headers of [{ ...SCRIPT, 'if-none-match': 'W/"abc"' }, { 'if-none-match': 'W/"abc"' }]) {
      const res = await asMember(moduleUrl, { headers });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('heldStub(');
    }
  });

  test('an older image, whatever the request says (a fetch too): the stand-in, because the container does not run the frame', async () => {
    session = { user: { id: 'u_1' } };
    workspaceRecord = { id: 'ws_1' };
    containerAnswer = {};
    queryRows = [record(GUEST)];
    expect(await (await asMember(moduleUrl, { headers: FETCH })).text()).toContain('heldStub(');
  });

  // A module that is not served (a file the container has not written yet, a failing server) is
  // answered the stand-in too when a guest wrote it: nothing a member's page imports as a script
  // is the container's to answer for a guest's module. A member's own module's error is its own.
  test("a guest's module that the container answered with an error is the stand-in; a member's is the error", async () => {
    session = { user: { id: 'u_1' } };
    workspaceRecord = { id: 'ws_1' };
    containerAnswer = { status: 502 };
    queryRows = [record(GUEST)];
    const guest = await asMember(moduleUrl);
    expect(guest.status).toBe(200);
    expect(await guest.text()).toContain('heldStub(');
    queryRows = [record('u_2')];
    const member = await asMember(moduleUrl);
    expect(member.status).toBe(502);
    expect(await member.text()).toBe('pad-html');
  });

  test('an account that is not in the workspace gets a 404 for the module, and nothing is asked', async () => {
    session = { user: { id: 'u_stranger' } };
    workspaceRecord = null;
    queryRows = [record(GUEST)];
    served = [];
    const res = await asMember(moduleUrl);
    expect(res.status).toBe(404);
    expect(served).toEqual([]);
  });

  test("the removed approval and held-source paths are not the edge's: they are proxied like any other path", async () => {
    session = { user: { id: 'u_1' } };
    workspaceRecord = { id: 'ws_1' };
    canvasRecord = { workspaceId: 'ws_1' };
    served = [];
    servedReqs = [];
    const approve = await asMember('/api/components/Card/approve', {
      method: 'POST',
      headers: { 'x-canvas-id': 'cv_1', origin: 'https://app.cedarpad.com', 'content-type': 'application/json' },
      body: JSON.stringify({ rev: 1 }),
    });
    const source = await asMember('/api/components/Card/held-source?rev=1', { headers: { 'x-canvas-id': 'cv_1', 'sec-fetch-site': 'same-origin' } });
    expect([await approve.text(), await source.text()]).toEqual(['pad-html', 'pad-html']);
    expect(servedReqs.map((r) => r.path)).toEqual(['/api/components/Card/approve', '/api/components/Card/held-source?rev=1']);
  });
});

// #177 dispatch order: OAuth discovery is public at the origin root, and /mcp self-gates
// on its bearer — an unauthenticated request gets the OAuth 401 challenge, never the login
// page, and never touches a container.
describe('inbound MCP dispatch (#177)', () => {
  test('UNAUTHENTICATED discovery routes serve metadata JSON, never the login page', async () => {
    session = null;
    const res = await GET('/.well-known/oauth-authorization-server');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') ?? '').toContain('json');
    expect(served).toEqual([]);
  });

  test('UNAUTHENTICATED /mcp answers the OAuth bearer challenge (401 + WWW-Authenticate), never login, never a container', async () => {
    session = null;
    const res = await worker.fetch(
      new Request('https://app.cedarpad.com/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'initialize', id: 1 }),
      }),
      env,
    );
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate') ?? '').not.toBe('');
    expect(served).toEqual([]);
  });
});

// #179 dispatch order: /invite/<token> is the one page an invitee can reach with no
// session (the token is the credential) — it must serve the invite flow, never the
// login page, and never touch a container. The owner-side invitations API stays
// behind the gate and its owner-only check.
describe('admin host dispatch (ADR-0026)', () => {
  test('admin.cedarpad.com is answered ahead of the canonical redirect and the session gate, and fails closed', async () => {
    // `env` declares no ACCESS_* pair: the admin host refuses with 503, never a 301 to the
    // canonical app origin and never the login page.
    const res = await worker.fetch(new Request('https://admin.cedarpad.com/'), env);
    expect(res.status).toBe(503);
    expect(res.headers.get('location')).toBeNull();
  });
});

describe('invitations dispatch (#179)', () => {
  test('UNAUTHENTICATED /invite/<token> reaches the invite flow (unknown token ⇒ its own 404 page), never login, never a container', async () => {
    session = null;
    const res = await GET('/invite/wi_unknown');
    expect(res.status).toBe(404); // the flow's "not valid" page — NOT the 401 login
    expect(res.headers.get('content-type') ?? '').toContain('text/html');
    expect(served).toEqual([]);
  });

  test('/api/workspaces/:id/invitations dispatches to the owner-only API behind the gate, never proxied', async () => {
    workspaceRecord = { id: 'ws_abc' }; // a visible record that does NOT carry the caller as owner
    const res = await worker.fetch(
      new Request('https://app.cedarpad.com/api/workspaces/ws_abc/invitations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'a@b.co' }),
      }),
      env,
    );
    expect(res.status).toBe(403); // routed + access-checked (owner-only), not 404/405/login
    expect(served).toEqual([]);
  });
});

// ADR-0022 decision 9: the purge is a door of its own, behind the gate and owner-only.
// Routing proof only — what it reclaims lives in shell.test.ts / record-store.test.ts.
describe('record purge dispatch (#364)', () => {
  test('/api/workspaces/:id/records/purge dispatches to the owner-only purge, never proxied', async () => {
    workspaceRecord = { id: 'ws_abc' }; // visible to the caller, but NOT owned by them
    const res = await worker.fetch(
      new Request('https://app.cedarpad.com/api/workspaces/ws_abc/records/purge', { method: 'POST' }),
      env,
    );
    expect(res.status).toBe(403); // routed + owner-checked, not 404/405/login
    expect(served).toEqual([]);
  });
});

// PRD #220 slice 2: the share-links API is edge-only and behind the gate. Routing proof
// only — the handler's member checks/mint/revoke behavior lives in share-links-api.test.ts.
describe('share-links dispatch (#220)', () => {
  test('/api/canvases/:id/share-links dispatches to the edge API (unknown canvas ⇒ its 404), never proxied', async () => {
    canvasRecord = null;
    const res = await worker.fetch(
      new Request('https://app.cedarpad.com/api/canvases/cv_ghost/share-links', { method: 'POST' }),
      env,
    );
    expect(res.status).toBe(404); // the handler's own JSON 404 — routed, not fallthrough-proxied
    expect(((await res.json()) as { error: string }).error).toBe('canvas not found');
    expect(served).toEqual([]);
  });

  test('UNAUTHENTICATED share-links hit gets the login page, never the handler or a container', async () => {
    session = null;
    const res = await GET('/api/canvases/cv_1/share-links');
    expect(res.headers.get('content-type') ?? '').toContain('text/html');
    expect(served).toEqual([]);
    session = { user: { id: 'u_1' } };
  });
});

// PRD #220 slice 3: the guest door is pre-gate like /invite — the link id is the credential.
// Full mint behavior lives in guest-session.test.ts; this is the routing proof.
describe('share door dispatch (#220)', () => {
  test('UNAUTHENTICATED /share/<linkId> reaches the door (unknown link ⇒ its own 404), never login, never a container', async () => {
    session = null;
    const res = await GET('/share/sl_unknown');
    expect(res.status).toBe(404); // the door's "link not found" — NOT the login page
    expect(await res.text()).toBe('link not found');
    expect(served).toEqual([]);
    session = { user: { id: 'u_1' } };
  });
});

// PRD #220 slice 4: a guest session (signed cs_guest cookie) passes the gate ONLY inside
// decideGuestGate's per-canvas allowlist, with the link row re-checked every request.
// The pure allow/deny table lives in guest-gate.test.ts; these prove the WIRING — what
// actually reaches serveWorkspace/ASSETS vs. the login page.
describe('guest session gate (#220)', () => {
  const GUEST = { linkId: 'sl_live', canvasId: 'cv_g', workspaceId: 'ws_g', guestChat: false };
  let cookie = '';
  beforeAll(async () => {
    cookie = `cs_guest=${await mintGuestCookie('test-secret-at-least-32-characters-long!!', GUEST)}`;
  });
  const guestFetch = (path: string, init?: RequestInit) =>
    worker.fetch(
      new Request(`https://app.cedarpad.com${path}`, {
        ...init,
        headers: { ...(init?.headers as Record<string, string>), cookie },
      }),
      env,
    );

  test("a live guest cookie reaches the link's own pad — proxied to the LINK's workspace container, stamped x-guest-canvas", async () => {
    session = null;
    shareLinkRow = { id: 'sl_live', canvasId: 'cv_g' };
    servedGuestCanvasHeaders = [];
    const res = await guestFetch('/w/ws_g/canvas/cv_g/pad', { headers: { 'x-guest-canvas': 'cv_spoofed' } });
    expect(await res.text()).toBe('pad-html');
    expect(served).toEqual([resolve({ id: 'ws_g' })]);
    // The edge OVERWRITES the confinement header — a client-sent value never survives.
    expect(servedGuestCanvasHeaders).toEqual(['cv_g']);
  });

  // A guest has no addressable identity — their per-browser id lives in localStorage and
  // never reaches the edge — so there is nothing truthful to stamp. The guest proxy returns
  // before the authenticated strip block, so a client-sent value would otherwise ride
  // through and let a guest name a MEMBER as the target of a page switch.
  test('a guest cannot forge x-canvas-viewer: the edge deletes it on the way in', async () => {
    session = null;
    shareLinkRow = { id: 'sl_live', canvasId: 'cv_g' };
    servedViewerHeaders = [];
    await guestFetch('/w/ws_g/canvas/cv_g/pad', { headers: { 'x-canvas-viewer': 'u_member' } });
    expect(servedViewerHeaders).toEqual([null]);
  });

  // Nor a member as author: a guest's writes carry the LINK's mark, never a member's id, and
  // never the link id itself (it is the capability, and an author is readable in a history).
  test('a guest cannot forge x-canvas-author: the edge writes the link mark over it', async () => {
    session = null;
    shareLinkRow = { id: 'sl_live', canvasId: 'cv_g' };
    servedAuthorHeaders = [];
    await guestFetch('/w/ws_g/canvas/cv_g/pad', { headers: { 'x-canvas-author': 'u_member' } });
    expect(servedAuthorHeaders).toEqual([await guestAuthor('sl_live')]);
    expect(servedAuthorHeaders[0]).toMatch(/^guest:[0-9a-f]{12}$/);
    expect(servedAuthorHeaders[0]).not.toContain('sl_live');
  });

  test("a guest cannot send a member's list of canvases: the edge deletes it on the way in", async () => {
    session = null;
    shareLinkRow = { id: 'sl_live', canvasId: 'cv_g' };
    servedAllowedHeaders = [];
    await guestFetch('/w/ws_g/canvas/cv_g/pad', { headers: { 'x-canvas-allowed': JSON.stringify(['cv_hidden']) } });
    expect(servedAllowedHeaders).toEqual([null]);
  });

  test('the Shell SPA serves in guest mode; canvas API proxies only when addressed to the guest canvas', async () => {
    session = null;
    shareLinkRow = { id: 'sl_live', canvasId: 'cv_g' };
    const spa = await guestFetch('/');
    expect(await spa.text()).toBe('asset');
    // #297: `/api/canvas` went with the old wire. The library READ is the surviving
    // canvas-addressed bridge op a guest may proxy.
    const api = await guestFetch('/api/components', { headers: { 'x-canvas-id': 'cv_g' } });
    expect(await api.text()).toBe('pad-html');
    const wrong = await guestFetch('/api/components', { headers: { 'x-canvas-id': 'cv_other' } });
    expect(wrong.headers.get('content-type') ?? '').toContain('text/html'); // login page
  });

  // A module a guest wrote is the guests' to use as any: their session reaches that canvas and
  // nothing else. Any component route past the one-segment module name stays the gate's to
  // deny, whatever the link grants (the removed approval was one such route).
  test('a guest is served a module of its canvas; a deeper component route is denied even to the widest link', async () => {
    session = null;
    shareLinkRow = { id: 'sl_live', canvasId: 'cv_g', guestChat: true, guestHuddle: true, guestEditCanvas: true, guestEditSource: true } as never;
    served = [];
    const module = await guestFetch('/src/canvas-cv_g/components/Card.tsx?r=1&n=1');
    expect(await module.text()).toBe('pad-html');
    expect(served).toHaveLength(1);
    const deeper = await guestFetch('/api/components/Card/approve', { method: 'POST', headers: { 'x-canvas-id': 'cv_g', origin: 'https://app.cedarpad.com', 'content-type': 'application/json' }, body: JSON.stringify({ rev: 1 }) });
    expect(deeper.headers.get('content-type') ?? '').toContain('text/html'); // login page
    expect(served).toHaveLength(1);
    shareLinkRow = { id: 'sl_live', canvasId: 'cv_g' };
  });

  test('denied surfaces (another pad, the canvas list) get the login page, never a container', async () => {
    session = null;
    shareLinkRow = { id: 'sl_live', canvasId: 'cv_g' };
    served = [];
    for (const p of ['/w/ws_g/canvas/cv_other/pad', '/api/canvases']) {
      const res = await guestFetch(p);
      expect(res.headers.get('content-type') ?? '').toContain('text/html');
    }
    expect(served).toEqual([]);
  });

  test('GET /api/guest-session answers the guest scope for guests and null for members — never proxied', async () => {
    session = null;
    shareLinkRow = { id: 'sl_live', canvasId: 'cv_g' };
    served = [];
    const guestRes = await guestFetch('/api/guest-session');
    // #320: the probe answers the capabilities the gate itself decided from, so the pad
    // can only ever hide affordances the server would refuse — never grant one.
    expect(await guestRes.json()).toEqual({
      canvasId: 'cv_g',
      workspaceId: 'ws_g',
      guestChat: false,
      guestHuddle: false,
      capabilities: { interact: false, editCanvas: false, editSource: false, chat: false, huddle: false },
    });
    session = { user: { id: 'u_1' } };
    const memberRes = await GET('/api/guest-session');
    expect(await memberRes.json()).toBeNull();
    expect(served).toEqual([]);
  });

  test('a REVOKED link kills the session mid-flight: the same cookie now gets the login page', async () => {
    session = null;
    shareLinkRow = null; // revoked/deleted — getActiveShareLink resolves null
    served = [];
    const res = await guestFetch('/w/ws_g/canvas/cv_g/pad');
    expect(res.headers.get('content-type') ?? '').toContain('text/html');
    expect(served).toEqual([]);
  });

  test('a tampered cookie is no session at all — login page', async () => {
    session = null;
    shareLinkRow = { id: 'sl_live', canvasId: 'cv_g' };
    served = [];
    const res = await worker.fetch(
      new Request('https://app.cedarpad.com/w/ws_g/canvas/cv_g/pad', {
        headers: { cookie: `${cookie}x` },
      }),
      env,
    );
    expect(res.headers.get('content-type') ?? '').toContain('text/html');
    expect(served).toEqual([]);
    session = { user: { id: 'u_1' } };
  });
});

beforeEach(() => {
  session = { user: { id: 'u_1' } };
  workspaceRecord = null;
  canvasRecord = null;
  served = [];
  servedReqs = [];
  servedMcpTokenHeaders = [];
  servedContainer = [];
  assets = [];
  mcpTokensByWorkspace = {};
});

// THE invariant of PRD #103: browsing the Shell must never wake (or bill) a container.
// The whole point of the pad iframe is that mounting it is the ONLY thing that does.
describe('GET / — the Shell SPA, served from ASSETS without waking the container', () => {
  test('an authenticated `/` serves the shell build and NEVER calls serveWorkspace', async () => {
    const res = await GET('/');

    expect(res.status).toBe(200);
    expect(assets).toEqual(['/']);
    expect(served).toEqual([]);
  });

  test('a workspace selection does not change that — `/` is the shell, not the container', async () => {
    const res = await worker.fetch(
      new Request('https://app.cedarpad.com/', { headers: { cookie: 'cs_workspace=ws_abc' } }),
      env,
    );

    expect(res.status).toBe(200);
    expect(assets).toEqual(['/']);
    expect(served).toEqual([]);
  });

  // Regression: `/` MUST ask ASSETS for '/' itself, never the explicit '/index.html' path.
  // Workers static-assets' default html_handling 307s that explicit filename to '/', and a
  // handler that just returns whatever ASSETS gives back turns that into an infinite
  // redirect loop in a real browser (this shipped to prod once — ERR_TOO_MANY_REDIRECTS).
  test('`/` never asks ASSETS for the explicit /index.html path (the redirect-loop regression)', async () => {
    const res = await GET('/');

    expect(assets).not.toContain('/index.html');
    expect(res.status).not.toBe(307);
    expect(res.headers.get('location')).toBeNull();
  });

  test('the shell’s built assets come from ASSETS, unrewritten', async () => {
    await GET('/assets/main-a1b2c3.js');

    expect(assets).toEqual(['/assets/main-a1b2c3.js']);
    expect(served).toEqual([]);
  });

  test('UNAUTHENTICATED `/` is the login page, not the shell', async () => {
    session = null;

    const res = await GET('/');

    expect(res.status).toBe(401);
    expect(assets).toEqual([]);
    expect(served).toEqual([]);
  });

  // PRD #354 story 29 (ADR-0022, #363): listing the component library is answered HERE from
  // Records plus the bundled platform manifest. It used to fall through to the container,
  // which can mean cold-booting one — 30–120s and real money — to list a few kilobytes.
  test('GET /api/components is answered at the edge, never proxied to a container', async () => {
    workspaceRecord = { id: 'default' };
    served = [];
    const res = await worker.fetch(
      new Request('https://app.cedarpad.com/api/components', { headers: { cookie: 'cs_workspace=default' } }),
      env,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { components: string[]; details: { name: string; tier: string }[] };
    // The platform tier comes from the manifest bundled with this worker, so the edge can
    // answer it with no filesystem and no container.
    expect(body.components).toContain('MarkdownCard');
    expect(body.details.find((d) => d.name === 'MarkdownCard')?.tier).toBe('base');
    expect(served).toEqual([]);
  });

  // The catch-all fallthrough is what lets the container's vite dev server serve the pad's
  // modules. `/assets/*` is the shell's prefix; vite's are `/src/*`, `/@vite/*`, `/node_modules/*`.
  test('the container’s vite paths still fall through to serveWorkspace', async () => {
    workspaceRecord = { id: 'default' };
    await GET('/src/main.tsx');

    expect(assets).toEqual([]);
    expect(served).toEqual([resolve(DEFAULT_WORKSPACE)]);
  });

  // The Notebook is retired: an old bookmark (the bare surface or any old asset path under it)
  // lands on the canvas, never a 404 and never a container wake.
  test('/notebook and anything under it redirect to the canvas', async () => {
    for (const path of ['/notebook', '/notebook/', '/notebook/assets/main.js']) {
      const res = await GET(path);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('/');
    }
    expect(assets).toEqual([]);
    expect(served).toEqual([]);
  });
});

describe('GET /w/:ws/canvas/:id/pad — serve the Render Pad in place, no redirect', () => {
  test('an owned canvas is proxied to its workspace container with cs_workspace pinned', async () => {
    workspaceRecord = { id: 'ws_abc' };
    canvasRecord = { workspaceId: 'ws_abc' };

    const res = await GET('/w/ws_abc/canvas/cv_1/pad');

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('pad-html');
    expect(served).toEqual([resolve({ id: 'ws_abc' })]);
    // The iframe's URL must stay stable — a 302 would replace it with `/`.
    expect(res.headers.get('location')).toBeNull();
    const cookies = res.headers.getSetCookie().join('\n');
    expect(cookies).toContain('cs_workspace=ws_abc');
    expect(cookies).toContain('HttpOnly');
    expect(cookies).not.toContain('cs_canvas');
  });

  test('the legacy `default` workspace (with its seeded, access-checked row — #179) + canvas resolve to the legacy container', async () => {
    workspaceRecord = { id: 'default' };
    const res = await GET('/w/default/canvas/default/pad');

    expect(res.status).toBe(200);
    expect(served).toEqual([resolve(DEFAULT_WORKSPACE)]);
  });

  test('the `default` workspace WITHOUT a row (non-member) ⇒ 404, never proxied (#179 closes the hole)', async () => {
    workspaceRecord = null;
    const res = await GET('/w/default/canvas/default/pad');

    expect(res.status).toBe(404);
    expect(served).toEqual([]);
  });

  test('a canvas that belongs to another workspace ⇒ 404, never proxied', async () => {
    workspaceRecord = { id: 'ws_abc' };
    canvasRecord = { workspaceId: 'ws_other' };

    const res = await GET('/w/ws_abc/canvas/cv_1/pad');

    expect(res.status).toBe(404);
    expect(served).toEqual([]);
  });

  test('an unknown/non-owned workspace ⇒ 404, never proxied', async () => {
    workspaceRecord = null;
    canvasRecord = { workspaceId: 'ws_abc' };

    const res = await GET('/w/ws_abc/canvas/cv_1/pad');

    expect(res.status).toBe(404);
    expect(served).toEqual([]);
  });

  test('UNAUTHENTICATED ⇒ the login page, never the container (no cold boot)', async () => {
    session = null;
    workspaceRecord = { id: 'ws_abc' };
    canvasRecord = { workspaceId: 'ws_abc' };

    const res = await GET('/w/ws_abc/canvas/cv_1/pad');

    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(served).toEqual([]);
  });
});

// The Inbox is retired: an old `/inbox` bookmark lands on the canvas, behind the gate.
describe('GET /inbox — the retired Inbox redirects to the canvas', () => {
  test('/inbox 302s to / and never wakes a container', async () => {
    const res = await GET('/inbox');

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    expect(served).toEqual([]);
  });

  test('UNAUTHENTICATED ⇒ the login page first', async () => {
    session = null;
    const res = await GET('/inbox');
    expect(res.status).toBe(401);
  });
});

describe('dispatch order regressions', () => {
  // The deep-link must preserve WHICH canvas was asked for. It used to 302 to `/` and let
  // cs_canvas carry the id; with the cookie gone, `/` would serve the DEFAULT canvas.
  test('/w/:ws/canvas/:id (no /pad) 302s to that canvas pad and sets only cs_workspace', async () => {
    workspaceRecord = { id: 'ws_abc' };
    canvasRecord = { workspaceId: 'ws_abc' };

    const res = await GET('/w/ws_abc/canvas/cv_1');

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/w/ws_abc/canvas/cv_1/pad');
    const cookies = res.headers.getSetCookie().join('\n');
    expect(cookies).toContain('cs_workspace=ws_abc');
    expect(cookies).not.toContain('cs_canvas');
    expect(served).toEqual([]);
  });

  test('/health is public', async () => {
    session = null;
    const res = await GET('/health');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  test('/api/buildrev is public and proxies the default workspace', async () => {
    session = null;
    const res = await GET('/api/buildrev');
    expect(res.status).toBe(200);
    expect(served).toEqual([resolve(DEFAULT_WORKSPACE)]);
  });

  // Anyone can poll it, so it must never wake a sleeping sandbox or boot its stack: an anonymous poll would
  // otherwise keep the workspace awake for good. It is served passively; every other request is not.
  test('/api/buildrev is served passively, a pad request is not', async () => {
    servedPassive = [];
    session = null;
    await GET('/api/buildrev');
    expect(servedPassive).toEqual([true]);
    servedPassive = [];
    session = { user: { id: 'u_1' } };
    workspaceRecord = { id: 'default' };
    await GET('/api/chat/chat_1/transcript');
    expect(servedPassive).toEqual([false]);
  });
});

// ADR-0013 train 2 (#176): the same-origin chat send (the pad's <ChatView>) falls through to
// this bottom proxy — it must attach the workspace's connected external-MCP tokens.
const POST = (path: string) => worker.fetch(new Request(`https://app.cedarpad.com${path}`, { method: 'POST' }), env);

describe('the same-origin chat send attaches the workspace’s connected MCP tokens (ADR-0013 train 2)', () => {
  beforeEach(() => {
    workspaceRecord = { id: 'default' };
  });

  test('a connected token attaches x-mcp-tokens to the proxied send', async () => {
    mcpTokensByWorkspace = { default: { ledgerbot: 'tok_default' } };
    await POST('/api/chat/chat_1/send');
    expect(servedMcpTokenHeaders).toEqual([JSON.stringify({ ledgerbot: 'tok_default' })]);
  });

  test('no connected token ⇒ no header at all', async () => {
    await POST('/api/chat/chat_1/send');
    expect(servedMcpTokenHeaders).toEqual([null]);
  });

  test('a non-send request never attaches the header even if the workspace has a token', async () => {
    mcpTokensByWorkspace = { default: { ledgerbot: 'tok_default' } };
    await GET('/api/chat/chat_1/transcript');
    expect(servedMcpTokenHeaders).toEqual([null]);
  });
});

// x-canvas-viewer decides whose screen select_page may move. The edge is its only writer:
// stamped on a send (and the canvas stream), stripped everywhere else, and a client-sent value
// always loses — a member must not be able to aim an agent at a colleague's view.
describe('the edge owns x-canvas-viewer', () => {
  beforeEach(() => {
    workspaceRecord = { id: 'default' };
  });

  const SEND = (headers: Record<string, string>) =>
    worker.fetch(new Request('https://app.cedarpad.com/api/chat/chat_1/send', { method: 'POST', headers }), env);

  test('a CLIENT-SENT viewer never reaches the container; the edge stamps the gated user instead', async () => {
    servedViewerHeaders = [];
    await SEND({ 'x-canvas-viewer': 'u_victim' });
    expect(servedViewerHeaders).toEqual(['u_1']);
  });

  test('a non-send request carries no viewer at all, even when the client supplies one', async () => {
    servedViewerHeaders = [];
    await worker.fetch(
      new Request('https://app.cedarpad.com/api/chat/chat_1/transcript', { headers: { 'x-canvas-viewer': 'u_victim' } }),
      env,
    );
    expect(servedViewerHeaders).toEqual([null]);
  });
});

// x-canvas-author is who a write is BY (attribution for the Record it lands). The edge is its
// only writer: stamped on every member write, and a client-sent value always loses.
describe('the edge owns x-canvas-author', () => {
  beforeEach(() => {
    workspaceRecord = { id: 'default' };
  });

  test('a member write carries the gated user as author, whatever the client claimed', async () => {
    servedAuthorHeaders = [];
    await worker.fetch(
      new Request('https://app.cedarpad.com/api/components/Card', { method: 'PUT', headers: { 'x-canvas-author': 'u_victim' } }),
      env,
    );
    expect(servedAuthorHeaders).toEqual(['u_1']);
  });

  test('a read carries no author, even when the client supplies one', async () => {
    servedAuthorHeaders = [];
    await worker.fetch(
      new Request('https://app.cedarpad.com/api/chat/chat_1/transcript', { headers: { 'x-canvas-author': 'u_victim' } }),
      env,
    );
    expect(servedAuthorHeaders).toEqual([null]);
  });
});

// A member's answer to a confirm card decides what their agent may do as them, so the edge takes it
// only from this site's own page, with a JSON body. What
// the bridge does with an answer (who may give it) is tested in server/tainted-chat.test.ts.
describe('the confirm answer comes from this site’s own page', () => {
  beforeEach(() => {
    workspaceRecord = { id: 'default' };
    served = [];
  });
  const body = JSON.stringify({ id: 'c1', allow: true });
  const answer = (headers: Record<string, string>) =>
    worker.fetch(new Request('https://app.cedarpad.com/api/chat/chat_1/confirm', { method: 'POST', headers, body }), env);
  const OWN = { origin: 'https://app.cedarpad.com', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };

  test('this site, JSON: reaches the bridge, stamped with the member as author', async () => {
    servedAuthorHeaders = [];
    const res = await answer(OWN);
    expect(res.status).toBe(200);
    expect(served).toHaveLength(1);
    expect(servedAuthorHeaders).toEqual(['u_1']);
  });

  test('another site, no Origin and no Sec-Fetch-Site, or a body that is not JSON: 403, and the bridge is never asked', async () => {
    for (const headers of [
      { ...OWN, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      { ...OWN, 'sec-fetch-site': 'cross-site' },
      { 'content-type': 'application/json' },
      { ...OWN, 'content-type': 'text/plain' },
      { origin: 'https://app.cedarpad.com', 'sec-fetch-site': 'same-origin' },
    ]) {
      expect((await answer(headers)).status, JSON.stringify(headers)).toBe(403);
    }
    expect(served).toEqual([]);
  });

  test('the check is for the answer only: a send and a transcript read are not held to it', async () => {
    expect((await worker.fetch(new Request('https://app.cedarpad.com/api/chat/chat_1/transcript'), env)).status).toBe(200);
    expect(served).toHaveLength(1);
  });
});

// x-canvas-exposed tells the bridge that a send's canvas has (or had) a share link letting a guest
// write text the agent will read, so the turn is tainted (confirms outward tools). The edge is its
// only writer: stamped on a chat send for such a canvas, and a client-sent value never survives.
// Whether the link is live is not asked: the lookup (canvasIsExposed) counts a revoked one, and
// its own test (web-poc share-links.test.ts) pins that against a real DB.
describe('the edge owns x-canvas-exposed', () => {
  beforeEach(() => {
    workspaceRecord = { id: 'default' };
    canvasRecord = { workspaceId: 'default', visibility: 'workspace', createdBy: 'u_1' } as never;
    exposedCanvases = new Set();
    exposedAsked = [];
    servedExposedHeaders = [];
  });
  afterAll(() => {
    exposedCanvases = new Set();
    canvasRecord = null;
  });

  const send = (headers: Record<string, string> = {}) =>
    worker.fetch(new Request('https://app.cedarpad.com/api/chat/chat_1/send', { method: 'POST', headers }), env);

  test('a send on a canvas with a share link is stamped, and the lookup is for the canvas the send names', async () => {
    exposedCanvases = new Set(['cv_shared']);
    await send({ 'x-canvas-id': 'cv_shared' });
    expect(servedExposedHeaders).toEqual(['1']);
    expect(exposedAsked).toEqual(['cv_shared']);
  });

  test('a send on a canvas with no link is not stamped', async () => {
    exposedCanvases = new Set(['cv_shared']);
    await send({ 'x-canvas-id': 'cv_plain' });
    expect(servedExposedHeaders).toEqual([null]);
  });

  test('an unaddressed send is the default canvas, and that is the one asked about', async () => {
    exposedCanvases = new Set(['default']);
    await send();
    expect(exposedAsked).toEqual(['default']);
    expect(servedExposedHeaders).toEqual(['1']);
  });

  test('a CLIENT-SENT copy never reaches the container: not on a send for an unexposed canvas', async () => {
    await send({ 'x-canvas-id': 'cv_plain', 'x-canvas-exposed': '1' });
    expect(servedExposedHeaders).toEqual([null]);
  });

  test('nor on a request that is not a send (a taint on a chat is only ever set by a send)', async () => {
    exposedCanvases = new Set(['cv_shared']);
    await worker.fetch(
      new Request('https://app.cedarpad.com/api/chat/chat_1/transcript', { headers: { 'x-canvas-id': 'cv_shared', 'x-canvas-exposed': '1' } }),
      env,
    );
    await worker.fetch(
      new Request('https://app.cedarpad.com/api/components/Card', { method: 'PUT', headers: { 'x-canvas-id': 'cv_plain', 'x-canvas-exposed': '1' } }),
      env,
    );
    expect(servedExposedHeaders).toEqual([null, null]);
    expect(exposedAsked).toEqual([]); // no lookup is spent on what it cannot taint
  });

  test('a guest request cannot forge it either', async () => {
    session = null;
    shareLinkRow = { id: 'sl_exp', canvasId: 'cv_g', guestChat: true } as never;
    const cookie = `cs_guest=${await mintGuestCookie('test-secret-at-least-32-characters-long!!', { linkId: 'sl_exp', canvasId: 'cv_g', workspaceId: 'ws_g', guestChat: true })}`;
    await worker.fetch(
      new Request('https://app.cedarpad.com/api/chat/chat_1/send', { method: 'POST', headers: { cookie, 'x-canvas-exposed': '1', 'x-canvas-id': 'cv_g' } }),
      env,
    );
    expect(servedExposedHeaders).toEqual([null]); // the bridge taints a guest's own send by x-guest-canvas
    session = { user: { id: 'u_1' } };
    shareLinkRow = null;
  });
});

// A request that reaches the container names its canvas (`x-canvas-id`, else `?canvas=`), and the
// container does not know who is asking. A workspace the session belongs to is not enough: the
// canvas named has to be one the session may read, so someone's private canvas, another
// workspace's canvas and an id nobody registered are refused here, the way the pad route does.
describe('the container proxy serves only a canvas the session may read', () => {
  const MEMBERS: Record<string, string[]> = { ws_mine: ['u_1', 'u_2'] };
  const byMembership: typeof realGetWorkspace = (_db, workspaceId, userId) =>
    Promise.resolve((MEMBERS[workspaceId]?.includes(userId) ? { id: workspaceId } : null) as never);
  let previous: typeof realGetWorkspace;
  beforeAll(() => {
    previous = getWorkspaceImpl;
    getWorkspaceImpl = byMembership;
  });
  afterAll(() => {
    getWorkspaceImpl = previous;
  });

  const asMember = (path: string, init: RequestInit = {}) =>
    worker.fetch(
      new Request(`https://app.cedarpad.com${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), cookie: 'cs_workspace=ws_mine' } }),
      env,
    );

  const ROUTES: Array<[string, string, (canvas: string) => [string, RequestInit]]> = [
    ['a canvas read, by header', 'GET', (c) => ['/api/canvas', { headers: { 'x-canvas-id': c } }]],
    ['a canvas read, by query', 'GET', (c) => [`/api/canvas?canvas=${c}`, {}]],
    ['a component write', 'PUT', (c) => ['/api/components/Card', { method: 'PUT', headers: { 'x-canvas-id': c } }]],
    ['a chat send', 'POST', (c) => ['/api/chat/chat_1/send', { method: 'POST', headers: { 'x-canvas-id': c } }]],
  ];

  for (const [what, , request] of ROUTES) {
    test(`${what}: a private canvas of another member is 404 and never proxied`, async () => {
      canvasRecord = { workspaceId: 'ws_mine', visibility: 'private', createdBy: 'u_2' } as never;
      const [path, init] = request('cv_private');
      const res = await asMember(path, init);
      expect(res.status).toBe(404);
      expect(served).toEqual([]);
    });

    test(`${what}: a canvas registered to another workspace is 404 and never proxied`, async () => {
      canvasRecord = { workspaceId: 'ws_theirs', visibility: 'workspace', createdBy: 'u_2' } as never;
      const [path, init] = request('cv_elsewhere');
      expect((await asMember(path, init)).status).toBe(404);
      expect(served).toEqual([]);
    });

    test(`${what}: an id nobody registered is 404 and never proxied`, async () => {
      canvasRecord = null;
      const [path, init] = request('cv_nobody');
      expect((await asMember(path, init)).status).toBe(404);
      expect(served).toEqual([]);
    });

    test(`${what}: the session's own private canvas is proxied`, async () => {
      canvasRecord = { workspaceId: 'ws_mine', visibility: 'private', createdBy: 'u_1' } as never;
      const [path, init] = request('cv_mine');
      expect((await asMember(path, init)).status).toBe(200);
      expect(served).toHaveLength(1);
    });

    test(`${what}: a workspace-visible canvas is proxied`, async () => {
      canvasRecord = { workspaceId: 'ws_mine', visibility: 'workspace', createdBy: 'u_2' } as never;
      const [path, init] = request('cv_shared');
      expect((await asMember(path, init)).status).toBe(200);
      expect(served).toHaveLength(1);
    });
  }

  test('a request that names no canvas, or the legacy `default` canvas, needs no registry row', async () => {
    canvasRecord = null;
    expect((await asMember('/api/canvas')).status).toBe(200);
    expect((await asMember('/api/canvas', { headers: { 'x-canvas-id': 'default' } })).status).toBe(200);
    expect(served).toHaveLength(2);
  });
  // The workspace owner reads what members read: another member's private canvas is not theirs to
  // open, whoever asks (the owner only manages it from the rail).
  test("the workspace's owner is refused another member's private canvas too", async () => {
    getWorkspaceImpl = (_db, workspaceId, userId) =>
      Promise.resolve((workspaceId === 'ws_mine' ? { id: workspaceId, ownerUserId: userId } : null) as never);
    canvasRecord = { workspaceId: 'ws_mine', visibility: 'private', createdBy: 'u_2' } as never;
    expect((await asMember('/api/canvas', { headers: { 'x-canvas-id': 'cv_private' } })).status).toBe(404);
    expect(served).toEqual([]);
    getWorkspaceImpl = byMembership;
  });

  // A canvas from before the registry recorded creators is workspace-visible to every member.
  test('a canvas with no recorded creator is proxied', async () => {
    canvasRecord = { workspaceId: 'ws_mine', visibility: 'workspace', createdBy: null } as never;
    expect((await asMember('/api/canvas', { headers: { 'x-canvas-id': 'cv_old' } })).status).toBe(200);
    expect(served).toHaveLength(1);
  });

  // `x-canvas-id` is read before `?canvas=`, the bridge's own order: the header is what gets checked.
  test('the header wins over the query', async () => {
    const rows: Record<string, unknown> = {
      cv_private: { workspaceId: 'ws_mine', visibility: 'private', createdBy: 'u_2' },
      cv_shared: { workspaceId: 'ws_mine', visibility: 'workspace', createdBy: 'u_2' },
    };
    const before = getCanvasImpl;
    getCanvasImpl = ((_db: unknown, id: string) => Promise.resolve(rows[id] ?? null)) as never;
    expect((await asMember('/api/canvas?canvas=cv_shared', { headers: { 'x-canvas-id': 'cv_private' } })).status).toBe(404);
    expect((await asMember('/api/canvas?canvas=cv_private', { headers: { 'x-canvas-id': 'cv_shared' } })).status).toBe(200);
    expect(served).toHaveLength(1);
    getCanvasImpl = before;
  });

  // Chats name no canvas on the wire, so the edge tells the container which canvases this session
  // may open, from the session and over whatever the client sent.
  test('a chat request carries the canvases the session may open, whatever the client sent', async () => {
    queryRows = [
      { id: 'cv_shared', workspaceId: 'ws_mine', visibility: 'workspace', createdBy: 'u_2' },
      { id: 'cv_hidden', workspaceId: 'ws_mine', visibility: 'private', createdBy: 'u_2' },
      { id: 'cv_own', workspaceId: 'ws_mine', visibility: 'private', createdBy: 'u_1' },
    ];
    servedAllowedHeaders = [];
    servedHiddenHeaders = [];
    await asMember('/api/chat/chat_1/transcript', { headers: { 'x-canvas-allowed': JSON.stringify(['cv_hidden']), 'x-canvas-hidden': JSON.stringify(['cv_own']) } });
    queryRows = [];
    expect(servedAllowedHeaders).toHaveLength(1);
    expect(JSON.parse(servedAllowedHeaders[0] as string)).toEqual(['default', 'cv_shared', 'cv_own']);
    // The ones private to someone else go to the container, over whatever the client sent.
    expect(servedHiddenHeaders.map((h) => JSON.parse(h as string))).toEqual([['cv_hidden']]);
  });

  test('a request that is not a chat request carries no list, and a client-sent one is dropped', async () => {
    servedAllowedHeaders = [];
    servedHiddenHeaders = [];
    await asMember('/api/canvas', { headers: { 'x-canvas-allowed': JSON.stringify(['cv_hidden']), 'x-canvas-hidden': '[]' } });
    expect(servedAllowedHeaders).toEqual([null]);
    expect(servedHiddenHeaders).toEqual([null]);
  });

});

// The cs_workspace cookie is a SELECTION, not a credential: it is unsigned, and no cookie at
// all selects `default`. The container is identity-blind (shared/bridge-wire.ts), so the
// proxy at the bottom of the Worker is the only place that can ask whether THIS session may
// reach the workspace it names. One case per family of request that travels that proxy.
describe('the container proxy serves only a workspace the session belongs to', () => {
  // Access by (workspace, user), the shape of the real lookup, so a test can hold a session
  // that belongs to one workspace while its cookie names another.
  const MEMBERS: Record<string, string[]> = { ws_mine: ['u_1'], ws_theirs: ['u_2'], default: ['u_2'] };
  const byMembership: typeof realGetWorkspace = (_db, workspaceId, userId) =>
    Promise.resolve((MEMBERS[workspaceId]?.includes(userId) ? { id: workspaceId } : null) as never);
  let previous: typeof realGetWorkspace;
  beforeAll(() => {
    previous = getWorkspaceImpl;
    getWorkspaceImpl = byMembership;
  });
  afterAll(() => {
    getWorkspaceImpl = previous;
  });

  const as = (cookie: string | null, path: string, init: RequestInit = {}) =>
    worker.fetch(
      new Request(`https://app.cedarpad.com${path}`, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), ...(cookie ? { cookie: `cs_workspace=${cookie}` } : {}) },
      }),
      env,
    );

  const FAMILIES: Array<[string, string, RequestInit]> = [
    ['the pad’s modules', '/src/main.tsx', {}],
    ['a canvas read', '/api/canvas', { headers: { 'x-canvas-id': 'cv_theirs' } }],
    ['a canvas write', '/api/canvas/shapes/create', { method: 'POST', headers: { 'x-canvas-id': 'cv_theirs' } }],
    ['a component’s source', '/api/components/Card', { headers: { 'x-canvas-id': 'cv_theirs' } }],
    ['a component write', '/api/components/Card', { method: 'PUT', headers: { 'x-canvas-id': 'cv_theirs' } }],
    ['a data file write', '/api/components/data/sales.json', { method: 'PUT', headers: { 'x-canvas-id': 'cv_theirs' } }],
    ['the chat stream', '/api/chat/stream', { headers: { accept: 'text/event-stream' } }],
    ['a chat transcript', '/api/chat/chat_1/transcript', {}],
    ['a chat send', '/api/chat/chat_1/send', { method: 'POST' }],
    ['a skill upload', '/api/skills/notes', { method: 'PUT' }],
    ['the voice worker poke', '/api/huddle/ensure', { method: 'POST' }],
    ['the canvas screenshot stream', '/api/canvas/stream', { headers: { accept: 'text/event-stream' } }],
  ];

  for (const [what, path, init] of FAMILIES) {
    test(`${what}: a cookie naming another workspace is 404 and never proxied`, async () => {
      const res = await as('ws_theirs', path, init);
      expect(res.status).toBe(404);
      expect(served).toEqual([]);
    });

    test(`${what}: no cookie does not fall back to a \`default\` the session is not in`, async () => {
      const res = await as(null, path, init);
      expect(res.status).toBe(404);
      expect(served).toEqual([]);
    });

    test(`${what}: the session’s own workspace is proxied to that workspace’s container`, async () => {
      canvasRecord = { workspaceId: 'ws_mine' }; // the canvas these requests name is registered to it
      const res = await as('ws_mine', path, init);
      expect(res.status).toBe(200);
      expect(served).toEqual([resolve({ id: 'ws_mine' })]);
    });
  }

  test('a cookie naming a workspace that does not exist is 404, never proxied', async () => {
    const res = await as('ws_nowhere', '/api/canvas');
    expect(res.status).toBe(404);
    expect(served).toEqual([]);
  });

  test('another workspace’s connected MCP tokens are never read out for a send it is refused', async () => {
    mcpTokensByWorkspace = { ws_theirs: { ledgerbot: 'tok_theirs' }, default: { ledgerbot: 'tok_default' } };
    await as('ws_theirs', '/api/chat/chat_1/send', { method: 'POST' });
    await as(null, '/api/chat/chat_1/send', { method: 'POST' });
    expect(servedMcpTokenHeaders).toEqual([]);
  });

  test('the container debug routes are refused the same way', async () => {
    for (const path of ['/__recycle', '/__bootlog']) {
      expect((await as('ws_theirs', path)).status).toBe(404);
      expect((await as(null, path)).status).toBe(404);
    }
    expect(servedContainer).toEqual([]);
    expect(await (await as('ws_mine', '/__recycle', { method: 'POST' })).text()).toBe('container');
    expect(servedContainer).toEqual([resolve({ id: 'ws_mine' })]);
  });

  // `/__recycle` destroys the container. A GET carries a SameSite=Lax cookie from anywhere (a
  // link or a window a Component opened), so it is a POST from this app's own origin.
  test('/__recycle is a POST from this origin: a GET, another site and a component frame are refused', async () => {
    expect((await as('ws_mine', '/__recycle')).status).toBe(405);
    expect((await as('ws_mine', '/__recycle', { headers: { 'sec-fetch-site': 'none' } })).status).toBe(405);
    const post = (headers: Record<string, string>) => as('ws_mine', '/__recycle', { method: 'POST', headers });
    for (const headers of [
      { origin: 'null', 'sec-fetch-site': 'cross-site' }, // a Component's frame (opaque origin)
      { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      { origin: 'https://other.cedarpad.com', 'sec-fetch-site': 'same-site' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'none' },
      { origin: 'null' },
    ]) {
      expect((await post(headers)).status).toBe(403);
    }
    expect(servedContainer).toEqual([]);
    for (const headers of [{ origin: 'https://app.cedarpad.com', 'sec-fetch-site': 'same-origin' }, {}]) {
      expect(await (await post(headers)).text()).toBe('container');
    }
    expect(servedContainer).toHaveLength(2);
    // The boot log only reads: still a GET, not gated by origin.
    expect((await as('ws_mine', '/__bootlog', { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(200);
  });

  test('a member of `default` with no cookie still lands on the legacy container', async () => {
    session = { user: { id: 'u_2' } };
    const res = await as(null, '/src/main.tsx');
    expect(res.status).toBe(200);
    expect(served).toEqual([resolve(DEFAULT_WORKSPACE)]);
  });

  // A guest's workspace is the one its link's canvas lives in, carried in the SIGNED guest
  // cookie. The selection cookie is not consulted on that path at all.
  test('a guest link pins its canvas’s workspace: the cookie cannot point it at another', async () => {
    session = null;
    shareLinkRow = { id: 'sl_live', canvasId: 'cv_g' };
    const guestCookie = await mintGuestCookie('test-secret-at-least-32-characters-long!!', {
      linkId: 'sl_live',
      canvasId: 'cv_g',
      workspaceId: 'ws_g',
      guestChat: false,
    });
    const guest = (path: string, headers: Record<string, string> = {}) =>
      worker.fetch(
        new Request(`https://app.cedarpad.com${path}`, {
          headers: { ...headers, cookie: `cs_guest=${guestCookie}; cs_workspace=ws_theirs` },
        }),
        env,
      );

    expect(await (await guest('/api/components', { 'x-canvas-id': 'cv_g' })).text()).toBe('pad-html');
    expect(await (await guest('/src/main.tsx')).text()).toBe('pad-html');
    expect(served).toEqual([resolve({ id: 'ws_g' }), resolve({ id: 'ws_g' })]);

    served = [];
    // Naming a canvas of the workspace the cookie points at gets the login page, not a proxy.
    const other = await guest('/api/components', { 'x-canvas-id': 'cv_theirs' });
    expect(other.status).toBe(401);
    expect(await guest('/w/ws_theirs/canvas/cv_theirs/pad').then((r) => r.status)).toBe(401);
    expect(served).toEqual([]);
  });
});

// A non-canonical host 301s to the canonical origin (WEB_ORIGIN), path+query intact. Dynamic
// import — a static one would hoist above the mock.module calls and load the real seams.
const { canonicalRedirect } = await import('./index.ts');

describe('canonicalRedirect', () => {
  const CANON = 'https://app.cedarpad.com';

  test('a non-canonical host redirects to the same path+query on the canonical origin', () => {
    const r = canonicalRedirect(new URL('https://other.cedarpad.com/share/sl_1?x=1'), CANON);
    expect(r?.status).toBe(301);
    expect(r?.headers.get('location')).toBe('https://app.cedarpad.com/share/sl_1?x=1');
  });

  test('canonical host, workers.dev (preview), localhost, and unset origin pass through', () => {
    expect(canonicalRedirect(new URL('https://app.cedarpad.com/x'), CANON)).toBeNull();
    expect(canonicalRedirect(new URL('https://agent-canvas-preview.james-99a.workers.dev/x'), CANON)).toBeNull();
    expect(canonicalRedirect(new URL('http://localhost:8787/x'), CANON)).toBeNull();
    expect(canonicalRedirect(new URL('https://other.cedarpad.com/x'), undefined)).toBeNull();
  });
});
