// A Component's card: the sandboxed frame it renders in, and the page's end of its protocol.
//
//   <iframe sandbox="allow-scripts allow-forms" srcdoc>
//
// There is no `allow-same-origin`, so the frame's origin is opaque: its code has no cookies, no
// storage, no reach into this page and no session on any request it makes. The page is the only
// thing between a card's code and the app, and it does what a card asks only through
// `createFrameHost` (frame-host.ts), which reads one frame's messages, parses them against
// `shared/component-frame-messages.ts` and hands the handlers a validated request.
//
// The frame is made again when the card's module, revision or canvas changes: a Component's
// imports are cached in its frame by URL, so a leaf edit reaches the cards that import it only
// in a fresh one (the same "reload every card" an edit has always meant). A frame that navigates
// away from its own document is dropped: it would no longer be the card the page started.

import * as React from 'react';

import { type HostMessage, RENDER, type Viewer } from '../../shared/component-frame-messages';
import type { HeldInfo } from '../held-component';
import { createFrameHost, type FrameHandlers, type FrameHost } from './frame-host';
import { createModuleFetcher, type ModuleAnswer } from './module-fetch';
import { frameSrcdoc, FRAME_SANDBOX, themeCss } from './srcdoc';

/** How long a frame has to say it has started before the card is called failed. */
export const FRAME_START_TIMEOUT_MS = 15_000;

/** One fetcher per canvas for the whole page, so the cards of a board share what they fetch. */
const fetchers = new Map<string, (url: string) => Promise<ModuleAnswer>>();
function fetcherFor(canvasId: string): (url: string) => Promise<ModuleAnswer> {
  let f = fetchers.get(canvasId);
  if (!f) {
    f = createModuleFetcher({ origin: window.location.origin, canvasId });
    fetchers.set(canvasId, f);
  }
  return f;
}

// es-module-shims as text, loaded on first use (a vite-only import: see esms-source.ts).
let esms: Promise<string> | null = null;
const esmsSource = (): Promise<string> => (esms ??= import('./esms-source').then((m) => m.default));

/** The page's own design tokens, read from the stylesheet so a card looks as it did in the page. */
const readToken = (name: string): string => getComputedStyle(document.documentElement).getPropertyValue(name);

/** A person's own click or key press has just reached this frame: the page's transient user
 *  activation is live (a gesture in a child frame activates every ancestor, whatever its origin)
 *  and this frame holds focus. The pad is itself a frame of the Shell, and activation spreads
 *  from a sibling frame (typing in the Shell's chat keeps the pad's activation live), so the
 *  pad document must also hold focus (`document.hasFocus()` is false while the keyboard is in
 *  another frame). A frame cannot fake any of it: a script's `.click()` or `postMessage`
 *  activates nothing. */
const personActiveIn = (frame: HTMLIFrameElement | null): boolean =>
  !!frame &&
  navigator.userActivation?.isActive === true &&
  document.activeElement === frame &&
  document.hasFocus();

export interface ComponentFrameHandlers extends Omit<FrameHandlers, 'gesture' | 'held' | 'ready' | 'openLink'> {
  gesture(gesture: Parameters<FrameHandlers['gesture']>[0], frame: HTMLIFrameElement): void;
  /** Whether the topmost shape of the board at this point of the frame is this card. */
  hitsCard(point: { x: number; y: number }, frame: HTMLIFrameElement): boolean;
  held(info: HeldInfo): void;
}

export interface ComponentFrameProps {
  module: string;
  rev: number;
  canvasId: string;
  data: Record<string, unknown>;
  viewer: Viewer | null;
  /** The card is shown outside a board's shape guard (fullscreen, a component link). */
  unguarded: boolean;
  handlers: ComponentFrameHandlers;
  /** Set to a function that takes a picture of the card while its frame is up, and cleared when
   *  it is gone: the board export (`view_canvas`) draws the card from it (`ComponentShapeUtil.toSvg`). */
  snapshotRef?: React.MutableRefObject<Snapshotter | null>;
}

/** A picture of a card as a PNG data URL, or null when it cannot be drawn. */
export type Snapshotter = (w: number, h: number, scale?: 1 | 2) => Promise<string | null>;

