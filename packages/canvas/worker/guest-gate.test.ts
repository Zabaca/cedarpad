import { describe, expect, test } from 'bun:test';
import type { GuestSession } from './guest-session.ts';
import { decideGuestGate } from './guest-gate.ts';
import { guestCapabilities, NO_GUEST_CAPABILITIES, type GuestCapabilities } from '../shared/guest-capabilities.ts';

// The guest confinement boundary (PRD #220 slice 4, ADR-0015). PURE, like decideGate:
// default-deny with an explicit per-canvas allowlist. Every new edge/bridge route is
// guest-denied until listed here — that's the security model, so this table is the spec.
//
// #320: WHAT a guest is permitted is no longer decided here. The gate is handed the
// capabilities `shared/guest-capabilities.ts` computed from the live link row and answers
// only WHICH ROUTES those capabilities reach. Default-deny is unchanged and untouchable:
// a route absent from the allowlist is denied under EVERY capability set.

const guest: GuestSession = { linkId: 'sl_1', canvasId: 'cv_g', workspaceId: 'ws_g', guestChat: false };
/** The floor: a live link with nothing granted. Most of this file runs against it. */
const nothing = NO_GUEST_CAPABILITIES;

const allow = (pathname: string, method = 'GET', canvas?: string) =>
  decideGuestGate({ pathname, method, canvas: canvas ?? null }, guest, nothing).decision === 'allow';
/** A request URL as the edge sees it: the path and the query the gate is handed apart. */
const allowUrl = (url: string, method = 'GET') => {
  const [pathname = '', search = ''] = url.split('?');
  return decideGuestGate({ pathname, search: search ? `?${search}` : '', method, canvas: null }, guest, nothing).decision === 'allow';
};
const allowWith = (caps: GuestCapabilities, pathname: string, method = 'GET', canvas?: string) =>
  decideGuestGate({ pathname, method, canvas: canvas ?? null }, guest, caps).decision === 'allow';

describe('decideGuestGate — Shell + pad surface', () => {
  test('the Shell SPA and its assets are allowed (guest mode renders from the same bundle)', () => {
    expect(allow('/')).toBe(true);
    expect(allow('/assets/index-abc.js')).toBe(true);
  });

  test("the guest's own pad route is allowed; any other canvas or workspace is denied", () => {
    expect(allow('/w/ws_g/canvas/cv_g/pad')).toBe(true);
    expect(allow('/w/ws_g/canvas/cv_other/pad')).toBe(false);
    expect(allow('/w/ws_other/canvas/cv_g/pad')).toBe(false);
  });

  test('vite dev-server module paths are allowed GET-only (the pad cannot boot without them)', () => {
    // /shared/* is a real import prefix of the pad app (chat-store.ts, dock-messages.ts) —
    // its 401 broke the whole module graph for guests in prod (2026-07-16).
    for (const p of ['/src/App.tsx', '/shared/chat-store.ts', '/@vite/client', '/@fs/x/node_modules/y/index.js', '/@id/y', '/node_modules/react/index.js', '/@react-refresh']) {
      expect(allow(p)).toBe(true);
      expect(allow(p, 'POST')).toBe(false);
    }
  });
});

