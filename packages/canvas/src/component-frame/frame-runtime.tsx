// The runtime INSIDE a Component's frame: the one piece of pad code that runs next to a card's
// code, in the same sandboxed document (opaque origin, no session, no way into the page).
//
// It does what `ComponentHost` used to do in the page and nothing the page must keep: load the
// module through the page's allowlist (`component-loader`, whose importer is es-module-shims),
// render it with `data` and the viewer as props, and turn what the card calls (`setData`,
// `sendToAgent`, …) into the messages of `shared/component-frame-messages.ts`. Every one of them
// is a REQUEST the page may refuse. The card's code can replace this file's functions (it shares
// the realm), which is why nothing here is trusted by the page: each message is checked there.

import * as React from 'react';
import { createRoot } from 'react-dom/client';

import {
  type FrameMessage,
  type Gesture,
  GESTURE,
  LIST_COMPONENTS,
  MAX_AGENT_MESSAGE_CHARS,
  MAX_DISPLAY_NAME_CHARS,
  MAX_LINK_CHARS,
  OPEN_LINK,
  type HostMessage,
  type Json,
  parseHostMessage,
  PLACE,
  READY,
  RENDER,
  REPLY,
  SEND_TO_AGENT,
  SET_DATA,
  SET_DISPLAY_NAME,
  SNAPSHOT,
  SNAPSHOT_REQUEST,
  STATUS,
  MAX_SNAPSHOT_CHARS,
  type Viewer,
} from '../../shared/component-frame-messages';
import { type AgentComponent, LOAD_ATTEMPTS, loadComponent, setFrameContext } from '../component-loader';
import { isInteractiveControl, onScrollbar } from '../predicates';

declare const importShim: (url: string) => Promise<unknown>;

type RenderMessage = Extract<HostMessage, { type: typeof RENDER }>;

const post = (message: FrameMessage): void => window.parent.postMessage(message, '*');

// --- request / reply -------------------------------------------------------------