export function ComponentFrame(props: ComponentFrameProps) {
  const { module, rev, canvasId } = props;
  const frameRef = React.useRef<HTMLIFrameElement>(null);
  const latest = React.useRef(props);
  latest.current = props;
  const hostRef = React.useRef<FrameHost | null>(null);
  const started = React.useRef(false);
  const loads = React.useRef(0);
  const [srcDoc, setSrcDoc] = React.useState<string | null>(null);
  const [navigated, setNavigated] = React.useState(false);

  // The document is built once per frame, from the page's tokens as they are now.
  React.useEffect(() => {
    let alive = true;
    setSrcDoc(null);
    setNavigated(false);
    started.current = false;
    loads.current = 0;
    void esmsSource().then((source) => alive && setSrcDoc(frameSrcdoc({ esmsSource: source, theme: themeCss(readToken) })));
    return () => {
      alive = false;
    };
  }, [module, rev, canvasId]);

  const render = React.useCallback(() => {
    const p = latest.current;
    const message: HostMessage = {
      type: RENDER,
      module: p.module,
      rev: p.rev,
      canvasId: p.canvasId,
      data: p.data as never,
      viewer: p.viewer,
      unguarded: p.unguarded,
    };
    hostRef.current?.post(message);
  }, []);

  React.useEffect(() => {
    if (!srcDoc) return;
    const fail = (message: string) => latest.current.handlers.status({ phase: 'load_error', message, attempts: 1 });
    const host = createFrameHost({
      frameWindow: () => frameRef.current?.contentWindow ?? null,
      module,
      canvasId,
      fetchModule: fetcherFor(canvasId),
      userActive: () => personActiveIn(frameRef.current),
      pageOrigin: window.location.origin,
      frameSize: () => (frameRef.current ? { w: frameRef.current.offsetWidth, h: frameRef.current.offsetHeight } : null),
      pressHitsCard: (point) => !!frameRef.current && latest.current.handlers.hitsCard(point, frameRef.current),
      handlers: {
        ready: () => {
          started.current = true;
          render();
        },
        setData: (patch) => latest.current.handlers.setData(patch),
        sendToAgent: (message) => latest.current.handlers.sendToAgent(message),
        setDisplayName: (name) => latest.current.handlers.setDisplayName(name),
        status: (status) => latest.current.handlers.status(status),
        place: (body) => latest.current.handlers.place(body),
        listComponents: () => latest.current.handlers.listComponents(),
        gesture: (g) => frameRef.current && latest.current.handlers.gesture(g, frameRef.current),
        held: (info) => latest.current.handlers.held(info),
        openLink: (url) => void window.open(url, '_blank', 'noopener,noreferrer'),
      },
    });
    hostRef.current = host;
    if (latest.current.snapshotRef) latest.current.snapshotRef.current = host.snapshot;
    const onMessage = (event: MessageEvent) => host.onMessage(event);
    window.addEventListener('message', onMessage);
    const timer = setTimeout(() => started.current || fail('the component frame did not start'), FRAME_START_TIMEOUT_MS);
    return () => {
      window.removeEventListener('message', onMessage);
      clearTimeout(timer);
      host.kill();
      hostRef.current = null;
      if (latest.current.snapshotRef?.current === host.snapshot) latest.current.snapshotRef.current = null;
    };
  }, [srcDoc, module, rev, canvasId, render]);

  // What the card shows changes without a new frame: its data, who is looking.
  React.useEffect(() => {
    if (started.current) render();
  }, [props.data, props.viewer, props.unguarded, render]);

  if (navigated) {
    return <div style={{ padding: 12, color: 'var(--muted)', font: '12px ui-sans-serif' }}>{module} left its frame and was stopped.</div>;
  }
  if (!srcDoc) return <div style={{ padding: 12, color: 'var(--muted)', font: '12px ui-sans-serif' }}>loading {module}…</div>;
  return (
    <iframe
      key={`${canvasId}/${module}@${rev}`}
      ref={frameRef}
      title={`Component ${module}`}
      sandbox={FRAME_SANDBOX}
      srcDoc={srcDoc}
      referrerPolicy="no-referrer"
      data-component-frame={module}
      style={{ display: 'block', width: '100%', height: '100%', border: 0, background: 'transparent' }}
      onLoad={() => {
        // The first load is our own document. A second means the card's code navigated its
        // frame somewhere else, where it would still hold this window and receive its messages.
        loads.current += 1;
        if (loads.current > 1) {
          hostRef.current?.kill();
          setNavigated(true);
        }
      }}
    />
  );
}