describe('decideGuestGate — canvas API, scoped by the x-canvas-id the client stamps', () => {
  test("the component library READS are allowed when addressed to the guest's canvas", () => {
    expect(allow('/api/components', 'GET', 'cv_g')).toBe(true);
    expect(allow('/api/components/MyCard', 'GET', 'cv_g')).toBe(true);
    expect(allow('/api/components/data/MyCard', 'GET', 'cv_g')).toBe(true);
  });

  // ADR-0019 / #297. The two guest doors used to disagree: #294 made the guest's sync
  // WebSocket read-only at the protocol level, while these bridge routes stayed allowlisted
  // and — since #305 — wrote to the room under the CONTAINER's service credential. Retiring
  // the routes and de-allowlisting them had to happen together, or the allowlist would
  // authorize a guest to reach a 404 (the mistake #293 avoided for presence).
  test('every canvas WRITE on the old wire is denied, addressed or not', () => {
    for (const [p, m] of [
      ['/api/canvas/shapes', 'POST'],
      ['/api/canvas/shapes/create', 'POST'],
      ['/api/canvas/shapes/update', 'POST'],
      ['/api/canvas/delete', 'POST'],
      ['/api/components/place', 'POST'],
      ['/api/components/call', 'POST'],
      // Executable component source that hot-reloads into MEMBERS' browsers. Denied on a
      // link that does not grant `guest_edit_source` (#320) — see the capability block below.
      ['/api/components/MyCard', 'PUT'],
      ['/api/components/data/MyCard', 'PUT'],
    ] as const) {
      expect(allow(p, m, 'cv_g')).toBe(false);
    }
  });

  // #320. The canvas-document writes above stay dead under EVERY capability: a guest who
  // may edit does it on the sync socket, as themselves, not through an HTTP route the
  // container would author on their behalf. That was the #297 bug and re-opening these
  // would reintroduce it.
  test('no capability re-opens the retired canvas-write routes', () => {
    const everything = guestCapabilities({
      guestChat: true,
      guestHuddle: true,
      guestInteract: true,
      guestEdit: true,
      guestEditSource: true,
    });
    for (const [p, m] of [
      ['/api/canvas/shapes', 'POST'],
      ['/api/canvas/shapes/create', 'POST'],
      ['/api/canvas/shapes/update', 'POST'],
      ['/api/canvas/delete', 'POST'],
      ['/api/components/place', 'POST'],
      ['/api/components/call', 'POST'],
      ['/api/canvas/clear', 'POST'],
      // Component DATA files (`write_data` parity) are authoring, not interaction: nothing
      // in #320 grants them, so default-deny keeps them shut.
      ['/api/components/data/MyCard', 'PUT'],
    ] as const) {
      expect(allowWith(everything, p, m, 'cv_g')).toBe(false);
    }
  });

  // The one write surface #320 re-opens on this door. Own/canvas-scoped tier only — the
  // TIER is filesystem state the gate cannot see, so the bridge refuses a shared module;
  // the gate's job is that the route is unreachable without the grant at all.
  test('guest_edit_source re-opens PUT /api/components/:module — and nothing else', () => {
    const src = guestCapabilities({ guestEditSource: true });
    expect(allowWith(src, '/api/components/MyCard', 'PUT', 'cv_g')).toBe(true);
    expect(allowWith(src, '/api/components/MyCard', 'PUT', 'cv_other')).toBe(false);
    expect(allowWith(src, '/api/components/MyCard', 'PUT')).toBe(false);
    expect(allowWith(src, '/api/components/data/MyCard', 'PUT', 'cv_g')).toBe(false);
    // Still the workspace-shared tier, still outside the invite.
    expect(allowWith(src, '/api/components/promote', 'POST', 'cv_g')).toBe(false);
    expect(allowWith(src, '/api/components/adopt', 'POST', 'cv_g')).toBe(false);
    expect(allowWith(src, '/api/components/promote', 'PUT', 'cv_g')).toBe(false);
    expect(allowWith(src, '/api/components/adopt', 'PUT', 'cv_g')).toBe(false);
    expect(allowWith(src, '/api/components/place', 'PUT', 'cv_g')).toBe(false);
    expect(allowWith(src, '/api/components/call', 'PUT', 'cv_g')).toBe(false);
    // Approving a held Component is a member's decision (worker/held-components.ts): the
    // grant to write source is never a grant to let it run for members.
    expect(allowWith(src, '/api/components/MyCard/approve', 'POST', 'cv_g')).toBe(false);
    // Nor the container's own "write this file again from the store", which the edge asks
    // on a member's approval.
    expect(allowWith(src, '/api/components/MyCard/render', 'POST', 'cv_g')).toBe(false);
    // Nor the text of a held version, which the approval card shows a member: a guest reads
    // their own component through the one-segment route their link grants, never this one.
    expect(allowWith(src, '/api/components/MyCard/held-source', 'GET', 'cv_g')).toBe(false);
  });

  // Interaction and canvas editing happen on the sync socket (#320 §4), so neither adds a
  // single route here. Stated as a test because "the capability exists but this door
  // grants nothing for it" is exactly the kind of fact that rots silently.
  test('guest_interact and guest_edit add NO route to this door', () => {
    const sockety = guestCapabilities({ guestInteract: true, guestEdit: true });
    for (const [p, m] of [
      ['/api/components/MyCard', 'PUT'],
      ['/api/components/data/MyCard', 'PUT'],
      ['/api/canvas/shapes/update', 'POST'],
    ] as const) {
      expect(allowWith(sockety, p, m, 'cv_g')).toBe(false);
    }
    // …and take nothing away either.
    expect(allowWith(sockety, '/api/components', 'GET', 'cv_g')).toBe(true);
  });

  // The document reaches a guest over the read-only room connection now (#294), and guest
  // mart authorization reads the room too (#289). Nothing is left for these to serve.
  test('the retired canvas reads on the old wire are no longer allowlisted', () => {
    expect(allow('/api/canvas', 'GET', 'cv_g')).toBe(false);
    expect(allow('/api/canvas/stream', 'GET', 'cv_g')).toBe(false);
  });

  // #293: presence moved onto the sync protocol, so the bridge no longer serves a
  // heartbeat route. Leaving it in the allowlist would authorize a guest to reach a 404
  // — dead authorization, and the kind that quietly outlives the thing it guarded.
  test('the deleted presence heartbeat route is no longer allowlisted', () => {
    expect(allow('/api/canvas/presence', 'POST', 'cv_g')).toBe(false);
  });

  test('the liveness ping is allowed WITHOUT a canvas address (the client sends none — prod 401, 2026-07-16)', () => {
    expect(allow('/api/alive', 'POST')).toBe(true);
    expect(allow('/api/alive', 'POST', 'cv_g')).toBe(true);
  });

  test('the SAME ops addressed to another canvas — or with NO canvas at all — are denied (no default-canvas fallback for guests)', () => {
    expect(allow('/api/components', 'GET', 'cv_other')).toBe(false);
    expect(allow('/api/components', 'GET')).toBe(false);
    expect(allow('/api/components/MyCard', 'GET', 'cv_other')).toBe(false);
    expect(allow('/api/components/MyCard', 'GET')).toBe(false);
  });

  test('cross-canvas blast radius is denied even correctly addressed: promote/adopt (shared tier), clear (destructive)', () => {
    expect(allow('/api/components/promote', 'POST', 'cv_g')).toBe(false);
    expect(allow('/api/components/adopt', 'POST', 'cv_g')).toBe(false);
    expect(allow('/api/canvas/clear', 'POST', 'cv_g')).toBe(false);
  });
});