const REPLY_TIMEOUT_MS = 20_000;
const waiting = new Map<string, { resolve: (value: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
let seq = 0;

function ask(message: (id: string) => FrameMessage): Promise<unknown> {
  const id = `r${(seq += 1)}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error('the canvas did not answer'));
    }, REPLY_TIMEOUT_MS);
    waiting.set(id, { resolve, reject, timer });
    post(message(id));
  });
}

function settle(m: Extract<HostMessage, { type: typeof REPLY }>): void {
  const w = waiting.get(m.id);
  if (!w) return;
  waiting.delete(m.id);
  clearTimeout(w.timer);
  if (m.ok) w.resolve(m.value);
  else w.reject(new Error(m.error ?? 'refused'));
}

// --- what the card is given -------------------------------------------------------

const asText = (what: string, value: unknown, max: number): string => {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${what} must be a non-empty string`);
  if (value.length > max) throw new Error(`${what} is too long (max ${max} characters)`);
  return value;
};

const api = {
  /** Merge a patch into this card's own `data`. The page refuses one that is oversized. */
  setData(patch: Record<string, unknown>): void {
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return;
    local.apply(patch);
    post({ type: SET_DATA, patch: patch as Record<string, Json> });
  },
  /** Say something into the chat this card answers to. Only while a person's click or key press
   *  has just reached the card; it rejects with the page's reason otherwise. */
  sendToAgent(message: string): Promise<void> {
    return ask((id) => ({ type: SEND_TO_AGENT, id, message: asText('message', message, MAX_AGENT_MESSAGE_CHARS) })).then(() => undefined);
  },
  setDisplayName(name: string): void {
    post({ type: SET_DISPLAY_NAME, name: asText('name', name, MAX_DISPLAY_NAME_CHARS) });
  },
  /** Put another library component on the canvas, beside this card. Same gate as `sendToAgent`. */
  place(args: { module: string; w?: number; h?: number; data?: Record<string, unknown> }): Promise<void> {
    return ask((id) => ({ type: PLACE, id, module: args.module, w: args.w, h: args.h, data: args.data as Record<string, Json> | undefined })).then(() => undefined);
  },
  /** The names of the components in the library this canvas resolves against. */
  listComponents(): Promise<string[]> {
    return ask((id) => ({ type: LIST_COMPONENTS, id })).then((v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []));
  },
};

// --- optimistic data ---------------------------------------------------------------

/** A card calls `setData` and expects its next render to show it: a controlled input that waits a
 *  round trip to the page snaps back under the caret. So a patch shows at once, and the page's
 *  own answer (the next `render`) replaces it. A patch the page never applies (it was refused)
 *  stops showing after a moment rather than staying forever. */
const OVERLAY_MS = 2_000;
const local = (() => {
  const overlay = new Map<string, { value: unknown; at: number }>();
  let base: Record<string, unknown> = {};
  return {
    apply(patch: Record<string, unknown>) {
      const at = Date.now();
      for (const [k, value] of Object.entries(patch)) if (value !== undefined && k !== '__proto__') overlay.set(k, { value, at });
      draw();
    },
    adopt(data: Record<string, unknown>) {
      base = data;
      for (const [k, o] of overlay) if (JSON.stringify(base[k]) === JSON.stringify(o.value)) overlay.delete(k);
    },
    merged(): Record<string, unknown> {
      const now = Date.now();
      const out = { ...base };
      for (const [k, o] of overlay) if (now - o.at < OVERLAY_MS) out[k] = o.value;
      return out;
    },
  };
})();

// --- rendering ---------------------------------------------------------------------

// The throw site is in the error's stack, not its message. Pull the first of OUR source frames
// (vite serves them as `…/Thing.tsx?r=..:LINE:COL`), e.g. `captureRig.tsx:73`, so the card names
// where it actually broke, not just the generic hook message. Skip this file and react internals.
function topAppFrame(stack?: string | null): string {
  if (!stack) return '';
  for (const line of stack.split('\n')) {
    const m = line.match(/\/([\w.-]+\.tsx)(?:\?[^:]*)?:(\d+):\d+/);
    if (m && m[1] !== 'frame-runtime.tsx') return `${m[1]}:${m[2]}`;
  }
  return '';
}

// "Cannot read properties of null (reading 'useX')" is the dispatcher-null shape: some component
// threw earlier in this render pass and left React's hook dispatcher null, so every component
// after it throws this too. Can't tell culprit from collateral per-card (both look identical):
// only render ORDER does, so point at the console where the FIRST such line is the root cause.
const isHookNullError = (msg: string) => /Cannot read propert.*of null \(reading 'use[A-Z]/.test(msg);

/** Friendly red card shown when a component fails to load or render. Names the module and the
 *  exact source frame the throw came from. */
function ErrorCard({ module, message, where }: { module: string; message: string; where: string }) {
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        boxSizing: 'border-box',
        padding: 12,
        overflow: 'auto',
        background: 'var(--surface)',
        border: '1px solid var(--danger)',
        borderRadius: 10,
        color: 'var(--muted)',
        font: '12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace',
        whiteSpace: 'pre-wrap',
      }}
    >
      <strong style={{ color: 'var(--danger)' }}>Component error · {module}</strong>
      {where && (
        <>
          {'\n'}
          <span style={{ color: 'var(--warning)' }}>at {where}</span>
        </>
      )}
      {'\n'}
      {message}
      {isHookNullError(message) && (
        <>
          {'\n\n'}
          <span style={{ color: 'var(--muted)', opacity: 0.8 }}>
            Hook-dispatcher null. If several cards show this, the cause is the FIRST `[component error]` line in the console (render
            order); the rest are collateral.
          </span>
        </>
      )}
    </div>
  );
}

/** Catches render-time throws so one bad component never takes down its card. */
class ComponentErrorBoundary extends React.Component<{ module: string; children: React.ReactNode }, { error: Error | null; where: string }> {
  state = { error: null as Error | null, where: '' };
  static getDerivedStateFromError(error: Error) {
    return { error, where: topAppFrame(error.stack) };
  }
  // Logged in render order: the FIRST line is the cascade's root cause. The source frame + React
  // component stack localize it (this is what the message alone hid).
  componentDidCatch(error: Error, info: React.ErrorInfo) {
    const where = topAppFrame(error.stack);
    console.error(`[component error] ${this.props.module}${where ? ` @ ${where}` : ''}: ${error.message}`, info.componentStack);
    // Prefer the component-stack frame (it names the failing component) and fall back to the
    // throw-stack frame when the env emits no source-located component stack.
    post({ type: STATUS, status: { phase: 'render_error', message: error.message.slice(0, 2_000), where: (topAppFrame(info.componentStack) || where).slice(0, 2_000) } });
  }
  render() {
    if (this.state.error) return <ErrorCard module={this.props.module} message={this.state.error.message} where={this.state.where} />;
    return this.props.children;
  }
}

