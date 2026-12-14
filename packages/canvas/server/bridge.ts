// The bridge: a single Bun process that runs the agent, serves the component library and
// the chat plane, and writes into canvas ROOMS. Since ADR-0019 the canvas document is not
// here at all: it lives in the canvas's Durable-Object-hosted TLSocketRoom, browsers read
// and write it over the sync WebSocket, and this process opens a short-lived store on the
// room for the duration of one write (`inRoom`). One source of truth — the room.

import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import type { CanvasState } from '../src/shapes.ts';
import { bumpAllComponents, createShapesOp, nextComponentRev, placeComponentOp, readImageOp, updateShapesOp } from '../src/canvas-ops.ts';
import type { OpResult } from '../src/canvas-ops.ts';
import { shapesOnPage } from '../src/current-page.ts';
import { canvasAssetFetcher, canvasRoomOpener } from './canvas-room.ts';
import type { RemoteCanvasStore } from '../src/remote-store.ts';
import { BlobStore, selectBackend } from './blob-store.ts';
import { type CanvasSubscriber, type ScreenshotChannel, createScreenshotChannels } from './screenshot-channel.ts';
import { createChatHub } from './chat-hub.ts';
import { createConfirmBroker } from './confirm-broker.ts';
import { createChatHomeIndex, shapeIdsInHistory } from './chat-home.ts';
import { findSessionJsonl } from './session-jsonl.ts';
import { sseComment } from './sse.ts';
import { ChatMetaStore } from './chat-meta.ts';
import { PersistSink } from './persistable.ts';
import { loadSessionTranscript } from './session-transcript.ts';
import { loadWebPocEnv } from './platform-rpc-env.ts';
import {
  BRIDGE_ROUTES,
  CANVAS_AUTHOR_HEADER,
  CANVAS_ID_HEADER,
  CANVAS_ALLOWED_HEADER,
  CANVAS_EXPOSED_HEADER,
  CANVAS_HIDDEN_HEADER,
  CANVAS_VIEWER_HEADER,
  ConfirmBody,
  CreateShapesBody,
  DeleteShapesBody,
  AGENT_CALL_HEADER,
  EditComponentBody,
  GUEST_CANVAS_HEADER,
  GUEST_CAPS_HEADER,
  HUDDLE_GUEST_HEADER,
  HEADLESS_SEND_HEADER,
  HUDDLE_AGENT_TOKEN_HEADER,
  HUDDLE_CANVAS_HEADER,
  LIVEKIT_API_KEY_HEADER,
  LIVEKIT_API_SECRET_HEADER,
  LIVEKIT_URL_HEADER,
  PlaceComponentBody,
  CallComponentBody,
  type CanvasImageResult,
  SelectPageBody,
  UpdateShapesBody,
  ViewCanvasBody,
  type ViewCanvasResult,
  WriteComponentBody,
  WriteDataBody,
  wireError,
} from '../shared/bridge-wire.ts';
import { checkCommandProcess } from './command-runner.ts';
import { callComponent } from './component-commands.ts';
import { TranscriptStore } from './transcript-store.ts';
import { type CanvasImage, type ChatEvent, createCanvasTools, parseCanvasImages, runChat } from './agent.ts';
import { MCP_TOKENS_HEADER, McpSelectionSchema, applyMcpSelection, decodeMcpTokens, mcpDisallowedTools } from './mcp-registry.ts';
import { adoptFromShared, promoteToShared } from './component-share-ops.ts';
import { componentRecordsFor, editComponent, heldAuthorOf, heldReadRefusal, isShared, renderComponent, listComponentDetails, readComponent, writeComponent, writeDataFile } from './components.ts';
import { readGuestCapabilities, type GuestCapabilities } from '../shared/guest-capabilities.ts';
import { HUDDLE_AUTHOR, UNKNOWN_GUEST_AUTHOR, isGuestAuthor } from '../shared/guest-author.ts';
import { type TurnDeps, runTurn } from './turn.ts';
import type { ChatFrame } from '../shared/chat-wire.ts';
import { SkillName, UploadSkillInput } from '../shared/skills-wire.ts';
import { materializeSkills, skillRecordsFor, writeSkill } from './skills.ts';
import { createHuddleSupervisor } from './huddle-supervisor.ts';

// Build stamps: scripts/deploy.sh writes both files right before the image build, so the
// running container reports exactly what it is. The deploy then polls until they match —
// turning "is the new code live?" from a guess into a deterministic check. Both are "dev"
// locally (files absent, and both are gitignored).
//
// Two stamps, two questions (ADR-0025). BUILD_REV is the git SHA — the operational truth,
// precise to the commit. VERSION is the released semver — the communication truth, and what
// a tag claims went live. A release makes them 1:1; between releases only BUILD_REV moves.
const stamp = async (file: string) =>
  (await Bun.file(fileURLToPath(new URL(file, import.meta.url)))
    .text()
    .catch(() => '')).trim() || 'dev';
const BUILD_REV = await stamp('./build-rev.txt');
const VERSION = await stamp('./version.txt');

const PORT = Number(process.env.CANVAS_BRIDGE_PORT ?? 4511);

/** Process start, for /api/status `uptimeMs` — it used to ride on the canvas save-health
 *  record, which went with the sync plane (#297). */
const BOOT_AT = Date.now();

// --- platform env ----------------------------------------------------------
// The platform data layer's env — since ADR-0018 / #266 that means just the two values the
// PLATFORM RPC needs (its edge origin and the workspace key its bearers derive from, #374). The
// container gets them as real process.env; local dev reads them from web-poc/.dev.vars, the
// same file `wrangler dev` loads for the edge Worker, and derives its workspace key from the
// dev secret there, so both ends of the hop agree.
//
// web-poc's own Hono app is NOT mounted here any more: #263 put the edge Worker into the dev
// loop, which is where `/api/auth/*` is served from now.
// (`loadWebPocEnv` and the RPC wiring live in `platform-rpc-env.ts` since the vite dev server
// needs the same hop for on-demand Component materialization — ADR-0022.)
const webPocEnv = loadWebPocEnv();


// Workspace blob storage: local disk in dev, the edge's workspace-blob door in the container (selected by env;
// the container holds no R2 credential, shared/workspace-blob.ts). It no
// longer holds canvas state — ADR-0019 / #297 deleted that writer, and the retained
// `canvas-state.json` blobs are read only by the cutover script (#295). Nor workspace
// content: the tarballs went with their sinks in #366 and Components, data files and skills
// are Records in D1. What is left here is chat meta and per-session transcripts.
const WORKSPACE = process.env.CANVAS_WORKSPACE ?? 'default';
// The canvas a request that names none falls back to: the legacy row-less `default` canvas,
// and ONLY in the `default` workspace. Canvas ids are global and the container's room
// credential reaches any room, so in any other workspace a missing id must fail, never land
// quietly in the `default` workspace's room.
const DEFAULT_CANVAS_ID: string | null = process.env.CANVAS_ID ?? (WORKSPACE === 'default' ? 'default' : null);
const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url)); // package root, trailing slash
// Capture the raw backend too: the transcript backup/restore keys blobs by sessionId
// (transcript-store), so it needs the low-level get/put seam, not BlobStore's canvas API.
const blobBackend = selectBackend(`${PKG_ROOT}.persist`, webPocEnv);
const blobStore = new BlobStore(blobBackend);

// Per-canvas screenshot channels, keyed by canvasId — the only thing left of the old
// per-canvas session (ADR-0019 / #297). The store, its R2 persistence and the full-state
// SSE broadcast are gone; a canvas's document lives in its room. The browser still selects
// a canvas via the `x-canvas-id` header (or `?canvas=`); absent → the default.
const screenshotChannels = createScreenshotChannels();
/** A request that names no canvas, in a workspace with no fallback canvas (400). */
export class NoCanvasError extends Error {
  constructor() {
    super(`no canvas named (x-canvas-id or ?canvas=) — workspace "${WORKSPACE}" has no default canvas`);
  }
}
function canvasIdFrom(req: Request, url: URL): string {
  const canvasId = req.headers.get(CANVAS_ID_HEADER) ?? url.searchParams.get('canvas') ?? DEFAULT_CANVAS_ID;
  if (!canvasId) throw new NoCanvasError();
  return canvasId;
}

// Who a write is by (CANVAS_AUTHOR_HEADER, edge-stamped): each writer route binds its Record
// store to that user, so the version row names who made the change. A guest's request carries
// the link's mark, and a call the voice agent made with a guest in its room (the one marking
// there is, HUDDLE_GUEST_HEADER) is the huddle's: either is what holds a Component they wrote
// back from members (shared/guest-author.ts). Absent ⇒ null, never a fixed id. Indirected so
// a test can watch the author arrive.
let authoredStores = { components: componentRecordsFor, skills: skillRecordsFor };
export function setAuthoredStores(next: typeof authoredStores): () => void {
  const prev = authoredStores;
  authoredStores = next;
  return () => {
    authoredStores = prev;
  };
}
const authorOf = (req: Request): string | null => {
  const author = req.headers.get(CANVAS_AUTHOR_HEADER);
  // A guest's request is a guest's whatever the header says: a missing or member-shaped
  // author on one must not let the write land as a member's (or as nobody's).
  if (req.headers.get(GUEST_CANVAS_HEADER)) return isGuestAuthor(author) ? author : UNKNOWN_GUEST_AUTHOR;
  if (req.headers.has(HUDDLE_GUEST_HEADER)) return HUDDLE_AUTHOR;
  return author;
};