describe('decideGuestGate — everything else is denied by default', () => {
  test('workspace/registry/inbox/admin/jobs/dev-agent/skills/chat surfaces are denied', () => {
    for (const p of [
      '/api/workspaces',
      '/api/canvases',
      '/api/canvases/cv_g/share-links',
      '/api/inbox',
      '/inbox/conv_1/bridge/api/chat/stream',
      '/api/admin/waitlist',
      '/api/jobs/dev-agent/run',
      '/api/dev-agent/run',
      '/api/skills/foo',
      '/api/sessions',
      '/api/status',
      '/__recycle',
      '/__bootlog',
      '/notebook',
      '/v1/observations',
    ]) {
      expect(allow(p, 'GET', 'cv_g')).toBe(false);
      expect(allow(p, 'POST', 'cv_g')).toBe(false);
    }
  });
});

describe('decideGuestGate — chat (#220 slice 6)', () => {
  const chatty: GuestSession = { ...guest, guestChat: true };
  const chattyCaps = guestCapabilities({ guestChat: true });
  const allowFor = (g: GuestSession, pathname: string, method: string, canvas?: string) =>
    decideGuestGate({ pathname, method, canvas: canvas ?? null }, g, g.guestChat ? chattyCaps : nothing).decision ===
    'allow';

  test('every guest may WATCH: the shared stream and per-chat transcripts (bridge filters by canvas)', () => {
    expect(allow('/api/chat/stream')).toBe(true); // EventSource can't stamp headers — bridge-side confinement
    expect(allow('/api/chat/c1/transcript', 'GET')).toBe(true);
  });

  test('send/interrupt exist only on guestChat links, addressed to the link canvas', () => {
    expect(allow('/api/chat/c1/send', 'POST', 'cv_g')).toBe(false); // this link has guestChat: false
    expect(allowFor(chatty, '/api/chat/c1/send', 'POST', 'cv_g')).toBe(true);
    expect(allowFor(chatty, '/api/chat/c1/interrupt', 'POST', 'cv_g')).toBe(true);
    expect(allowFor(chatty, '/api/chat/c1/send', 'POST', 'cv_other')).toBe(false);
    expect(allowFor(chatty, '/api/chat/c1/send', 'POST')).toBe(false);
  });

  test('config/fork stay denied even on a guestChat link (server-owned ChatMeta is not guest surface)', () => {
    expect(allowFor(chatty, '/api/chat/c1/config', 'POST', 'cv_g')).toBe(false);
    expect(allowFor(chatty, '/api/chat/c1/fork', 'POST', 'cv_g')).toBe(false);
  });
});