const root = createRoot(document.getElementById('root') as HTMLElement);
let current: RenderMessage | null = null;
let Comp: AgentComponent | null = null;
let loadError: string | null = null;

function draw(): void {
  if (!current) return;
  if (loadError) {
    root.render(<ErrorCard module={current.module} message={loadError} where="" />);
    return;
  }
  if (!Comp) return;
  const props = {
    ...local.merged(),
    setData: api.setData,
    sendToAgent: api.sendToAgent,
    currentUser: (current.viewer ?? undefined) as Viewer | undefined,
    setDisplayName: api.setDisplayName,
    place: api.place,
    listComponents: api.listComponents,
    unguarded: current.unguarded,
  };
  root.render(
    <ComponentErrorBoundary key={`${current.module}@${current.rev}`} module={current.module}>
      <Comp {...props} />
    </ComponentErrorBoundary>,
  );
}

function start(m: RenderMessage): void {
  setFrameContext({ importModule: (url) => importShim(url), canvasId: m.canvasId });
  loadComponent(m.module, m.rev, m.canvasId).then(
    (C) => {
      Comp = C;
      post({ type: STATUS, status: { phase: 'ready' } });
      draw();
    },
    (e: Error) => {
      loadError = e.message;
      post({ type: STATUS, status: { phase: 'load_error', message: e.message.slice(0, 2_000), attempts: LOAD_ATTEMPTS } });
      draw();
    },
  );
}

// --- a picture of the card ---------------------------------------------------------
//
// `view_canvas` is how the in-canvas agent SEES what it built: the page exports the board to a
// PNG with tldraw, which draws a shape's DOM. A frame's DOM is not the page's, so the export
// would show an empty card. The frame draws itself instead: its DOM, with every computed style
// written inline, as an SVG `foreignObject`, drawn to a canvas here, and the page is sent only
// the PNG (pixels, which cannot run anything in the page). The page draws it into the export.

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_SNAPSHOT_SVG_CHARS = 12_000_000;

/** A deep copy of `source` with each element's computed style written into its `style`, so the
 *  copy looks the same with no stylesheet and no document around it. */
function withInlineStyles(source: Element): Element {
  const clone = source.cloneNode(false) as Element;
  if (source instanceof HTMLElement || source instanceof SVGElement) {
    const computed = getComputedStyle(source);
    let css = '';
    for (const name of computed) css += `${name}:${computed.getPropertyValue(name)};`;
    clone.setAttribute('style', css);
  }
  if (source instanceof HTMLInputElement || source instanceof HTMLTextAreaElement) {
    clone.setAttribute('value', source.value);
    if (source instanceof HTMLTextAreaElement) clone.textContent = source.value;
  }
  if (source instanceof HTMLCanvasElement) {
    const img = document.createElement('img');
    try {
      img.setAttribute('src', source.toDataURL('image/png'));
    } catch {
      /* a tainted canvas: drawn blank */
    }
    img.setAttribute('style', clone.getAttribute('style') ?? '');
    return img;
  }
  for (const child of source.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      if ((child as Element).tagName === 'SCRIPT') continue;
      clone.appendChild(withInlineStyles(child as Element));
    } else if (child.nodeType === Node.TEXT_NODE) {
      clone.appendChild(child.cloneNode(false));
    }
  }
  return clone;
}

