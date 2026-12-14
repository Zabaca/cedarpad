// The page's end of the pad↔frame protocol (`shared/component-frame-messages.ts`): one
// `FrameHost` per rendered card. It is the whole of what a Component's code can ask of the app,
// so every rule about a hostile card is here and nowhere else:
//
//  - only a message FROM this card's own frame window is read (another card's frame, or any
//    other window, is ignored): `event.source` is the one thing a frame cannot forge;
//  - the message is parsed against the contract, which drops the oversized, the unknown and
//    the malformed whole (never repairs them);
//  - what it asks is done to THIS card only: `setData` carries no shape id, so there is no way
//    to name another shape; a module fetch is answered only for the paths of the allowlist;
//  - `sendToAgent` and `place` change what the member's own session can see and do, so they
//    are forwarded only while a person's click or key press has just reached the frame, and
//    at most one a second (a loop in a card cannot start turns or fill a board);
//  - every kind is rate-limited, so a card in a loop costs itself and not the page.
//
// The decisions are the handlers' (`ComponentHost` owns the editor and the shape); this file
// only decides whether to ask them.

import {
  dropUndefined,
  FETCH_MODULE,
  GESTURE,
  type Gesture,
  type HostMessage,
  type Json,
  LIST_COMPONENTS,
  OPEN_LINK,
  MODULE_RESULT,
  parseFrameMessage,
  PLACE,
  READY,
  REPLY,
  SEND_TO_AGENT,
  SNAPSHOT,
  SNAPSHOT_REQUEST,
  SET_DATA,
  SET_DISPLAY_NAME,
  STATUS,
  type FrameStatus,
} from '../../shared/component-frame-messages';
import type { HeldInfo } from '../held-component';
import type { ModuleAnswer } from './module-fetch';


/** What the host asks the card's owner (`ComponentHost`) to do. Each is already validated. */
export interface FrameHandlers {
  setData(patch: Record<string, Json>): void;
  /** `message` already carries the `[from component X]` prefix. */
  sendToAgent(message: string): Promise<void>;
  setDisplayName(name: string): void;
  status(status: FrameStatus): void;
  place(body: { module: string; w?: number; h?: number; data?: Record<string, Json> }): Promise<void>;
  listComponents(): Promise<string[]>;
  gesture(gesture: Gesture): void;
  /** This card's own module came back as the stand-in for a held Component. */
  held(info: HeldInfo): void;
  /** A link the person clicked in the card, already checked (`linkToOpen`): open it in a new tab. */
  openLink(url: string): void;
  /** The frame has said it has started: the page sends what to render. */
  ready(): void;
}

export interface FrameHostDeps {
  /** This card's frame window now, or null while it has none. */
  frameWindow: () => Window | null;
  /** The module this card renders and the canvas it is on, as the PAGE knows them. */
  module: string;
  canvasId: string;
  fetchModule: (url: string) => Promise<ModuleAnswer>;
  handlers: FrameHandlers;
  /** A person's own click or key press has just reached this frame: the page's transient user
   *  activation is live and this frame holds focus. Not a claim the frame makes. */
  userActive: () => boolean;
  /** The page's own origin: a link to the app itself is never opened for a card. */
  pageOrigin: string;
  /** The frame's own box in its own CSS pixels (what a gesture's point is measured in), or null
   *  when it has none. A press must land inside it. */
  frameSize: () => { w: number; h: number } | null;
  /** The board's select tool would take a press at a point of the frame (in the frame's own CSS pixels) for
   *  this card (see `cardIsAt`). A press elsewhere would be a drag of something else, synced to everyone. */
  pressHitsCard: (point: { x: number; y: number }) => boolean;
  now?: () => number;
}

/**
 * The URL to open for a link a person clicked in a card, or null when it is not one to open.
 * The frame has no `allow-popups` (a window a card opens is a top-level request from an opaque
 * origin that still carries the member's Lax cookie, and the app has GET routes that do things),
 * so the frame hands the click to the page, which opens only a plain web link to another site:
 * http or https, no credentials in it, and nothing under the app's registrable domain (a relative
 * link in the frame resolves against the page, so every route of the app lands there).
 */
export function linkToOpen(raw: string, pageOrigin: string): string | null {
  let url: URL;
  let page: URL;
  try {
    url = new URL(raw);
    page = new URL(pageOrigin);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  if (url.hostname === '') return null;
  // Not the app's own site: any host under the page's registrable domain (the app, its apex and
  // every sibling the same cookies or routes could reach), not only the page's own host.
  if (registrableDomain(url.hostname) === registrableDomain(page.hostname)) return null;
  return url.href;
}

/** Second-level labels that sit under a country code (`co.uk`, `com.au`): one more label is the
 *  registrable part there. A short list on purpose: a suffix that is not on it is read as two
 *  labels, which refuses every site under that suffix, never fewer than the app's own. */
const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'or', 'ne', 'go']);

/**
 * The registrable domain of a host: its last two labels (`cedarpad.com` for `app.cedarpad.com`),
 * three under a country code's second level (`example.co.uk`). A trailing dot (`host.`, the same
 * host to a resolver) is removed, an IP address or a one-label host (`localhost`) is itself.
 * Not the public suffix list, which would be a dependency for a check that errs toward refusing.
 */