/**
 * The bridge's view of a guest (#320): the capabilities the EDGE decided, from the one
 * derivation both doors share (`shared/guest-capabilities.ts`). Null = a member's request.
 *
 * `x-guest-canvas` is what makes a request a guest's — it is stamped on every proxied
 * guest request and cannot be spoofed upward. The capabilities are parsed here on the
 * receiving side of the boundary (CLAUDE.md §7), and anything that does not parse is NO
 * capabilities: a guest request whose grants are unreadable can do nothing, which is the
 * same answer as a link that grants nothing.
 */
function guestCapsOf(req: Request): GuestCapabilities | null {
  if (!req.headers.get(GUEST_CANVAS_HEADER)) return null;
  return readGuestCapabilities(req.headers.get(GUEST_CAPS_HEADER));
}

/** Guest write routes on this door, and the capability each needs. Anything not listed is
 *  denied to a guest outright — the same default-deny shape as `worker/guest-gate.ts`, so
 *  the two doors cannot drift into authorizing different things again (#297). The canvas
 *  DOCUMENT is absent on purpose: a guest edits it on the sync socket, as themselves,
 *  never through a route this process would author on their behalf. */
function guestMayWrite(caps: GuestCapabilities, path: string, method: string): boolean {
  const source = /^\/api\/components\/([^/]+)$/.exec(path);
  if (method === 'PUT' && source && !['promote', 'adopt', 'place'].includes(source[1] as string)) return caps.editSource;
  return false;
}

/**
 * What the huddle's agent worker may write once a guest has been in its room
 * (HUDDLE_GUEST_HEADER, server/voice-agent/guests.ts). The agent acts on a voice it cannot
 * tell from a member's, from inside the container, so without this its calls would be a
 * member's. The bound is the one a guest's chat turn has (GUEST_DENIED_TOOLS, server/agent.ts):
 * the canvas's document and its own component tier, and nothing the rest of the workspace
 * loads. Default-deny like `guestMayWrite`: the three writes the worker's tools make are
 * listed, and the shared tier is refused where the module is known (the component PUT below).
 */
function huddleGuestMayWrite(path: string, method: string): boolean {
  if (method === 'POST') return path === BRIDGE_ROUTES.shapesCreate || path === BRIDGE_ROUTES.componentsPlace;
  const source = /^\/api\/components\/([^/]+)$/.exec(path);
  return method === 'PUT' && !!source && !['promote', 'adopt', 'place', 'call'].includes(source[1] as string);
}

// Per-chat durable state (ADR 0004): server-owned { sessionId, model, effort, forkNext },
// the single home that replaces browser localStorage. Persisted via blobStore (local disk
// in dev so a reload rehydrates; the edge's workspace-blob door in the container). Config is not data-loss-critical, so
// a load error just starts empty.
const chatMeta = new ChatMetaStore(blobStore, WORKSPACE);
try {
  await chatMeta.load();
} catch (err) {
  console.error('[chatmeta] load failed; starting empty:', err);
}

const SESSIONS_DIR = `${process.env.HOME ?? '/root'}/.claude/projects`;
// #356: session Transcripts are FILES (CONTEXT.md → Record vs File) — one opaque object per
// session, NOT a tar of this dir. The store is the only thing that reads or writes them: a turn
// puts the one session it touched, a resume fetches the one session it needs, boot fetches none.
const transcripts = new TranscriptStore(blobBackend, SESSIONS_DIR);

// THE TARBALL SINKS ARE GONE (#366, ADR-0022). `shared-components`, `canvas-dirs` and `skills`
// each tarred a directory tree over ONE R2 key at turn completion — a full replace, which made
// every flush the write half of a read-modify-write whose read happened at boot. On 2026-07-29
// a boot that restored nothing flushed an empty tree over the only copy and destroyed every
// own-tier Component, every custom handler and every workspace skill at once. The empty-archive
// guard that shipped after it went too, because it guarded a write path that no longer exists:
// Components, their data files and Workspace skills are Records in D1, written one row at a
// time through the platform RPC, and the filesystem is a rendering of them.
//
// `chatMeta` is the one Persistable left, and it is not workspace content: it is the per-chat
// `{sessionId, model, effort}` map, written whole as JSON rather than snapshotted off a
// directory, so an empty source tree is not a state it can have. The sink stays for it — the
// health it reports at /api/status is what makes a silent save failure visible, which is the
// class of bug that hid the dead sessions watcher.
const sink = new PersistSink();
sink.register(chatMeta.persistable());

/** ADR 0003 turn-completion batch — chatMeta, in dev and prod alike, for resume and
 *  cross-device rehydrate. Nothing else: Records persist at author time through their own
 *  write path (a store failure fails the tool call), and the turn's Transcript is put as one
 *  object after settle — see `turnDeps.backupTranscript`. */
async function onTurnComplete(): Promise<void> {
  await sink.flush('chatMeta');
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
  });