async function snapshotDom(w: number, h: number, scale: 1 | 2): Promise<string | null> {
  try {
    const root = document.getElementById('root');
    if (!root) return null;
    const body = withInlineStyles(root);
    body.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
    const xhtml = new XMLSerializer().serializeToString(body);
    const svg = `<svg xmlns="${SVG_NS}" width="${w}" height="${h}"><foreignObject x="0" y="0" width="${w}" height="${h}">${xhtml}</foreignObject></svg>`;
    if (svg.length > MAX_SNAPSHOT_SVG_CHARS) return null;
    const image = new Image();
    const loaded = new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('the card could not be drawn'));
    });
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await loaded;
    // A foreignObject image can report loaded before it has painted; decode it, then give it a frame.
    await image.decode().catch(() => undefined);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    for (const s of scale === 2 ? [2, 1] : [1]) {
      const canvas = document.createElement('canvas');
      canvas.width = w * s;
      canvas.height = h * s;
      canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height);
      const png = canvas.toDataURL('image/png');
      if (png.length <= MAX_SNAPSHOT_CHARS) return png;
    }
    return null;
  } catch {
    return null;
  }
}

window.addEventListener('message', (event) => {
  // Only the page that created this frame: a sibling frame can post to this window too.
  if (event.source !== window.parent) return;
  const m = parseHostMessage(event.data);
  if (!m) return;
  if (m.type === REPLY) return settle(m);
  if (m.type === SNAPSHOT_REQUEST) return void snapshotDom(m.w, m.h, m.scale).then((png) => post({ type: SNAPSHOT, id: m.id, png }));
  if (m.type !== RENDER) return;
  const first = current === null;
  current = m;
  local.adopt(m.data);
  if (first) start(m);
  else draw();
});

// --- gestures the page owns --------------------------------------------------------
//
// A card sits on a tldraw board: a drag on its background moves the card and ctrl+wheel zooms
// the board. Events inside the frame never reach the page, so the ones the page owns are sent
// to it, to dispatch to the editor. Only the events a person's own hardware made (`isTrusted`),
// and only where the card has not claimed the event: a control, a scrollbar. A card shown
// outside a board (fullscreen, a component link) has nothing to move.

let gesturing: number | null = null;

const gesture = (kind: Gesture['kind'], e: PointerEvent | WheelEvent): void => {
  const g: Gesture = {
    type: GESTURE,
    kind,
    x: e.clientX,
    y: e.clientY,
    shift: e.shiftKey,
    alt: e.altKey,
    ctrl: e.ctrlKey,
    meta: e.metaKey,
    ...(e instanceof PointerEvent
      ? {
          button: Math.max(0, e.button),
          pointerId: Math.max(0, Math.floor(e.pointerId)),
          pointerType: e.pointerType === 'pen' || e.pointerType === 'touch' ? e.pointerType : ('mouse' as const),
        }
      : { deltaX: e.deltaX, deltaY: e.deltaY }),
  };
  post(g);
};

window.addEventListener(
  'pointerdown',
  (e) => {
    if (!e.isTrusted || current?.unguarded || isInteractiveControl(e.target as Element | null) || onScrollbar(e)) return;
    gesturing = e.pointerId;
    try {
      document.documentElement.setPointerCapture(e.pointerId);
    } catch {
      /* a pointer that is already gone */
    }
    gesture('down', e);
  },
  true,
);
window.addEventListener('pointermove', (e) => void (e.isTrusted && gesturing === e.pointerId && gesture('move', e)), true);
const endGesture = (e: PointerEvent) => {
  if (!e.isTrusted || gesturing !== e.pointerId) return;
  gesturing = null;
  gesture('up', e);
};
window.addEventListener('pointerup', endGesture, true);
window.addEventListener('pointercancel', endGesture, true);
// A drag that moves the card must not also select this card's text.
window.addEventListener('selectstart', (e) => void (gesturing !== null && e.preventDefault()), true);
window.addEventListener(
  'wheel',
  (e) => {
    if (!e.isTrusted || current?.unguarded || !e.ctrlKey) return;
    e.preventDefault();
    gesture('wheel', e);
  },
  { capture: true, passive: false },
);

// --- links ---------------------------------------------------------------------------
//
// The frame cannot open windows (no `allow-popups`), and a plain `<a href>` would navigate the
// frame itself away from the card. A link a person clicks is handed to the page, which opens it
// in a new tab only if it is a plain web link to another site (`linkToOpen`).
window.addEventListener(
  'click',
  (e) => {
    const link = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!link) return;
    e.preventDefault();
    if (!e.isTrusted) return;
    post({ type: OPEN_LINK, url: link.href.slice(0, MAX_LINK_CHARS) });
  },
  true,
);

post({ type: READY });
