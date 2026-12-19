// The pad↔frame protocol (CONTEXT.md "Component frame"): the ONE postMessage boundary between the
// pad and the sandboxed frame a Component renders in. Everything a card's code can ask of the app
// crosses here as a message the page parses, size-caps and decides on; nothing else crosses (the
// frame has an opaque origin: no cookies, no storage, no way into the page's DOM or its fetches).
// Shaped like `dock-messages.ts` (type constants, a union, a guard that answers null for anything
// foreign) and held to CLAUDE.md §7: both sides import these schemas and parse at the boundary.
// Kept tldraw-free and DOM-free (shared/) so the pad, the frame and the tests import the same file.
//
// The frame is hostile by assumption, so the direction matters:
//   page → frame  (`parseHostMessage`)   the frame checks `event.source` is its parent first;
//   frame → page  (`parseFrameMessage`)  the page checks `event.source` is THIS card's frame first.
// A message that is oversized, unknown or malformed is dropped, never repaired.

import { z } from 'zod';

import { DATA_MAX_BYTES } from './bridge-wire';

// --- type names ------------------------------------------------------------------

export const RENDER = 'cedarpad:render' as const;
export const MODULE_RESULT = 'cedarpad:module-result' as const;
export const REPLY = 'cedarpad:reply' as const;
export const SNAPSHOT_REQUEST = 'cedarpad:snapshot-request' as const;

export const READY = 'cedarpad:ready' as const;
export const FETCH_MODULE = 'cedarpad:fetch-module' as const;
export const SET_DATA = 'cedarpad:set-data' as const;
export const SEND_TO_AGENT = 'cedarpad:send-to-agent' as const;
export const SET_DISPLAY_NAME = 'cedarpad:set-display-name' as const;
export const STATUS = 'cedarpad:status' as const;
export const PLACE = 'cedarpad:place' as const;
export const LIST_COMPONENTS = 'cedarpad:list-components' as const;
export const GESTURE = 'cedarpad:gesture' as const;
export const OPEN_LINK = 'cedarpad:open-link' as const;
export const SNAPSHOT = 'cedarpad:snapshot' as const;
/** The frame to a page nested in it (`<iframe srcdoc>` inside a card): draw yourself. */
export const NESTED_SNAPSHOT_REQUEST = 'cedarpad:nested-snapshot-request' as const;
/** The nested page to the frame: its picture. The nested page is as untrusted as the card. */
export const NESTED_SNAPSHOT = 'cedarpad:nested-snapshot' as const;

// --- caps ------------------------------------------------------------------------

/** One `setData` patch, serialised: a card's own state, not a document. */
export const MAX_SET_DATA_BYTES = 262_144;
/** What a card's `data` may grow to by patches: the store's own per-value allowance
 *  (`DATA_MAX_BYTES`, half of D1's), so a card cannot be written past what can be saved. */
export const MAX_MERGED_DATA_BYTES = DATA_MAX_BYTES;
export const MAX_AGENT_MESSAGE_CHARS = 16_000;
export const MAX_DISPLAY_NAME_CHARS = 80;
export const MAX_STATUS_TEXT_CHARS = 2_000;
export const MAX_PLACE_DATA_BYTES = 262_144;
export const MAX_MODULE_URL_CHARS = 1_024;
export const MAX_LINK_CHARS = 2_048;
/** Any one message, serialised, before it is looked at: the page does not parse a megabyte of
 *  something that claims to be a click. */
export const MAX_MESSAGE_BYTES = 1_048_576;
/** What the page may hand a frame in one module answer (a bundled dependency is the large one). */
export const MAX_MODULE_SOURCE_CHARS = 12_000_000;
/** A picture of what a card shows (`view_canvas`), as a PNG data URL: the one frame-to-page message
 *  allowed past `MAX_MESSAGE_BYTES`, and still bounded. */
export const MAX_SNAPSHOT_CHARS = 3_000_000;
/** What one nested page may answer with. Several answers go into one frame picture, so each is
 *  held well under `MAX_SNAPSHOT_CHARS`. */
export const MAX_NESTED_SNAPSHOT_CHARS = 1_500_000;

// --- shared shapes ---------------------------------------------------------------

const MessageId = z.string().min(1).max(64);
const Finite = z.number().finite();

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** True for a value `JSON.stringify` keeps as it is and tldraw's `jsonValue` validator accepts:
 *  plain objects, arrays, strings, finite numbers, booleans, null. Not `undefined` (dropped one
 *  level up), a function, a Map, a Date, a cycle, or a `__proto__` key. Bounded in depth. */