async function readBody(req: Request): Promise<Record<string, unknown>> {
  try {
    return (await req.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** The canvas SSE stream, reduced to the screenshot round-trip (#297): the document travels
 *  over the sync WebSocket now, so this carries `screenshot` frames and nothing else. It
 *  opens with a comment frame rather than a state prime — there is no state here to prime. */
function canvasStream(channel: ScreenshotChannel, viewer: string | null): Response {
  const clients = channel.clients;
  let self: CanvasSubscriber;
  const stream = new ReadableStream({
    start(controller) {
      // The subscriber record — not the bare controller — is what the set holds now, so a
      // `page` frame can be addressed at one person. `viewer` is whatever the edge stamped
      // and null for a guest; see CANVAS_VIEWER_HEADER.
      self = { controller, viewer };
      clients.add(self);
      markAlive();
      ensureReaper();
      controller.enqueue(sseComment('subscribed')); // opens + flushes the stream
    },
    cancel() {
      clients.delete(self);
      console.log(`[clients] canvas ${channel.canvasId} stream cancel -> canvas=${clients.size} chat=${chatHub.subscriberCount()}`);
    },
  });
  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'access-control-allow-origin': '*',
    },
  });
}

/** The chat plane (server/chat-hub.ts): the one multiplexed SSE subscriber set, the
 * chat→canvas binding + guest-chat ownership the #220 confinement guards consult, and the
 * turn abort plane. Exported so tests drive the seam through the hub instead of scrubbing
 * module singletons — the canvas plane's `canvasSessions`, for the chat side. */
export const chatHub = createChatHub({ persistedCanvas: (chatId) => chatMeta.get(chatId).canvas });

/** The canvases the edge says this member may open (`CANVAS_ALLOWED_HEADER`); null when the
 *  request carries none. A header that does not parse allows nothing. */
function allowedCanvasesOf(req: Request): ReadonlySet<string> | null {
  const raw = req.headers.get(CANVAS_ALLOWED_HEADER);
  if (raw === null) return null;
  try {
    const ids: unknown = JSON.parse(raw);
    if (Array.isArray(ids) && ids.every((id) => typeof id === 'string')) return new Set(ids as string[]);
  } catch {
    /* falls through to the empty set */
  }
  return new Set();
}

/** The canvases the edge says this member may not open (`CANVAS_HIDDEN_HEADER`); null when the
 *  request carries none or it does not parse. */
function hiddenCanvasesOf(req: Request): string[] | null {
  const raw = req.headers.get(CANVAS_HIDDEN_HEADER);
  if (raw === null) return null;
  try {
    const ids: unknown = JSON.parse(raw);
    if (Array.isArray(ids) && ids.every((id) => typeof id === 'string')) return ids as string[];
  } catch {
    /* falls through to null */
  }
  return null;
}

/** The shape ids a chat's own recorded turns say it made (what vouches for its card, see
 *  `chat-home.ts`). A history that cannot be read says none. */
async function madeShapeIdsOf(chatId: string): Promise<ReadonlySet<string>> {
  const sessionId = chatMeta.get(chatId).sessionId;
  if (!sessionId) return new Set();
  let text = '';
  for (const path of await findSessionJsonl(SESSIONS_DIR, sessionId)) text += `\n${await Bun.file(path).text()}`;
  return shapeIdsInHistory(text);
}
let chatMadeShapeIds = madeShapeIdsOf;

/** Test seam, as `setCanvasRoomOpener` is: pass null to restore production. */
export function setChatMadeShapeIds(fn: ((chatId: string) => Promise<ReadonlySet<string>>) | null): void {
  chatMadeShapeIds = fn ?? madeShapeIdsOf;
}

/** The home of a chat that kept no canvas (`chat-home.ts`): decided once, for every caller, from
 *  every canvas of the workspace, and kept for a while so a refused bind rereads nothing. */
const BIND_ANSWER_MS = 30_000;
const chatHomes = createChatHomeIndex({
  openRoom: (canvasId) => openCanvasRoom(canvasId),
  madeShapeIds: (chatId) => chatMadeShapeIds(chatId),
  ttlMs: BIND_ANSWER_MS,
});

/** Keep the canvas a chat is on with the chat, so the binding survives a recycle. */
function rememberCanvas(chatId: string, canvasId: string): void {
  chatHub.bindCanvas(chatId, canvasId);
  if (chatMeta.get(chatId).canvas !== canvasId) {
    chatMeta.set(chatId, { canvas: canvasId });
    void sink.flush('chatMeta');
  }
}

/** Is this chat on a canvas the caller may not open? A chat with a conversation but no recorded
 *  canvas (one from before chats kept theirs) is not the default canvas's: it binds to the canvas
 *  the request names only when that canvas allows the caller and is the chat's home, the one
 *  canvas its card (vouched for by the chat's own history) is on (see `chat-home.ts`), and is
 *  refused otherwise. A chat with no conversation yet has nothing to read and binds on its send.
 *  The answer to the caller is the same 404 an unknown chat gets. */
async function chatRefused(req: Request, ...chatIds: string[]): Promise<Response | null> {
  const allowed = allowedCanvasesOf(req);
  if (!allowed) return null;
  for (const id of chatIds) {
    const canvas = chatHub.canvasOf(id);
    if (canvas !== undefined) {
      if (!allowed.has(canvas)) return json({ error: 'not found' }, 404);
    } else if (chatMeta.get(id).sessionId) {
      const named = req.headers.get(CANVAS_ID_HEADER) ?? new URL(req.url).searchParams.get('canvas');
      const hidden = hiddenCanvasesOf(req);
      if (!named || !allowed.has(named) || !hidden) return json({ error: 'not found' }, 404);
      // Every canvas of the workspace: the ones this caller may open and the ones they may not.
      if ((await chatHomes.homeOf(id, [...new Set([...allowed, ...hidden])])) !== named) return json({ error: 'not found' }, 404);
      rememberCanvas(id, named);
    }
  }
  return null;
}

// --- idle liveness: why the CF container can sleep ---
// A browser holds SSE streams open; the sandbox's per-forward inflight hold keeps the
// container awake for as long as each forward is open. The CF preview-proxy never
// propagates a client disconnect to the container, and the forward's inflight hold
// does NOT release when we close/error the stream from here either (proven via bootAt:
// the hold sticks whether the client is gone or still connected). So the container
// cannot idle-sleep on its own while any tab has ever opened a stream. Instead the
// client POSTs /api/alive while its streams are open; when no beat lands within
// STALE_MS there's no live tab, and the reaper exits the process (see ensureReaper) —
// which stops the container. STALE_MS must exceed the client's beat interval (BEAT_MS)
// with margin — 90s tolerates ~2 missed 30s beats (blips). Override via env.
const STALE_MS = Number(process.env.CANVAS_STREAM_STALE_MS ?? 90_000);
let lastAlive = Date.now();
let reaper: ReturnType<typeof setInterval> | null = null;
function markAlive(): void {
  lastAlive = Date.now();
}
function ensureReaper(): void {
  if (reaper) return;
  reaper = setInterval(() => {
    if (Date.now() - lastAlive <= STALE_MS) return; // a live tab beat recently — stay warm
    // No heartbeat for STALE_MS => no live browser. The sandbox CANNOT sleep while our
    // SSE forwards are open, and their teardown never reaches the container: the CF
    // preview-proxy doesn't propagate a client disconnect, and closing/erroring from
    // our side doesn't settle the forward either (proven — the DO's inflight hold
    // sticks, so it never idles). The one lever we have is to exit: dev.ts and
    // container-start exit with us, CF stops the container, and the next request
    // cold-boots. Nothing is flushed on the way out any more (#297): canvas state lives in
    // the room, which the Durable Object persists, so an exit here loses nothing.
    if (reaper) {
      clearInterval(reaper);
      reaper = null;
    }
    // Only self-exit inside the CF container (where it maps to container sleep). In
    // local dev there is nothing to sleep, so never kill the developer's dev server.
    if (!process.env.IS_SANDBOX) return;
    console.log(`[idle] no client heartbeat for ${STALE_MS}ms -> exit so the container can sleep`);
    process.exit(0);
  }, 10_000);
}

function broadcastChat(chatId: string, ev: ChatEvent): void {
  // Build the on-wire frame through the shared type, so a new ChatEvent kind added
  // in only one place fails the build here until the frame shape accounts for it.
  // The hub owns the fan-out (subscribers, the guest filter, dead-controller cleanup).
  chatHub.broadcast({ chatId, ...ev } satisfies ChatFrame);
}

/** Test seam (#220): drive the shared chat broadcast directly to pin the guest filter. */
export const broadcastChatEvent = broadcastChat;

/** The confirm cards of tainted turns (server/confirm-broker.ts), asked into and answered on the
 *  chat plane. Exported so a test asks a card without a model in the loop. */
export const confirmBroker = createConfirmBroker({ broadcast: broadcastChat });

/** Subscribe to ALL chats' events (SSE), one stream per client. Subscribe BEFORE sending.
 * A guest subscription (#220) registers with its canvas so broadcastChat filters frames. */
function chatStream(guestCanvas?: string, allowedCanvases?: ReadonlySet<string>): Response {
  let self: ReadableStreamDefaultController;
  let ping: ReturnType<typeof setInterval>;
  const stream = new ReadableStream({
    start(controller) {
      self = controller;
      chatHub.subscribe(controller, guestCanvas, allowedCanvases);
      markAlive();
      ensureReaper();
      controller.enqueue(sseComment('subscribed')); // comment frame: opens + flushes the stream
      // Heartbeat: keeps the connection from going idle-dead during a long silent think, and
      // a closed socket (bridge died) trips EventSource.onerror on the client -> "reconnecting".
      ping = setInterval(() => {
        try {
          controller.enqueue(sseComment('ping'));
        } catch {
          clearInterval(ping);
          chatHub.unsubscribe(controller);
          console.log(`[clients] chat ping dead-controller -> chat=${chatHub.subscriberCount()} canvas(default)=${DEFAULT_CANVAS_ID ? screenshotChannels.get(DEFAULT_CANVAS_ID).clients.size : 0}`);
        }
      }, 15000);
    },
    cancel() {
      clearInterval(ping);
      chatHub.unsubscribe(self);
      console.log(`[clients] chat stream cancel -> chat=${chatHub.subscriberCount()} canvas(default)=${DEFAULT_CANVAS_ID ? screenshotChannels.get(DEFAULT_CANVAS_ID).clients.size : 0}`);
    },
  });
  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'access-control-allow-origin': '*',
    },
  });
}


/** The session's id just landed (the turn's `init` event): seed ChatMeta right away so the
 * resume pointer holds mid-turn, and bind the chat to its canvas — the guest stream filter's
 * binding (#220). */
export function onSessionStart(chatId: string, sessionId: string, canvasId?: string): void {
  if (chatMeta.get(chatId).sessionId !== sessionId) chatMeta.set(chatId, { sessionId });
  if (canvasId) chatHub.bindCanvas(chatId, canvasId);
}

/**
 * E2E shim (.claude/skills/worktree — "shim only what blocks e2e"). The one thing a spec cannot
 * drive is the Claude SDK turn itself: it needs a real OAuth token and a real model round-trip.
 * Under `E2E_MODE=1` (exported by scripts/with-worktree-port.sh, and only outside production)
 * the SDK call is replaced by a turn that emits the two events the settle path keys on — `init`
 * with a session id, then `done`. Everything after that is the REAL pipeline: the session
 * stamp and the transcript backup. Nothing else is stubbed.
 */
const E2E_MODE = process.env.NODE_ENV !== 'production' && process.env.E2E_MODE === '1';
async function* e2eRunChat(...args: Parameters<typeof runChat>): AsyncGenerator<ChatEvent> {
  const [store, message] = args;
  const sessionId = `e2e-session-${crypto.randomUUID()}`;
  yield { kind: 'init', sessionId };
  // #310 shim: a message `draw:<marker>` makes the stub agent draw TWO notes in TWO separate
  // tool calls, seconds apart, through the REAL create_shapes handler — so an e2e spec can
  // watch the first note appear in a browser while the turn is still running (the progressive
  // claim), not only after it settles. Only the model's decision to call the tool is faked.
  const marker = /^draw:(\S+)$/.exec(message.trim())?.[1];
  if (marker) {
    const create = createCanvasTools(store).find((t) => t.name === 'create_shapes')!;
    for (const [i, suffix] of ['a', 'b'].entries()) {
      const r = (await create.handler({ shapes: [{ type: 'note', x: 100 + i * 300, y: 100, text: `${marker}-${suffix}` }] } as never, undefined as never)) as {
        content: Array<{ text?: string }>;
        isError?: boolean;
      };
      // A commit failure comes back as the tool's OWN error result — surface it as the turn's
      // error rather than reporting a cheerful done over an unchanged canvas.
      if (r.isError) {
        yield { kind: 'done', sessionId, costUsd: 0, error: r.content[0]?.text ?? 'canvas write failed' };
        return;
      }
      if (suffix === 'a') await Bun.sleep(4000);
    }
  }
  yield { kind: 'done', sessionId, costUsd: 0 };
}

/** The turn's collaborators, each bound to its singleton. `runChatTurn` (below) turns a request
 * into a `TurnInput` and hands it here; `server/turn.ts` owns the phase order. */