// The module surface a guest's browser may read (`shared/component-module-paths.ts`, the one
// list the pad's own frame host answers from). The pad is served by the vite dev server, so a
// guest needs the pad's own modules; what it must NOT reach is another canvas's component
// source, which lives in the same directory tree, under every spelling vite accepts.
describe('decideGuestGate: vite module paths are the component allowlist, not a free pass', () => {
  const OTHER = 'cv_other';

  test("another canvas's component source is denied, under every spelling", () => {
    for (const p of [
      `/src/canvas-${OTHER}/components/Secret.tsx`,
      `/src/canvas-${OTHER}/components/Secret.tsx?r=1&n=2`,
      `/src/canvas-${OTHER}/components/Secret`,
      `/src/canvas-${OTHER}/components/rows.json`,
      `/src/canvas-${OTHER}/components/rows.json?import`,
      `/@fs/app/packages/canvas/src/canvas-${OTHER}/components/Secret.tsx`,
      `/@fs//app/packages/canvas/src/canvas-${OTHER}/components/Secret.tsx`,
      `/src/canvas-%63v_other/components/Secret.tsx`,
      `/src/canvas-cv_g/../canvas-${OTHER}/components/Secret.tsx`,
      `/src/CANVAS-${OTHER}/components/Secret.tsx`,
      `/src\\canvas-${OTHER}\\components\\Secret.tsx`,
      `/src/canvas-${OTHER}/`,
      `/src/canvas-${OTHER}/anything.ts`,
      `/src/canvas-default/components/Secret.tsx`,
    ]) {
      expect([p, allowUrl(p)]).toEqual([p, false]);
    }
  });

  test("the guest's own canvas tier, the shared library for it, the platform tier and the pad's modules are allowed", () => {
    for (const p of [
      '/src/canvas-cv_g/components/Card.tsx',
      '/src/canvas-cv_g/components/Card.tsx?r=3&n=1',
      '/src/canvas-cv_g/components/rows.json?import',
      '/shared/components/Roadmap.tsx?r=1&n=1&c=cv_g',
      '/shared/components/Roadmap.tsx',
      '/src/canvas-components/MarkdownCard.tsx?r=1&n=1',
      '/src/App.tsx',
      '/src/component-frame/runtime.tsx',
      '/shared/chat-store.ts',
      '/node_modules/.vite/deps/react.js?v=abc',
      '/@fs/app/node_modules/.bun/vite@6/node_modules/vite/dist/client/env.mjs',
    ]) {
      expect([p, allowUrl(p)]).toEqual([p, true]);
    }
  });

  test("the shared library is asked for BY a canvas: one that names another is denied", () => {
    expect(allowUrl(`/shared/components/Roadmap.tsx?c=${OTHER}`)).toBe(false);
    expect(allowUrl("/shared/components/Roadmap.tsx?c=cv_g&c=cv_other")).toBe(false);
  });

  test('a module path outside the dev server paths, or a write to one, is still denied', () => {
    expect(allow('/@fs/etc/passwd')).toBe(false);
    expect(allow('/@fs/app/packages/canvas/server/bridge.ts')).toBe(false);
    expect(allow('/src/canvas-cv_g/components/Card.tsx', 'PUT')).toBe(false);
  });

  test('the guest gate reads no query it was not given: a path with none is judged on the path', () => {
    expect(decideGuestGate({ pathname: '/shared/components/Roadmap.tsx', method: 'GET', canvas: null }, guest, nothing).decision).toBe('allow');
  });
});

// PRD #221: a component-scoped link (shapeId set) shares an artifact, not a conversation.
// The module READ surface is unchanged (the accepted v1 confinement gap, ADR-0015
// amendment); the ENTIRE chat surface is denied.
describe('decideGuestGate — component-scoped links (#221)', () => {
  const compGuest: GuestSession = { ...guest, guestChat: true, shapeId: 'shape:abc' };
  // The capability module already zeroes `chat` for a component-scoped link (#221) — the
  // gate sees it as an ordinary chat-less guest, plus its own shapeId narrowing.
  const compCaps = guestCapabilities({ guestChat: true, guestInteract: true, shapeId: 'shape:abc' });
  const compAllow = (pathname: string, method = 'GET', canvas?: string) =>
    decideGuestGate({ pathname, method, canvas: canvas ?? null }, compGuest, compCaps).decision === 'allow';

  test('keeps the module READ surface, and writes nothing (#297)', () => {
    expect(compAllow('/api/components', 'GET', 'cv_g')).toBe(true);
    expect(compAllow('/api/components/MyCard', 'GET', 'cv_g')).toBe(true);
    expect(compAllow('/src/App.tsx')).toBe(true);
    expect(compAllow('/api/alive', 'POST')).toBe(true);
    expect(compAllow('/api/canvas/shapes/update', 'POST', 'cv_g')).toBe(false);
    expect(compAllow('/api/components/MyCard', 'PUT', 'cv_g')).toBe(false);
  });

  test('denies the whole chat surface — even with guestChat set on the row', () => {
    expect(compAllow('/api/chat/stream', 'GET')).toBe(false);
    expect(compAllow('/api/chat/c1/transcript', 'GET')).toBe(false);
    expect(compAllow('/api/chat/c1/send', 'POST', 'cv_g')).toBe(false);
    expect(compAllow('/api/chat/c1/interrupt', 'POST', 'cv_g')).toBe(false);
  });
});