export function isJson(value: unknown, depth = 0): value is Json {
  if (depth > 32) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((v) => isJson(v, depth + 1));
  if (typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.entries(value).every(([k, v]) => k !== '__proto__' && isJson(v, depth + 1));
}

export const jsonBytes = (value: unknown): number => {
  try {
    return new TextEncoder().encode(JSON.stringify(value) ?? '').length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

/** A plain object of JSON, serialised within `max` bytes. Top-level `undefined` values are
 *  allowed here and dropped by the host (`dropUndefined`), as `setData` always has. */
const JsonRecord = (max = Number.POSITIVE_INFINITY) =>
  z.custom<Record<string, Json | undefined>>(
    (v) =>
      typeof v === 'object' &&
      v !== null &&
      !Array.isArray(v) &&
      Object.entries(v).every(([k, x]) => k !== '__proto__' && (x === undefined || isJson(x))) &&
      (max === Number.POSITIVE_INFINITY || jsonBytes(v) <= max),
    { message: `must be a plain JSON object of at most ${max} bytes` },
  );

/** Keys whose value is `undefined` are dropped: `data` is validated as JSON and an undefined
 *  value makes that check throw, which blanks the whole tab, not just the card. */
export const dropUndefined = (patch: Record<string, unknown>): Record<string, Json> =>
  Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Record<string, Json>;

/** Who is looking, as a card is told. No email: a card learns a name and a stable id, never an
 *  address (the email is the account's, and a card is code anyone could have written). */
export const Viewer = z
  .object({
    id: z.string().min(1).max(200),
    name: z.string().max(200).optional(),
    color: z.string().max(80),
    kind: z.enum(['user', 'guest']),
  })
  .strict();
export type Viewer = z.infer<typeof Viewer>;

/** `status` as the frame reports it. `loading` is the page's own to write, never the frame's. */
const FrameStatus = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('ready') }).strict(),
  z.object({ phase: z.literal('load_error'), message: z.string().max(MAX_STATUS_TEXT_CHARS), attempts: z.number().int().min(1).max(50) }).strict(),
  z.object({ phase: z.literal('render_error'), message: z.string().max(MAX_STATUS_TEXT_CHARS), where: z.string().max(MAX_STATUS_TEXT_CHARS) }).strict(),
]);
export type FrameStatus = z.infer<typeof FrameStatus>;

// --- page → frame ----------------------------------------------------------------

const HostMessage = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal(RENDER),
      module: z.string().min(1).max(200),
      rev: z.number().int().min(0),
      canvasId: z.string().min(1).max(200),
      /** The card's own `data`, as the page holds it. Not byte-capped here: the page wrote it, and a
       *  patch is capped where it is applied (`MAX_MERGED_DATA_BYTES`). */
      data: JsonRecord(),
      viewer: Viewer.nullable(),
      /** True when the host mounts the card outside the shape's event guard (fullscreen, a
       *  component link): see `ComponentHost`. */
      unguarded: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal(MODULE_RESULT),
      id: MessageId,
      status: z.number().int().min(100).max(599),
      body: z.string().max(MAX_MODULE_SOURCE_CHARS),
    })
    .strict(),
  z
    .object({
      type: z.literal(REPLY),
      id: MessageId,
      ok: z.boolean(),
      value: z.unknown().optional(),
      error: z.string().max(MAX_STATUS_TEXT_CHARS).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal(SNAPSHOT_REQUEST),
      id: MessageId,
      w: z.number().int().min(1).max(4_000),
      h: z.number().int().min(1).max(4_000),
      scale: z.union([z.literal(1), z.literal(2)]),
    })
    .strict(),
]);
export type HostMessage = z.infer<typeof HostMessage>;

// --- frame → page ----------------------------------------------------------------

const Gesture = z
  .object({
    type: z.literal(GESTURE),
    kind: z.enum(['down', 'move', 'up', 'wheel']),
    /** Where in the FRAME, in the frame's own CSS pixels. */
    x: Finite,
    y: Finite,
    button: z.number().int().min(0).max(32).optional(),
    pointerId: z.number().int().min(0).max(2 ** 31).optional(),
    pointerType: z.enum(['mouse', 'pen', 'touch']).optional(),
    deltaX: Finite.optional(),
    deltaY: Finite.optional(),
    shift: z.boolean().optional(),
    alt: z.boolean().optional(),
    ctrl: z.boolean().optional(),
    meta: z.boolean().optional(),
  })
  .strict();
export type Gesture = z.infer<typeof Gesture>;

const PlaceBody = z
  .object({
    type: z.literal(PLACE),
    id: MessageId,
    module: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*$/).max(200),
    w: z.number().finite().positive().max(10_000).optional(),
    h: z.number().finite().positive().max(10_000).optional(),
    data: JsonRecord(MAX_PLACE_DATA_BYTES).optional(),
  })
  .strict();

const FrameMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal(READY) }).strict(),
  z.object({ type: z.literal(FETCH_MODULE), id: MessageId, url: z.string().min(1).max(MAX_MODULE_URL_CHARS) }).strict(),
  z.object({ type: z.literal(OPEN_LINK), url: z.string().min(1).max(MAX_LINK_CHARS) }).strict(),
  z.object({ type: z.literal(SET_DATA), patch: JsonRecord(MAX_SET_DATA_BYTES) }).strict(),
  z.object({ type: z.literal(SEND_TO_AGENT), id: MessageId, message: z.string().min(1).max(MAX_AGENT_MESSAGE_CHARS) }).strict(),
  z.object({ type: z.literal(SET_DISPLAY_NAME), name: z.string().min(1).max(MAX_DISPLAY_NAME_CHARS) }).strict(),
  z.object({ type: z.literal(STATUS), status: FrameStatus }).strict(),
  PlaceBody,
  z.object({ type: z.literal(LIST_COMPONENTS), id: MessageId }).strict(),
  Gesture,
  z
    .object({
      type: z.literal(SNAPSHOT),
      id: MessageId,
      /** A PNG data URL, or null when the card could not be drawn. Nothing but base64 may follow the prefix. */
      png: z
        .string()
        .regex(/^data:image\/png;base64,[A-Za-z0-9+\/]+={0,2}$/)
        .max(MAX_SNAPSHOT_CHARS)
        .nullable(),
    })
    .strict(),
]);
export type FrameMessage = z.infer<typeof FrameMessage>;

// --- guards ----------------------------------------------------------------------

const tooBig = (data: Record<string, unknown>): boolean =>
  jsonBytes(data) > (data.type === SNAPSHOT ? MAX_SNAPSHOT_CHARS + 1_024 : MAX_MESSAGE_BYTES);

/** A message that crossed postMessage is always a plain object (structured clone makes it one);
 *  anything with another prototype did not come that way, and a schema would read what it inherits. */
const isPlainObject = (data: unknown): data is Record<string, unknown> => {
  if (!data || typeof data !== 'object') return false;
  const proto = Object.getPrototypeOf(data);
  return proto === Object.prototype || proto === null;
};

/** Narrow a raw page→frame `message` payload to a HostMessage, or null for anything foreign or
 *  malformed. The frame listens on `window`, which any sibling frame can post to, so the shape
 *  is checked as well as the sender (`event.source` is the frame's parent). The page's own
 *  answers are not byte-counted here: a module's source is the large one, and each field has its
 *  own cap in the schema. */
export function parseHostMessage(data: unknown): HostMessage | null {
  try {
    if (!isPlainObject(data)) return null;
    const parsed = HostMessage.safeParse(data);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Narrow a raw frame→page `message` payload to a FrameMessage, or null for anything foreign,
 *  oversized or malformed. What a card's code can ask of the page is exactly this union. */
export function parseFrameMessage(data: unknown): FrameMessage | null {
  try {
    if (!isPlainObject(data) || tooBig(data)) return null;
    const parsed = FrameMessage.safeParse(data);
    return parsed.success ? parsed.data : null;
  } catch {
    return null; // a getter that throws: not something postMessage delivers, and not worth a crash
  }
}

// --- nested page -> frame ----------------------------------------------------------

const NestedSnapshot = z
  .object({
    type: z.literal(NESTED_SNAPSHOT),
    id: MessageId,
    png: z
      .string()
      .regex(/^data:image\/png;base64,[A-Za-z0-9+\/]+={0,2}$/)
      .max(MAX_NESTED_SNAPSHOT_CHARS),
  })
  .strict();

/** The width and height a PNG data URL declares in its header, or null when it is not a PNG
 *  header. Read without decoding the image, so a picture claiming to be enormous is refused
 *  before anything allocates its pixels. */
export function pngSize(dataUrl: string): { w: number; h: number } | null {
  const prefix = 'data:image/png;base64,';
  if (!dataUrl.startsWith(prefix)) return null;
  try {
    // 24 bytes: signature (8), chunk length (4), "IHDR" (4), width (4), height (4).
    const bytes = Uint8Array.from(atob(dataUrl.slice(prefix.length, prefix.length + 32)), (c) => c.charCodeAt(0));
    if (bytes.length < 24) return null;
    const head = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52];
    if (!head.every((b, i) => bytes[i] === b)) return null;
    const view = new DataView(bytes.buffer);
    return { w: view.getUint32(16), h: view.getUint32(20) };
  } catch {
    return null;
  }
}

/** A nested page's answer to a snapshot request, as the PNG it carries, or null for anything else:
 *  another message, another id, a string that is not a base64 PNG data URL, one over the cap, or a
 *  picture larger than the box asked for (a small file can declare a huge image). The caller has
 *  already checked WHO sent it. */
export function parseNestedSnapshot(data: unknown, asked: { id: string; w: number; h: number; scale: 1 | 2 }): string | null {
  try {
    if (!isPlainObject(data)) return null;
    const parsed = NestedSnapshot.safeParse(data);
    if (!parsed.success || parsed.data.id !== asked.id) return null;
    const size = pngSize(parsed.data.png);
    if (!size || size.w < 1 || size.h < 1 || size.w > asked.w * asked.scale || size.h > asked.h * asked.scale) return null;
    return parsed.data.png;
  } catch {
    return null;
  }
}