const turnDeps: TurnDeps = {
  aborters: chatHub.aborters,
  // The agent's view_canvas round-trip, over the canvas's screenshot SSE channel (#297).
  requestScreenshot: (canvasId) => screenshotChannels.get(canvasId).requestScreenshot,
  selectPage: (canvasId) => screenshotChannels.get(canvasId).selectPage,
  // #310: the chat agent draws into the room, like every other canvas write since #305.
  // Indirected through the mutable `openCanvasRoom` so `setCanvasRoomOpener` swaps it in tests.
  openCanvasRoom: (canvasId) => openCanvasRoom(canvasId),
  // Lambda, not the binding: `canvasAssetFetcherFor` is declared below this object.
  fetchAsset: (canvasId) => canvasAssetFetcherFor(canvasId),
  defaultCanvasId: DEFAULT_CANVAS_ID,
  // ADR-0022 / #361: render the workspace's skill Records to `.claude/skills/` before the SDK
  // scans it.
  materializeSkills: () => materializeSkills(),
  runChat: E2E_MODE ? e2eRunChat : runChat,
  broadcast: broadcastChat,
  onSessionStart,
  stampSession: (chatId, sessionId) => chatMeta.set(chatId, { sessionId }),
  onTurnComplete,
  // Mirror the transcript to the workspace's storage (through the edge) keyed by sessionId so resume can restore it
  // after a recycle.
  // Best-effort — never fails a turn.
  backupTranscript: (sessionId) =>
    transcripts.put(sessionId).catch((err) => console.error('[transcript] backup failed:', err)),
  // #356: boot downloads no transcripts, so a resumed turn fetches its OWN session — one object,
  // at the moment it is needed. Deliberately NOT `.catch`ed: a failed fetch must fail the turn
  // rather than let the agent resume with no history and answer as if there were none.
  materializeTranscript: (sessionId) => transcripts.materialize(sessionId, CANVAS_CWD),
  sendToChat: (targetChatId, message, canvasId, author, tainted) => sendToChat(targetChatId, message, canvasId, author, tainted),
  confirms: confirmBroker,
};

/** Cross-chat messaging (the agent's send_message tool): post into another chat card's
 * thread and kick its turn — the same dispatch the human's /send uses, minus the wire
 * concerns (subscriber gate, guest gates: an agent-initiated send is member-context by
 * construction). One turn per chat still holds: an in-flight target refuses delivery.
 * Exported for tests (paired with setChatTurnDispatcher). */
export function sendToChat(targetChatId: string, message: string, canvasId?: string, author?: string | null, tainted = false): { ok: true } | { ok: false; error: string } {
  if (chatHub.busy(targetChatId)) return { ok: false, error: 'that chat has a turn in flight — try again after it settles' };
  const meta = chatMeta.get(targetChatId);
  const effort = meta.effort && meta.effort !== 'default' ? meta.effort : undefined;
  // The SENDER's canvas routes the turn (the target card was validated against that store);
  // the recycled-away hub canvas binding is the fallback, not the source of truth.
  const as = asConversationOwner(targetChatId, author ?? undefined, false);
  // A tainted turn's message carries whatever steered it, so the chat it lands in is tainted
  // from here on, and this turn of it too (see `taintChat`).
  const targetTainted = taintChat(targetChatId, tainted);
  dispatchChatTurn(targetChatId, message, meta.sessionId, [], meta.model, false, effort, canvasId ?? chatHub.canvasOf(targetChatId), undefined, undefined, undefined, as.author, as.guest, targetTainted);
  return { ok: true };
}

/**
 * Is the turn about to run in `chatId` tainted (`server/turn-permissions.ts`)? It is if the caller
 * says so (`now`: the canvas is exposed, or the message came from a tainted turn) or the chat
 * already is: a guest has spoken in it, or an earlier turn of it was tainted. A tainted turn
 * marks its chat, and the mark is kept with the conversation like the guest's is. This is the ONE
 * place that decides: a guest's turn is tainted here by the guest mark its send set first, and
 * nothing downstream (`runTurn`, `runChat`) works it out again.
 */
function taintChat(chatId: string, now: boolean): boolean {
  const meta = chatMeta.get(chatId);
  const tainted = now || !!meta.tainted || !!meta.guest;
  if (tainted && !meta.tainted) {
    chatMeta.set(chatId, { tainted: true });
    void sink.flush('chatMeta');
  }
  return tainted;
}

/**
 * Whose turn a send into `chatId` starts. A turn resumes the conversation's session, so
 * everything said in it before steers what the agent does next. In a conversation a guest has
 * spoken in, that includes the guest: a member's message there (their own send, or their
 * agent's send_message) starts a turn the guest's words still shape. So it runs as the
 * guest's: the guest's mark on what it writes (held from members), a guest turn's tools, and
 * none of the workspace's connected tools.
 */
function asConversationOwner(chatId: string, author: string | undefined, guest: boolean): { author: string | undefined; guest: boolean } {
  const mark = chatMeta.get(chatId).guest;
  return mark ? { author: mark, guest: true } : { author, guest };
}

// Test seam: swap the turn's agent (`turnDeps.runChat`) on the live deps object. The
// canvas-routing test needs the REAL runChatTurn (session resolution is what it tests)
// with a fake agent — and `mock.module('./agent.ts')` can't deliver that once another
// test file has already imported this module (bun's module cache binds first, so the
// mock silently never applies and the real SDK runs). Production never calls this.
// --- the canvas room (ADR-0019, #305) -------------------------------------------------
//
// Canvas state lives in the canvas's Durable-Object-hosted sync room, not in this process:
// since #290 every browser reads from the room, so a write to the in-memory session store
// is a write nobody reads. Each write handler opens a store on the room for the duration of
// ONE call — open → mutate → flush → discard (`src/remote-store.ts`) — which is also why
// there is no cached store here to go stale behind a human's edits.
const canvasEdgeConfig = {
  origin: webPocEnv.PLATFORM_RPC_ORIGIN,
  // This container's workspace key (#374; derived by `loadWebPocEnv` in local dev), never the
  // shared secret: it authenticates this workspace's canvases and no other's.
  secret: webPocEnv.WORKSPACE_KEY,
};
const productionRoomOpener = canvasRoomOpener(canvasEdgeConfig);
/** How `read_image` reaches the pixels: they live behind the edge's asset route since #290,
 *  and the container has no session, so it presents its own read-only credential (#340).
 *  Per-canvas, like the room opener above — the credential is accepted for ANY canvas, so
 *  the canvas the turn is on is what narrows it. */
const canvasAssetFetcherFor = canvasAssetFetcher(canvasEdgeConfig);
let openCanvasRoom = productionRoomOpener;

/** Test seam, as `setTurnRunChat` is: pass null to restore production. */
export function setCanvasRoomOpener(fn: ((canvasId: string) => Promise<RemoteCanvasStore>) | null): void {
  openCanvasRoom = fn ?? productionRoomOpener;
}

/**
 * Run one canvas write against the room and answer with its result.
 *
 * `flush()` is awaited BEFORE the response, and a flush failure is a 502, never a 200 with
 * a cheerful body: the mutations go one at a time, so a mid-batch failure leaves the room
 * holding a prefix of what the caller asked for, and `openRemoteCanvasStore` poisons itself
 * rather than pretend otherwise. The agent must see that as a tool error — "I drew it" over
 * an unchanged canvas is the expensive failure mode.
 *
 * An op that refuses (`OpResult.isError`) never reaches flush: nothing it queued should
 * land, and discarding the store is how that is enforced.
 */
async function inRoom(
  canvasId: string,
  // Awaited, so an op that has to reach the Record store (promote/adopt) keeps the same
  // shape as every other route: refuse before the flush, and its error is the response.
  run: (store: RemoteCanvasStore) => OpResult | Record<string, unknown> | Promise<OpResult | Record<string, unknown>>,
): Promise<Response> {
  let store: RemoteCanvasStore;
  try {
    store = await openCanvasRoom(canvasId);
  } catch (e) {
    return json({ error: `canvas ${canvasId} is unreachable: ${(e as Error).message}` }, 502);
  }
  let result: OpResult | Record<string, unknown>;
  try {
    result = await run(store);
  } catch (e) {
    return json({ error: (e as Error).message }, 400);
  }
  if (isOpResult(result) && result.isError) return json({ error: result.text }, 400);
  try {
    await store.flush();
  } catch (e) {
    return json({ error: `canvas write failed: ${(e as Error).message}` }, 502);
  }
  return json(isOpResult(result) ? { text: result.text } : result);
}

const isOpResult = (r: OpResult | Record<string, unknown>): r is OpResult => typeof (r as OpResult).text === 'string';

export function setTurnRunChat(fn: TurnDeps['runChat']): () => void {
  const prev = turnDeps.runChat;
  turnDeps.runChat = fn;
  return () => {
    turnDeps.runChat = prev;
  };
}

/** Run one turn for a chat and broadcast its events. Fire-and-forget (output is the SSE).
 * The turn runs against the session for `requestCanvasId` (the request's active canvas, #79)
 * so the agent reads/draws on the canvas the human is on; absent ⇒ the default store.
 * The lifecycle itself lives in `server/turn.ts`. */
function runChatTurn(chatId: string, message: string, sessionId: string | null, images: CanvasImage[], model?: string, forkSession?: boolean, effort?: string, requestCanvasId?: string, mcpTokens?: Record<string, string>, mcpDisallowed?: string[], viewer?: string, author?: string, guest?: boolean, tainted?: boolean): void {
  runTurn({ chatId, message, sessionId, images, model, forkSession, effort, canvasId: requestCanvasId, mcpTokens, mcpDisallowedTools: mcpDisallowed, viewer, author, guest, tainted }, turnDeps);
}