export function registrableDomain(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if (host.includes(':') || /^\d+(\.\d+){3}$/.test(host)) return host; // an IPv6 or IPv4 literal
  const labels = host.split('.');
  if (labels.length <= 2) return host;
  const tld = labels[labels.length - 1] as string;
  const second = labels[labels.length - 2] as string;
  const take = tld.length === 2 && SECOND_LEVEL.has(second) ? 3 : 2;
  return labels.slice(-take).join('.');
}

/** A token bucket: `capacity` at once, refilled at `perSecond`. */
class Bucket {
  private tokens: number;
  private at: number;
  constructor(
    private readonly capacity: number,
    private readonly perSecond: number,
    private readonly now: () => number,
  ) {
    this.tokens = capacity;
    this.at = now();
  }
  take(): boolean {
    const t = this.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((t - this.at) / 1000) * this.perSecond);
    this.at = t;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

/** How long an export waits for a card to draw itself. */
export const SNAPSHOT_TIMEOUT_MS = 8_000;

/** The shortest gap between two things done with the member's session on a card's say-so. */
export const MIN_ACTION_GAP_MS = 1_000;

/** The longest a card may hold a pointer press before it is dropped. */
export const GESTURE_MAX_MS = 30_000;

export interface FrameHost {
  /** Feed every window `message` event to this; it ignores the ones that are not this card's. */
  onMessage(event: { source: unknown; data: unknown }): void;
  /** Send the frame a message (a no-op when it has no window). */
  post(message: HostMessage): void;
  /** A picture of what the card shows now, as a PNG data URL, or null when it cannot be drawn in
   *  time (a card that is slow, stuck or hostile costs the export a few seconds, never a hang). */
  snapshot(w: number, h: number, scale?: 1 | 2): Promise<string | null>;
  /** Stop answering: the frame navigated away or the card is gone. */
  kill(): void;
}

export function createFrameHost(deps: FrameHostDeps): FrameHost {
  const now = deps.now ?? (() => Date.now());
  const h = deps.handlers;
  let dead = false;
  let lastAction = Number.NEGATIVE_INFINITY;
  const buckets = {
    setData: new Bucket(60, 30, now),
    gesture: new Bucket(300, 600, now),
    wheel: new Bucket(30, 30, now),
    fetch: new Bucket(800, 150, now),
    small: new Bucket(10, 5, now),
    name: new Bucket(3, 0.5, now),
    link: new Bucket(3, 0.5, now),
  };

  // A snapshot asked for and not yet answered, by id. Only an id the page issued is accepted back.
  const snapshots = new Map<string, (png: string | null) => void>();
  let snapshotSeq = 0;

  const post = (message: HostMessage): void => {
    if (!dead) deps.frameWindow()?.postMessage(message, '*');
  };
  const reply = (id: string, ok: boolean, rest: { value?: unknown; error?: string } = {}): void =>
    post({ type: REPLY, id, ok, ...rest });

  /** The one gate for what changes the member's own state on a card's behalf. */
  const mayAct = (): string | null => {
    if (!deps.userActive()) return 'this needs a click or key press in the card';
    const t = now();
    if (t - lastAction < MIN_ACTION_GAP_MS) return 'one at a time: try again in a moment';
    lastAction = t;
    return null;
  };

  // A gesture is the page's editor being driven on a card's say-so: tldraw's select tool drags,
  // alt-clones or brush-selects whatever the point lands on, synced to everyone, and a press also
  // takes the keyboard. So it is a person's act or it is nothing:
  //  - a press (`down`) only while a person's own click has just reached the frame, and only
  //    inside the frame's own box (a card can start a drag of itself, not of what is beside it);
  //  - a `move` or `up` only after such a press, of the same pointer, until its `up`;
  //  - a wheel only with ctrl (the board's zoom) and inside the box.
  // A press that never gets its `up` expires (`GESTURE_MAX_MS`), so a card cannot hold the editor
  // in a drag.
  let pressed: { pointerId: number; at: number } | null = null;
  let stale: number | null = null;
  const inside = (g: Gesture): boolean => {
    const size = deps.frameSize();
    return !!size && g.x >= 0 && g.y >= 0 && g.x <= size.w && g.y <= size.h;
  };
  /** What the editor is given of a gesture: the point and the pointer, and a press carries no
   *  modifier at all (shift extends a selection, alt clones, ctrl and meta open menus and pick
   *  tools), a drag none but shift (which constrains an axis). A wheel keeps ctrl: it is the zoom. */
  const forwarded = (g: Gesture): Gesture => {
    const { shift, alt, ctrl, meta, ...rest } = g;
    if (g.kind === 'wheel') return g;
    return g.kind === 'down' ? rest : { ...rest, ...(shift ? { shift } : {}) };
  };
  /** The gesture to hand the editor, or null when it is refused. */
  function gestureFor(g: Gesture): Gesture | null {
    if (pressed && now() - pressed.at > GESTURE_MAX_MS) {
      stale = pressed.pointerId;
      pressed = null;
    }
    // The person's own release of a press that outlived its allowance still ends the drag in the editor.
    if (g.kind === 'up' && !pressed && stale === (g.pointerId ?? 0)) {
      stale = null;
      return forwarded(g);
    }
    // The zoom is a click's too: a wheel changes the board's camera for the member.
    if (g.kind === 'wheel') return g.ctrl && deps.userActive() && inside(g) && buckets.wheel.take() ? forwarded(g) : null;
    if (g.kind === 'down') {
      // The point must be on this card in the board, not on what lies over it (a card's box can be
      // partly covered by another shape, which a press there would select and drag instead).
      if (pressed || !deps.userActive() || !inside(g) || !deps.pressHitsCard({ x: g.x, y: g.y })) return null;
      if (!buckets.gesture.take()) return null;
      pressed = { pointerId: g.pointerId ?? 0, at: now() };
      return forwarded(g);
    }
    if (!pressed || pressed.pointerId !== (g.pointerId ?? 0)) return null;
    if (g.kind === 'up') pressed = null;
    return buckets.gesture.take() || g.kind === 'up' ? forwarded(g) : null;
  }

  async function answerFetch(id: string, url: string): Promise<void> {
    const answer = await deps.fetchModule(url);
    if (dead) return;
    if (answer.held) {
      // The card's own module is held: this page shows the placeholder, and the stand-in is
      // never handed to the frame to run. A held module another one imports is handed on (it
      // renders as a notice there).
      if (answer.held.module === deps.module && answer.held.canvasId === deps.canvasId) {
        h.held(answer.held);
        post({ type: MODULE_RESULT, id, status: 403, body: '' });
        return;
      }
    }
    post({ type: MODULE_RESULT, id, status: answer.status, body: answer.body });
  }

  function onMessage(event: { source: unknown; data: unknown }): void {
    if (dead) return;
    const frame = deps.frameWindow();
    if (!frame || event.source !== frame) return;
    const m = parseFrameMessage(event.data);
    if (!m) return;

    switch (m.type) {
      case READY:
        h.ready();
        return;
      case FETCH_MODULE:
        if (!buckets.fetch.take()) {
          post({ type: MODULE_RESULT, id: m.id, status: 429, body: '' });
          return;
        }
        void answerFetch(m.id, m.url);
        return;
      case SET_DATA:
        if (buckets.setData.take()) h.setData(dropUndefined(m.patch));
        return;
      case SET_DISPLAY_NAME:
        if (buckets.name.take()) h.setDisplayName(m.name);
        return;
      case STATUS:
        if (buckets.small.take()) h.status(m.status);
        return;
      case GESTURE: {
        const g = gestureFor(m);
        if (g) h.gesture(g);
        return;
      }
      case OPEN_LINK: {
        const target = linkToOpen(m.url, deps.pageOrigin);
        if (target && deps.userActive() && buckets.link.take()) h.openLink(target);
        return;
      }
      case SNAPSHOT: {
        const done = snapshots.get(m.id);
        if (done) {
          snapshots.delete(m.id);
          done(m.png);
        }
        return;
      }
      case LIST_COMPONENTS: {
        if (!buckets.small.take()) {
          reply(m.id, false, { error: 'too many requests' });
          return;
        }
        h.listComponents().then(
          (names) => reply(m.id, true, { value: names }),
          (e: Error) => reply(m.id, false, { error: e.message }),
        );
        return;
      }
      case SEND_TO_AGENT: {
        const refused = mayAct();
        if (refused) {
          reply(m.id, false, { error: refused });
          return;
        }
        h.sendToAgent(`[from component ${deps.module}] ${m.message}`).then(
          () => reply(m.id, true),
          (e: Error) => reply(m.id, false, { error: e.message }),
        );
        return;
      }
      case PLACE: {
        const refused = mayAct();
        if (refused) {
          reply(m.id, false, { error: refused });
          return;
        }
        h.place({
          module: m.module,
          ...(m.w !== undefined ? { w: m.w } : {}),
          ...(m.h !== undefined ? { h: m.h } : {}),
          ...(m.data ? { data: dropUndefined(m.data) } : {}),
        }).then(
          () => reply(m.id, true),
          (e: Error) => reply(m.id, false, { error: e.message }),
        );
        return;
      }
    }
  }

  function snapshot(w: number, h: number, scale: 1 | 2 = 1): Promise<string | null> {
    if (dead || !deps.frameWindow()) return Promise.resolve(null);
    const id = `s${(snapshotSeq += 1)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        snapshots.delete(id);
        resolve(null);
      }, SNAPSHOT_TIMEOUT_MS);
      snapshots.set(id, (png) => {
        clearTimeout(timer);
        resolve(png);
      });
      post({ type: SNAPSHOT_REQUEST, id, w: Math.max(1, Math.min(4_000, Math.round(w))), h: Math.max(1, Math.min(4_000, Math.round(h))), scale });
    });
  }

  return {
    onMessage,
    post,
    snapshot,
    kill: () => {
      dead = true;
      for (const done of snapshots.values()) done(null);
      snapshots.clear();
    },
  };
}