// Test seam: the turn dispatcher is indirected so a test can substitute a spy and
// assert that a turn was (or, on the 425 reject path, was NOT) dispatched without
// invoking the real agent SDK. Production calls runChatTurn unchanged.
let dispatchChatTurn: typeof runChatTurn = runChatTurn;
export function setChatTurnDispatcher(fn: typeof runChatTurn): () => void {
  const prev = dispatchChatTurn;
  dispatchChatTurn = fn;
  return () => {
    dispatchChatTurn = prev;
  };
}

// The cwd sessions ran under (matches agent.ts's query cwd), so transcript restore lands the JSONL
// at the exact path SDK resume reads. Restore before a resumed turn (which the SDK cwd re-derives).
const CANVAS_CWD = process.env.CANVAS_CWD ?? process.cwd();

// Huddle agent workers (ADR-0017): one child process per live voice room, spawned on the
// edge's ensure poke and reaped by its own liveness rule (exits when the last human
// leaves) — the 4h max-duration kill here is the absurdity backstop.
const huddleSupervisor = createHuddleSupervisor<{
  agentToken: string;
  livekitUrl: string;
  apiKey: string;
  apiSecret: string;
}>({
  maxDurationMs: 4 * 60 * 60 * 1000,
  spawn: (canvasId, arg) => {
    const child = Bun.spawn(['bun', resolve(import.meta.dir, 'voice-agent/main.ts')], {
      cwd: CANVAS_CWD,
      env: {
        ...process.env,
        HUDDLE_CANVAS: canvasId,
        LIVEKIT_URL: arg?.livekitUrl ?? '',
        LIVEKIT_AGENT_TOKEN: arg?.agentToken ?? '',
        LIVEKIT_API_KEY: arg?.apiKey ?? '',
        LIVEKIT_API_SECRET: arg?.apiSecret ?? '',
        BRIDGE_ORIGIN: `http://127.0.0.1:${PORT}`,
      },
      // Worker output to a per-canvas file (not 'inherit'): bridge stdout is unreadable
      // after the fact, which made every huddle failure require a foreground re-run to
      // diagnose. /tmp/huddle-<canvas>.log is tail-able by anyone in the container.
      stdout: Bun.file(`/tmp/huddle-${canvasId.replace(/[^\w-]/g, '_')}.log`),
      stderr: Bun.file(`/tmp/huddle-${canvasId.replace(/[^\w-]/g, '_')}.log`),
    });
    const exitCbs: Array<() => void> = [];
    void child.exited.then(() => {
      console.log(`[huddle] worker for ${canvasId} exited`);
      for (const cb of exitCbs) cb();
    });
    console.log(`[huddle] spawned agent worker for ${canvasId} (pid ${child.pid})`);
    return { kill: () => child.kill(), onExit: (cb) => exitCbs.push(cb) };
  },
});

export async function handleRequest(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
          'access-control-allow-headers': 'content-type',
        },
      });
    }

    // Liveness: any POST to /api/* means a live client is acting (drawing, chatting,
    // or an explicit heartbeat), so the reaper must not cull its streams. The client
    // beats here on a timer while its streams are open; stops when it goes idle/closes.
    if (req.method === 'POST' && path.startsWith('/api/')) markAlive();
    if (path === '/api/alive' && req.method === 'POST') {
      return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*' } });
    }

    // #320: the bridge's own guest check for the canvas + component surface, derived from
    // the SAME capabilities the edge gate used. Default-deny (`guestMayWrite` lists the
    // writes, nothing else), and deliberately redundant with the gate: these handlers write
    // to the room under the container's service credential, which is precisely what made a
    // guest's write authorize as the container in #297. Chat is not in scope here — it has
    // its own confinement below, keyed on the same header.
    const guestCaps = guestCapsOf(req);
    if (
      guestCaps &&
      req.method !== 'GET' &&
      (path.startsWith('/api/canvas/') || path.startsWith('/api/components')) &&
      !guestMayWrite(guestCaps, path, req.method)
    ) {
      return json({ error: 'guest_not_permitted' }, 403);
    }
    // The voice agent in a huddle a guest has joined: the same bound, on every write route
    // of this door (skills and chat included), not only the canvas and component ones.
    const huddleGuest = req.headers.has(HUDDLE_GUEST_HEADER);
    if (huddleGuest && req.method !== 'GET' && !huddleGuestMayWrite(path, req.method)) {
      return json({ error: 'guest_not_permitted' }, 403);
    }

    // Huddles (ADR-0017): the edge join flow pokes here to ensure the agent worker for a
    // canvas's voice room. The agent's room token arrives edge-minted in a header (signing
    // keys never enter the container); single-flight per canvas via the supervisor.
    if (path === '/api/huddle/ensure' && req.method === 'POST') {
      const canvasId = req.headers.get(HUDDLE_CANVAS_HEADER);
      const agentToken = req.headers.get(HUDDLE_AGENT_TOKEN_HEADER);
      const livekitUrl = req.headers.get(LIVEKIT_URL_HEADER);
      if (!canvasId || !agentToken || !livekitUrl) return json({ error: 'missing huddle headers' }, 400);
      const { joined } = huddleSupervisor.ensure(canvasId, {
        agentToken,
        livekitUrl,
        // Inference credentials (documented custody deviation — see worker/huddle.ts).
        apiKey: req.headers.get(LIVEKIT_API_KEY_HEADER) ?? '',
        apiSecret: req.headers.get(LIVEKIT_API_SECRET_HEADER) ?? '',
      });
      return json({ ok: true, joined });
    }

    // (The in-process web-poc mount that served `/api/auth/*` here went with the container's
    // database in ADR-0018 / #266. It is an EDGE route; local dev since #263 runs the edge
    // Worker, where vite proxies it.)

    // --- canvas ---
    // Every canvas route resolves its canvasId from the request (x-canvas-id header /
    // ?canvas=, default 'default') and opens the ROOM for it. Since #297 there is no
    // per-canvas state in this process at all — only the screenshot SSE channel.
    if (path === BRIDGE_ROUTES.canvas && req.method === 'GET') {
      // Reads come from the ROOM too (#305): reading the session store would answer with
      // this process's stale copy while every browser looks at a different canvas.
      try {
        const store = await openCanvasRoom(canvasIdFrom(req, url));
        const state = store.getState();
        // `?page=` narrows the answer to one page. A whole canvas is more than an agent's
        // response budget on a busy board — the failure it fixes is a read that overruns
        // the MCP limit, whose only workaround was dumping the canvas to a file. The PAGE
        // LIST is always returned in full: it is how the caller learns what to ask for.
        const page = url.searchParams.get('page') ?? undefined;
        return json({ ...state, shapes: shapesOnPage(state.shapes, state.pages ?? [], page) } satisfies CanvasState);
      } catch (e) {
        // An unknown page is the caller's mistake, not the room's — 400, with the list.
        const message = (e as Error).message;
        return json({ error: message }, message.startsWith('no page ') ? 400 : 502);
      }
    }
    // Public build stamps (#74, ADR-0025): the SHA and the released version baked into this
    // container image, and NOTHING else. deploy.sh polls this at the edge WITHOUT a session
    // to confirm a rollout is live, and a release asserts BOTH — the version is what the tag
    // claims went live, so it has to be checkable from outside. Kept separate from
    // /api/status (which exposes the turn-artifact health + client counts and stays
    // edge-gated).
    //
    // SECURITY-cs_gate sized this surface at exactly one non-sensitive field and rated it a
    // "minor info disclosure". It is now two, deliberately: a semver reveals strictly less
    // than the git SHA already served here, so the rating is unchanged. Anything beyond
    // these two belongs on the gated /api/status.
    if (path === '/api/buildrev' && req.method === 'GET') {
      return json({ buildRev: BUILD_REV, version: VERSION });
    }
    // Container health in one read. The canvas-persistence half of this (degraded, live
    // version/shape counts, save-health, unsavedVersions) went with the sync plane in #297:
    // the room persists the document, so there is no local save to be silently failing.
    if (path === '/api/status' && req.method === 'GET') {
      const canvasClients = screenshotChannels.get(canvasIdFrom(req, url)).clients;
      return json({
        buildRev: BUILD_REV,
        backend: webPocEnv.WORKSPACE_BLOBS === 'edge' ? 'edge' : 'fs',
        // ADR 0003: the turn-completion artifacts (sessions/components/skills) report
        // health here, so a silent save failure is visible.
        artifacts: sink.healthSnapshot(),
        // Split client counts: the chat hub's subscribers are the warmth driver (their 15s
        // ping pins the container), canvasClients is pingless. Both must reach 0 for the
        // container to idle-sleep. Chat subscribers self-clean (ping enqueue throws on a dead
        // controller); canvasClients only shrinks on cancel(), so it can lag.
        clients: canvasClients.size,
        chatClients: chatHub.subscriberCount(),
        canvasClients: canvasClients.size,
        uptimeMs: Date.now() - BOOT_AT,
        at: Date.now(),
      });
    }
    // The screenshot channel (#297): `GET /api/canvas/stream` is no longer part of the sync
    // plane — it carries the agent's view_canvas ask and nothing else.
    if (path === '/api/canvas/stream' && req.method === 'GET') {
      return canvasStream(screenshotChannels.get(canvasIdFrom(req, url)), req.headers.get(CANVAS_VIEWER_HEADER));
    }
    // Ask ONE viewer's editor to switch page (never a document mutation — see SelectPageBody).
    // The viewer is the edge-stamped header, never the body: a client that could name its
    // own target could move somebody else's screen. Absent header ⇒ nobody is targeted,
    // and `asked: 0` says so rather than quietly reading as success.
    if (path === BRIDGE_ROUTES.selectPage && req.method === 'POST') {
      const parsed = SelectPageBody.safeParse(await readBody(req));
      if (!parsed.success) return json({ error: wireError(parsed.error) }, 400);
      const asked = screenshotChannels
        .get(canvasIdFrom(req, url))
        .selectPage(parsed.data.pageId, req.headers.get(CANVAS_VIEWER_HEADER));
      return json({ asked });
    }
    // MCP's read_image (the in-canvas agent's tool, over the wire): the same `readImageOp`
    // and the same per-canvas asset fetcher, so the container credential stays bound to
    // the canvas this request names.
    if (path === BRIDGE_ROUTES.canvasImage && req.method === 'GET') {
      const id = url.searchParams.get('id');
      if (!id) return json({ error: 'id is required' }, 400);
      const canvasId = canvasIdFrom(req, url);
      try {
        const r = await readImageOp(await openCanvasRoom(canvasId), id, canvasAssetFetcherFor(canvasId));
        if (!('image' in r)) return json({ error: r.text }, 404);
        return json(r.image satisfies CanvasImageResult);
      } catch (e) {
        return json({ error: (e as Error).message }, 502);
      }
    }
    // MCP's view_canvas: the same browser round-trip as the in-canvas agent's. `url: null`
    // means no tab answered, which the tool reports rather than treats as a failure.
    if (path === BRIDGE_ROUTES.canvasView && req.method === 'POST') {
      const parsed = ViewCanvasBody.safeParse(await readBody(req));
      if (!parsed.success) return json({ error: wireError(parsed.error) }, 400);
      const shot = await screenshotChannels.get(canvasIdFrom(req, url)).requestScreenshot(parsed.data);
      return json({ url: shot } satisfies ViewCanvasResult);
    }
    if (path === BRIDGE_ROUTES.deleteShapes && req.method === 'POST') {
      const parsed = DeleteShapesBody.safeParse(await readBody(req));
      if (!parsed.success) return json({ error: wireError(parsed.error) }, 400);
      return inRoom(canvasIdFrom(req, url), (store) => ({ version: store.remove(parsed.data.ids) }));
    }
    // (POST /api/canvas/clear went with the sync plane in #297. It cleared the in-process
    // store, which nothing has read since #290. The agent's clear_canvas tool clears the
    // room through the same seam as every other write.)
    if (path === '/api/canvas/screenshot' && req.method === 'POST') {
      const body = await readBody(req);
      const id = typeof body.id === 'string' ? body.id : '';
      const screenurl = typeof body.url === 'string' ? body.url : null;
      screenshotChannels.get(canvasIdFrom(req, url)).resolveScreenshot(id, screenurl);
      return json({ ok: true });
    }

    // --- shared component library (#55): the UI action for promote / adopt. Mirrors the
    // agent tools; each resolves the caller's canvas from the same x-canvas-id selection.
    // The hot-reload rev-bump lands in the ROOM, like every other canvas write.
    //
    // #297: the CROSS-canvas half of the shared-library fan-out is gone with the session
    // registry it fanned over. It bumped the in-memory stores of other canvases, which no
    // browser has read since #290 — so this only makes the code honest about what already
    // happened. A canvas other than the caller's re-imports a changed shared module on its
    // next load. Restoring a live cross-canvas bump needs a room-based fan-out (#320-adjacent).
    if (path === '/api/components/promote' && req.method === 'POST') {
      const canvasId = canvasIdFrom(req, url);
      const body = await readBody(req);
      const module = typeof body.module === 'string' ? body.module : '';
      return inRoom(canvasId, async (store) => ({
        ok: true,
        reloaded: await promoteToShared(canvasId, module, () => bumpAllComponents(store, nextComponentRev(store)), authoredStores.components(authorOf(req))),
      }));
    }
    if (path === '/api/components/adopt' && req.method === 'POST') {
      const canvasId = canvasIdFrom(req, url);
      const body = await readBody(req);
      const module = typeof body.module === 'string' ? body.module : '';
      return inRoom(canvasId, async (store) => ({
        ok: true,
        reloaded: await adoptFromShared(canvasId, module, () => bumpAllComponents(store, nextComponentRev(store)), authoredStores.components(authorOf(req))),
      }));
    }

    // Direct canvas mutation over the wire (MCP full access): the same ops the in-canvas
    // agent's tools call (create fills defaults, update merges the patch, place stamps the
    // component rev), minus the chat-card linking — an external client has no chat card.
    // normalizeShape (inside the ops) stays the single shape validator.
    if (path === BRIDGE_ROUTES.shapesCreate && req.method === 'POST') {
      const parsed = CreateShapesBody.safeParse(await readBody(req));
      if (!parsed.success) return json({ error: wireError(parsed.error) }, 400);
      return inRoom(canvasIdFrom(req, url), (store) => createShapesOp(store, parsed.data.shapes));
    }
    if (path === BRIDGE_ROUTES.shapesUpdate && req.method === 'POST') {
      const parsed = UpdateShapesBody.safeParse(await readBody(req));
      if (!parsed.success) return json({ error: wireError(parsed.error) }, 400);
      return inRoom(canvasIdFrom(req, url), (store) => updateShapesOp(store, parsed.data.shapes));
    }
    if (path === BRIDGE_ROUTES.componentsPlace && req.method === 'POST') {
      const parsed = PlaceComponentBody.safeParse(await readBody(req));
      if (!parsed.success) return json({ error: wireError(parsed.error) }, 400);
      return inRoom(canvasIdFrom(req, url), (store) => placeComponentOp(store, { ...parsed.data, rev: nextComponentRev(store) }));
    }
    if (path === BRIDGE_ROUTES.componentsCall && req.method === 'POST') {
      const parsed = CallComponentBody.safeParse(await readBody(req));
      if (!parsed.success) return json({ error: wireError(parsed.error) }, 400);
      const { id, command, args } = parsed.data;
      const cid = canvasIdFrom(req, url);
      return inRoom(cid, (store) => callComponent(store, cid, id, command, args));
    }

    // The component library over the wire (MCP full access): the edge MCP tools proxy
    // here — the bridge owns the container filesystem (single writer, like /api/skills).
    // Canvas-scoped via x-canvas-id; PUT mirrors the agent's write_component (write +
    // hot-reload bump + persist via the components sink).
    if (path === BRIDGE_ROUTES.components && req.method === 'GET') {
      const cid = canvasIdFrom(req, url);
      // `details` (name/description/tier) feeds the gallery; `components` stays for
      // existing consumers of the bare name list.
      // Local dev / no-edge only in practice: the EDGE answers this route now (#363) and
      // never proxies the GET here. Kept so `bun run dev` without the Worker still lists.
      const details = await listComponentDetails(cid);
      return json({ components: details.map((d) => d.name), details });
    }
    // Data files (write_data parity): non-executable siblings a component can import.
    // Same write + blunt-bump + sink-flush contract as the module PUT below.
    const dataRoute = /^\/api\/components\/data\/([^/]+)$/.exec(path);
    if (dataRoute && req.method === 'PUT') {
      const canvasId = canvasIdFrom(req, url);
      const name = decodeURIComponent(dataRoute[1] as string);
      const parsed = WriteDataBody.safeParse(await readBody(req));
      if (!parsed.success) return json({ error: wireError(parsed.error) }, 400);
      // The file lands (and persists) first; the hot-reload bump then goes to the ROOM, so an
      // unreachable room costs the reload, never the authored source.
      try {
        await writeDataFile(name, parsed.data.source, canvasId, authoredStores.components(authorOf(req)));
      } catch (e) {
        return json({ error: (e as Error).message }, 400);
      }
      return inRoom(canvasId, (store) => ({ ok: true, name, reloaded: bumpAllComponents(store, nextComponentRev(store)) }));
    }
    // POST /api/components/:module/render: write the module's file again from its Record. The
    // edge asks for it before a member's approval takes effect (worker/held-components.ts), so
    // what a member is then served is the text they approved and not a file left a version
    // behind. It only ever copies the store's text to disk, so who asks does not matter; a
    // guest's link and the voice worker's guest mark do not reach it (both default-deny).
    const renderRoute = /^\/api\/components\/([^/]+)\/render$/.exec(path);
    if (renderRoute && req.method === 'POST') {
      try {
        return json({ ok: true, rendered: await renderComponent(decodeURIComponent(renderRoute[1] as string), canvasIdFrom(req, url)) });
      } catch (e) {
        return json({ error: (e as Error).message }, 502);
      }
    }
    const componentRoute = /^\/api\/components\/([^/]+)$/.exec(path);
    if (componentRoute && req.method === 'GET') {
      const module = decodeURIComponent(componentRoute[1] as string);
      try {
        // A member's agent connected from outside is not shown the source of a held Component
        // (the in-canvas agent's read_component refuses the same way, server/agent.ts).
        const heldBy = req.headers.has(AGENT_CALL_HEADER) ? await heldAuthorOf(module, canvasIdFrom(req, url)) : null;
        if (heldBy) return json({ error: heldReadRefusal(module, heldBy) }, 409);
        return json({ module, source: await readComponent(module, canvasIdFrom(req, url)) });
      } catch (e) {
        return json({ error: (e as Error).message }, 404);
      }
    }
    if (componentRoute && req.method === 'PUT') {
      const canvasId = canvasIdFrom(req, url);
      const module = decodeURIComponent(componentRoute[1] as string);
      // #320: `guest_edit_source` is the OWN (canvas-scoped) tier ONLY. The accepted risk
      // is arbitrary JS in a member's browser BOUNDED TO THE INVITED CANVAS; a shared
      // module is the workspace's one source, imported by canvases the guest was never
      // invited to. The tier is filesystem state, so only this process can check it — the
      // edge gate authorized the route, not the target.
      if ((guestCaps || huddleGuest) && (await isShared(module, canvasId))) return json({ error: 'guest_not_permitted' }, 403);
      const parsed = WriteComponentBody.safeParse(await readBody(req));
      if (!parsed.success) return json({ error: wireError(parsed.error) }, 400);
      try {
        await writeComponent(module, parsed.data.source, canvasId, authoredStores.components(authorOf(req)));
      } catch (e) {
        return json({ error: (e as Error).message }, 400);
      }
      // A shared module used to bump every open canvas; that fan-out went with the session
      // registry (#297, see promote above). The caller's canvas reloads either way.
      return inRoom(canvasId, (store) => ({ ok: true, module, reloaded: bumpAllComponents(store, nextComponentRev(store)) }));
    }

    // PATCH: the same targeted edit the in-canvas agent's `edit_component` tool makes — one
    // implementation (`editComponent`), two surfaces. It exists as its own method rather than
    // as an edge-side read-modify-write over GET+PUT so the read and the write happen in the
    // process that owns the file: one hop instead of two, and the window in which another
    // writer can slip between them shrinks to in-process.
    // Guests never arrive here: `guestMayWrite` allows PUT only, so the door above 403s a
    // guest PATCH. That is deliberate — re-opening a guest write surface is its own decision.
    if (componentRoute && req.method === 'PATCH') {
      const canvasId = canvasIdFrom(req, url);
      const module = decodeURIComponent(componentRoute[1] as string);
      const parsed = EditComponentBody.safeParse(await readBody(req));
      if (!parsed.success) return json({ error: wireError(parsed.error) }, 400);
      try {
        await editComponent(
          module,
          parsed.data.old_string,
          parsed.data.new_string,
          canvasId,
          parsed.data.replace_all,
          authoredStores.components(authorOf(req)),
        );
      } catch (e) {
        // A missing or ambiguous anchor is the caller's mistake and its message says what to
        // do next, so it travels as a 400 rather than being flattened into a 500.
        return json({ error: (e as Error).message }, 400);
      }
      return inRoom(canvasId, (store) => ({ ok: true, module, reloaded: bumpAllComponents(store, nextComponentRev(store)) }));
    }

    // --- agent chat (multiplexed pub/sub) ---
    // GET  /api/chat/stream    — subscribe to ALL chats' events (one SSE per client)
    // POST /api/chat/:id/send  — run a turn in a chat; events broadcast (tagged) to subscribers
    if (path === '/api/chat/stream' && req.method === 'GET') {
      return chatStream(req.headers.get(GUEST_CANVAS_HEADER) ?? undefined, allowedCanvasesOf(req) ?? undefined);
    }
    // #177: the single writer of the workspace skills tree — the edge MCP `upload_skill`
    // proxies here. Content only (ADR-0013): plain files under .claude/skills/<name>/.
    // #361: the files are RECORDS now — `writeSkill` persists them before it touches disk, so
    // a store failure fails this call (a 500 the MCP tool reports) rather than reporting
    // success over an upload that evaporates at the next recycle. The wire contract is
    // unchanged; only where the files land moved.
    const skillRoute = /^\/api\/skills\/([^/]+)$/.exec(path);
    if (skillRoute && req.method === 'PUT') {
      // A skill is workspace-wide and every later turn loads it, so no link grants a guest
      // this. The edge gate already denies the route; this door does not rely on that.
      if (guestCaps) return json({ error: 'guest_not_permitted' }, 403);
      const name = SkillName.safeParse(decodeURIComponent(skillRoute[1] as string));
      const body = UploadSkillInput.safeParse(await req.json().catch(() => null));
      if (!name.success || !body.success) return json({ error: 'invalid skill upload' }, 400);
      // The belt-and-braces resolve check that used to sit here moved into `writeSkill`, which
      // is where a path becomes a filesystem location — materialization needs the same guard.
      const dropped = await writeSkill(name.data, body.data.files, authoredStores.skills(authorOf(req)));
      return json({ ok: true, skill: name.data, files: body.data.files.length, ...(dropped.length ? { droppedFrontmatter: dropped } : {}) });
    }
    const chatRoute = /^\/api\/chat\/([^/]+)\/send$/.exec(path);
    if (chatRoute && req.method === 'POST') {
      const chatId = decodeURIComponent(chatRoute[1] as string);
      const sendRefused = await chatRefused(req, chatId);
      if (sendRefused) return sendRefused;
      // Subscribe-before-send, enforced at the wire (not just the client's readiness
      // gate): the chat stream is shared — one SSE per client carries EVERY chat — so
      // "no subscriber for this chat" means no chat stream is open at all. With nobody
      // subscribed, the turn's events would broadcast into the void (there is no
      // replay), so reject early with 425 Too Early and dispatch nothing. Only a
      // race-losing / misbehaving client reaches here; the client gates on `subscribed`.
      // EXCEPT a headless send (x-headless-send, the e2e suite's request-only turns): no
      // subscriber exists BY DESIGN, and the turn persists to the session JSONL regardless.
      const headless = req.headers.get(HEADLESS_SEND_HEADER) === '1';
      if (!headless && chatHub.subscriberCount() === 0) return json({ error: 'no_subscribers', chatId }, 425);
      // One turn per chat, enforced at the wire (ADR-0011): a send while this chat's turn
      // runs would resume the SAME session concurrently (two SDK queries, one JSONL). The
      // client re-queues on 409 and drains on the turn's done frame; Stop-then-send is the
      // explicit way to talk over a running turn.
      if (chatHub.busy(chatId)) return json({ error: 'turn_in_flight', chatId }, 409);
      const body = await readBody(req);
      const message = typeof body.message === 'string' ? body.message.trim() : '';
      // Pasted screenshots: [{ media_type, data(base64) }]. Allow an image-only turn.
      const images = parseCanvasImages(body);
      if (!message && images.length === 0) return json({ error: 'message or image required' }, 400);
      // ADR 0004: sessionId/model/effort/fork are server-owned (ChatMeta), not in the body.
      const meta = chatMeta.get(chatId);
      const forkSession = chatMeta.consumeFork(chatId); // one-shot; cleared in memory now
      if (forkSession) void sink.flush('chatMeta'); // persist the clear so a recycle can't re-fork
      const effort = meta.effort && meta.effort !== 'default' ? meta.effort : undefined; // 'default' = let the model decide
      // Route the turn to the request's active canvas (#79): the agent draws on the canvas the
      // human is on (x-canvas-id / ?canvas), exactly how the canvas reads/SSE already resolve.
      // EXPLICIT canvas only (no default): the pad stamps x-canvas-id; an unaddressed send
      // routes to the default store.
      const requestCanvasId = req.headers.get(CANVAS_ID_HEADER) ?? url.searchParams.get('canvas') ?? undefined;
      // #220 slice 6: a GUEST send (edge-stamped x-guest-canvas). Member conversations are
      // view-only — a guest may address only the link's canvas, and only chats they started
      // themselves (an established chat that isn't guest-owned is somebody else's thread).
      const guestCanvas = req.headers.get(GUEST_CANVAS_HEADER) ?? undefined;
      // A chat's canvas is fixed once it has one: a send naming another is refused, before
      // anything (the guest mark, the canvas binding) is touched. `chatRefused` has settled the
      // home of a chat that kept none (`chat-home.ts`) and bound it, so what is left unbound is a
      // chat with no conversation yet, which binds on this send. The answer does not name the home.
      const home = chatHub.canvasOf(chatId);
      if (requestCanvasId && home !== undefined && home !== requestCanvasId) return json({ error: 'chat_canvas_mismatch', chatId }, 403);
      if (guestCanvas) {
        if (requestCanvasId !== guestCanvas) return json({ error: 'guest_canvas_mismatch', chatId }, 403);
        if (chatMeta.get(chatId).sessionId && !chatHub.isGuestChat(chatId)) {
          return json({ error: 'member_conversation_view_only', chatId }, 403);
        }
        chatHub.markGuestChat(chatId);
        // Kept with the conversation, and across a recycle: whoever sends into it next, its
        // turns are a guest's (`asConversationOwner`).
        if (chatMeta.get(chatId).guest !== authorOf(req)) {
          chatMeta.set(chatId, { guest: authorOf(req) ?? UNKNOWN_GUEST_AUTHOR });
          void sink.flush('chatMeta');
        }
      }
      const as = asConversationOwner(chatId, authorOf(req) ?? undefined, !!guestCanvas);
      if (requestCanvasId) {
        const allowed = allowedCanvasesOf(req);
        if (allowed && !allowed.has(requestCanvasId)) return json({ error: 'not found' }, 404);
        rememberCanvas(chatId, requestCanvasId);
      }
      // ADR-0013 train 2 (#176): the workspace's connected external-MCP tokens, set by the edge
      // (worker/index.ts) on this send only. The chat's own MCP selection
      // (ChatMeta, default all-on) then opts out: a disabled server's token is dropped here, so
      // it is never even connected; disabled tools ride as SDK disallowedTools.
      const mcpSelection = chatMeta.get(chatId).mcp;
      const mcpTokens = applyMcpSelection(decodeMcpTokens(req.headers.get(MCP_TOKENS_HEADER)), mcpSelection);
      // Tainted: the edge says the canvas is exposed to guests (CANVAS_EXPOSED_HEADER), or this
      // chat already is one a guest spoke in or a tainted turn ran in. A tainted turn asks its
      // member before an outward tool runs (server/turn-permissions.ts), and the chat stays so.
      const tainted = taintChat(chatId, req.headers.get(CANVAS_EXPOSED_HEADER) === '1');
      // WHOSE SCREEN this turn may move (presentation only — see CANVAS_VIEWER_HEADER).
      const viewer = req.headers.get(CANVAS_VIEWER_HEADER) ?? undefined;
      // Belt on top of the edge gate: a guest turn is a PLAIN chat turn on the link's canvas —
      // never armed with the workspace's external-MCP tokens.
      dispatchChatTurn(
        chatId,
        message,
        meta.sessionId,
        images,
        meta.model,
        forkSession,
        effort,
        requestCanvasId,
        as.guest ? undefined : mcpTokens,
        as.guest ? undefined : mcpDisallowedTools(mcpSelection),
        // A guest is never a select_page target: their per-browser identity lives in
        // localStorage and never reaches the edge, so there is no id here to match a
        // subscriber against. Explicit rather than incidental — it must stay undefined
        // even if the edge later learns to stamp something for guests.
        as.guest ? undefined : viewer,
        // Who this turn is by, for the Records it lands. A guest send is by the link's mark
        // (`authorOf`), never a member: a Component its agent writes is held from members.
        // So is a member's send into a conversation a guest has spoken in.
        as.author,
        // A guest's turn gets the canvas-scoped tools only (GUEST_DENIED_TOOLS, server/agent.ts).
        // Its own argument, never read off the missing author: the voice agent and a headless
        // send have no author either, and they are not guests.
        as.guest,
        tainted,
      );
      return json({ ok: true }, 202);
    }
    // POST /api/chat/:id/config — update server-owned ChatMeta (model/effort/forkNext),
    // persist it, and broadcast a `config` frame so every open tab converges (ADR 0004).
    const configRoute = /^\/api\/chat\/([^/]+)\/config$/.exec(path);
    if (configRoute && req.method === 'POST') {
      const chatId = decodeURIComponent(configRoute[1] as string);
      const configRefused = await chatRefused(req, chatId);
      if (configRefused) return configRefused;
      const body = await readBody(req);
      const patch: { model?: string; effort?: string; forkNext?: boolean; mcp?: import('./mcp-registry.ts').McpSelection } = {};
      if (typeof body.model === 'string') patch.model = body.model;
      if (typeof body.effort === 'string') patch.effort = body.effort;
      if (typeof body.forkNext === 'boolean') patch.forkNext = body.forkNext;
      if (body.mcp !== undefined) {
        const sel = McpSelectionSchema.safeParse(body.mcp);
        if (!sel.success) return json({ error: 'invalid mcp selection' }, 400);
        patch.mcp = sel.data;
      }
      chatMeta.set(chatId, patch);
      await sink.flush('chatMeta');
      broadcastChat(chatId, { kind: 'config', ...patch } satisfies ChatEvent);
      return json({ ok: true });
    }
    // POST /api/chat/:id/fork — seed a forked child chat's ChatMeta from its parent
    // (server-owned, since the client no longer holds sessionId). The child resumes the
    // parent's session with a one-shot fork armed, so its first turn branches (ADR 0004).
    const forkRoute = /^\/api\/chat\/([^/]+)\/fork$/.exec(path);
    if (forkRoute && req.method === 'POST') {
      const childId = decodeURIComponent(forkRoute[1] as string);
      const body = await readBody(req);
      const forkRefused = await chatRefused(req, childId, typeof body.from === 'string' ? body.from : '');
      if (forkRefused) return forkRefused;
      const parentId = typeof body.from === 'string' ? body.from : '';
      const parent = chatMeta.get(parentId);
      const parentCanvas = chatHub.canvasOf(parentId);
      // A fork resumes its parent's session, so a guest's conversation forks into a guest's and a
      // chat on one canvas forks onto the same canvas.
      chatMeta.set(childId, { sessionId: parent.sessionId, model: parent.model, effort: parent.effort, forkNext: !!parent.sessionId, ...(parent.guest ? { guest: parent.guest } : {}), ...(parent.tainted ? { tainted: true } : {}), ...(parentCanvas ? { canvas: parentCanvas } : {}) });
      await sink.flush('chatMeta');
      return json({ ok: true });
    }
    // GET /api/chat/:id/transcript — rehydrate on (re)connect: the JSONL-derived settled
    // transcript + the current config (ADR 0004). Pull-on-connect, per chat; the shared
    // /api/chat/stream carries only live in-flight frames.
    const transcriptRoute = /^\/api\/chat\/([^/]+)\/transcript$/.exec(path);
    if (transcriptRoute && req.method === 'GET') {
      const chatId = decodeURIComponent(transcriptRoute[1] as string);
      // #220: a guest may read only transcripts of chats bound to the link's canvas.
      // Unknown binding fails CLOSED (404 — don't confirm the chat exists).
      const guestCanvas = req.headers.get(GUEST_CANVAS_HEADER);
      if (guestCanvas && chatHub.canvasOf(chatId) !== guestCanvas) return json({ error: 'not found' }, 404);
      const transcriptRefused = await chatRefused(req, chatId);
      if (transcriptRefused) return transcriptRefused;
      const meta = chatMeta.get(chatId);
      const events = meta.sessionId ? await loadSessionTranscript(SESSIONS_DIR, meta.sessionId) : [];
      // `busy`: is a turn in flight for this chat RIGHT NOW (ADR-0011)? A mid-run opener
      // missed the init frame, so rehydrate is how it learns to queue sends instead of 409ing.
      // `confirms`: the cards still waiting on a member, so a tab that opens mid-turn shows them (none for a guest).
      return json({ config: { model: meta.model, effort: meta.effort, forkNext: meta.forkNext, ...(meta.mcp ? { mcp: meta.mcp } : {}) }, events, busy: chatHub.busy(chatId), confirms: guestCanvas ? [] : confirmBroker.pending(chatId) });
    }
    // POST /api/chat/:id/interrupt — abort the in-flight turn (Esc / Stop).
    const interruptRoute = /^\/api\/chat\/([^/]+)\/interrupt$/.exec(path);
    if (interruptRoute && req.method === 'POST') {
      const chatId = decodeURIComponent(interruptRoute[1] as string);
      const interruptRefused = await chatRefused(req, chatId);
      if (interruptRefused) return interruptRefused;
      // #220: a guest may stop only turns of chats THEY started — never a member's.
      if (req.headers.get(GUEST_CANVAS_HEADER) && !chatHub.isGuestChat(chatId)) return json({ error: 'not found' }, 404);
      chatHub.abort(chatId);
      return json({ ok: true });
    }
    // POST /api/chat/:id/confirm: the member's answer to a confirm card (server/confirm-broker.ts).
    // Only the member who started the turn answers: the author is the edge-stamped one, never
    // anything in the body, and a guest's request (or the voice agent's) is refused outright.
    const confirmRoute = /^\/api\/chat\/([^/]+)\/confirm$/.exec(path);
    if (confirmRoute && req.method === 'POST') {
      const chatId = decodeURIComponent(confirmRoute[1] as string);
      const confirmRefused = await chatRefused(req, chatId);
      if (confirmRefused) return confirmRefused;
      if (guestCaps || huddleGuest) return json({ error: 'guest_not_permitted' }, 403);
      const parsed = ConfirmBody.safeParse(await readBody(req));
      if (!parsed.success) return json({ error: wireError(parsed.error) }, 400);
      const answered = confirmBroker.answer(chatId, parsed.data.id, authorOf(req), parsed.data.allow);
      if (answered === 'unknown') return json({ error: 'not found' }, 404);
      if (answered === 'not_starter') return json({ error: 'not_the_member_who_started_the_turn' }, 403);
      return json({ ok: true });
    }

    // #297: the shape count went with the in-process store. Liveness is what this answers.
    if (path === '/api/health') return json({ ok: true });

    return json({ error: `not found: ${path}` }, 404);
}

// Bind the port only when run as the entrypoint (production / dev, always launched
// as `bun run server/bridge.ts`). Importing the module (tests) gets handleRequest +
// the chat hub without starting a listener.
if (import.meta.main) {
  const server = Bun.serve({
    port: PORT,
    idleTimeout: 0, // SSE streams must not be reaped
    // 2GB: the limit from when avatar-capture clips (removed) were the largest bodies. No route here is
    // known to need this much; lowering it is a separate decision.
    maxRequestBodySize: 2 * 1024 * 1024 * 1024,
    fetch: handleRequest,
    error: (e) => {
      if (e instanceof NoCanvasError) return Response.json({ error: e.message }, { status: 400 });
      console.error('[bridge] unhandled', e);
      return new Response('Internal Server Error', { status: 500 });
    },
  });
  console.log(`[bridge] canvas + agent on http://localhost:${server.port}`);
  // Says once, in the log, which user a component's command process runs as, or why it cannot start.
  void checkCommandProcess();
}
