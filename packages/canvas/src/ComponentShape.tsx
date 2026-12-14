// The one custom tldraw shape behind file-based components. A `component` shape
// references a real module the agent authored under src/canvas-components/ (by
// name + props + rev), and this ShapeUtil renders it in a sandboxed frame
// (`component-frame/`): the module's code never runs in this page, which carries the member's
// session. Editing the file + bumping rev makes the card's frame again.

import * as React from 'react';
import { type Editor, type TLBaseShape } from 'tldraw';

import { dropUndefined, jsonBytes, MAX_MERGED_DATA_BYTES, type Viewer } from '../shared/component-frame-messages';
import { activeCanvasId, withCanvasHeader } from './active-canvas';
import { getActiveChat, postMessageToChat } from './agent-link';
import { requestExpand } from './component-expand';
import { ComponentFrame, type ComponentFrameHandlers, type Snapshotter } from './component-frame/ComponentFrame';
import { cardIsAt, dispatchGesture } from './component-frame/gestures';
import { HeldCard, type HeldInfo } from './held-component';
import { setDisplayName, useCurrentUser, viewerOf } from './identity';
import { type EventGuards, InteractiveBoxShapeUtil } from './InteractiveBoxShapeUtil';
import { isInteractiveControl } from './predicates';
import { resolveReplyTarget } from './reply-target';
import { componentShapeProps } from './shape-props';
import { readPage } from './tldraw-bridge';
// ComponentStatus is the read bridge's concern too, so it lives in the model
// (shapes.ts); pureFromTldrawShape lifts `meta.status` onto the model field there.
import type { CanvasShape, ComponentStatus } from './shapes';

/**
 * The typed shape of a `component`'s tldraw `meta`. `status` is strictly OPTIONAL:
 * shapes/docs persisted before this field reads back `undefined` and stay valid, so
 * no data transform is needed. It is additive on tldraw's freeform `meta` record
 * (this app hydrates the editor from the simplified model, not a tldraw snapshot, so
 * there is no tldraw props-migration sequence to run). This optionality IS the
 * migration: the package's back-compat idiom for an added field.
 */
export interface ComponentShapeMeta {
  status?: ComponentStatus;
}

export type ComponentShapeTl = Omit<
  TLBaseShape<'component', { w: number; h: number; module: string; data: Record<string, unknown>; rev: number; dataSource: unknown }>,
  'meta'
> & { meta: ComponentShapeMeta };

/** True when the shape's current status is already what we're about to write: the
 * idempotency guard so a redundant `updateShape` (status mirrors per-host React
 * state) doesn't churn the record. Compares the whole discriminant, so a retry that
 * keeps `phase: 'loading'` but bumps `attempt` still writes. */
export function sameStatus(current: ComponentStatus | undefined, next: ComponentStatus): boolean {
  if (!current || current.phase !== next.phase) return false;
  return JSON.stringify(current) === JSON.stringify(next);
}

// Register `component` as a first-class tldraw shape type via the official
// augmentation hook, so it joins the TLShape union and ShapeUtil / resizeBox /
// TLResizeInfo all type-check against it without casts.
declare module '@tldraw/tlschema' {
  interface TLGlobalShapePropsMap {
    component: { w: number; h: number; module: string; data: Record<string, unknown>; rev: number; dataSource: unknown };
  }
}

/** Bump `rev` on every placed component, so each open pad makes its cards' frames again. The
 * client twin of `bumpAllComponents` (canvas-ops.ts), for the one reload a member starts
 * from the pad. Best-effort: the hosts with no document around them have nothing to bump. */
function bumpComponentRevs(editor: Editor): void {
  try {
    const placed = editor.getCurrentPageShapes().filter((s) => s.type === 'component') as unknown as ComponentShapeTl[];
    const rev = Math.max(0, ...placed.map((s) => s.props.rev)) + 1;
    editor.updateShapes(placed.map((s) => ({ id: s.id, type: 'component' as const, props: { rev } })));
  } catch {
    /* fullscreen-only hosts: the page reload that follows is the whole reload */
  }
}

/** The frames showing each shape right now (a card, and the fullscreen overlay of the same one),
 *  so the board export can ask one to draw itself. */
const snapshotters = new Map<string, Set<React.MutableRefObject<Snapshotter | null>>>();

/** What one board export may take from cards' frames in all: each picture is capped where the
 *  frame's message is read, but a board of many hostile cards could still send a picture each.
 *  Exports run a few seconds; the budget is per window of `EXPORT_WINDOW_MS`, and a card over it
 *  is drawn as its box and module name. */
export const EXPORT_PNG_BUDGET_CHARS = 12_000_000;
const EXPORT_WINDOW_MS = 20_000;
const exportSpent = { windowStart: 0, chars: 0 };

/** A picture of what the card `shapeId` shows now, or null when no frame can give one (or the
 *  export has taken what it may). */
export async function takeSnapshot(shapeId: string, w: number, h: number, now: () => number = Date.now): Promise<string | null> {
  if (now() - exportSpent.windowStart > EXPORT_WINDOW_MS) {
    exportSpent.windowStart = now();
    exportSpent.chars = 0;
  }
  for (const ref of snapshotters.get(shapeId) ?? []) {
    if (exportSpent.chars >= EXPORT_PNG_BUDGET_CHARS) return null;
    const png = await ref.current?.(w, h, 2);
    if (png && exportSpent.chars + png.length <= EXPORT_PNG_BUDGET_CHARS) {
      exportSpent.chars += png.length;
      return png;
    }
  }
  return null;
}

/** For tests: start the next export with its whole budget. */
export function resetExportBudget(): void {
  exportSpent.windowStart = 0;
  exportSpent.chars = 0;
}

/** Placing beside the card: how far to its right. */
const PLACE_GAP = 24;

/** Renders `module@rev` in its frame with `data` as props; mirrors the load lifecycle onto the
 * shape's status. The frame's requests (`setData`, `sendToAgent`, …) arrive here already
 * validated (`component-frame/frame-host.ts`); this is where they meet the editor and the shape.
 * `setData` lets an interactive component persist its own state by merging a patch into its
 * shape's `data` (which then syncs + survives reload). */
export function ComponentHost({
  shapeId,
  editor,
  module,
  data,
  rev,
  readShapes = () => readPage(editor),
  post = postMessageToChat,
  unguarded = false,
  Frame = ComponentFrame,
}: {
  shapeId: string;
  editor: Editor;
  module: string;
  data: Record<string, unknown>;
  rev: number;
  /** Reads all page shapes to resolve this component's reply target; injected in tests. */
  readShapes?: () => CanvasShape[];
  /** Posts a component's reply into a chat session; injected in tests. */
  post?: (chatId: string, message: string) => Promise<void>;
  /**
   * True when this host renders the component OUTSIDE the shape's event guard — fullscreen
   * and component-guest, both of which mount `ComponentHost` with no tldraw around it.
   *
   * A component needs to know because the guard is not neutral. On a card,
   * `InteractiveBoxShapeUtil` swallows every wheel event before it reaches the content
   * (so tldraw does not zoom the board), and lets a pointerdown on anything that is not an
   * `isInteractiveControl` through to tldraw (so the card can still be dragged). A component
   * that wants to run its own camera therefore CANNOT on a card: its wheel listener never
   * fires, and its background drag is stolen mid-gesture, which also means it never sees the
   * matching pointerup. Anything gesture-driven should offer itself only when this is true.
   */
  unguarded?: boolean;
  /** The card's frame. Injected in tests, which stand in for the frame's messages. */
  Frame?: React.ComponentType<React.ComponentProps<typeof ComponentFrame>>;
}) {
  const currentUser = useCurrentUser();
  const canvasId = activeCanvasId();
  // The version of THIS card the edge answered a stand-in for (a held Component), if it did, and
  // the load it was for: a new revision is a new load, and what was held then says nothing now.
  const loadKey = `${module}@${rev}`;
  const [heldFor, setHeldFor] = React.useState<{ key: string; info: HeldInfo } | null>(null);
  const held = heldFor?.key === loadKey ? heldFor.info : null;

  // Merge a patch into this shape's `data`. Reads the shape fresh each call so
  // rapid successive updates compose instead of clobbering a stale snapshot.
  // Keys whose value is `undefined` are dropped: `data` is validated as JSON, and an
  // undefined value makes that check throw — which blanks the whole tab, not just the card.
  // A patch that would take the card's data past what the store can hold is refused whole.
  const setData = React.useCallback(
    (patch: Record<string, unknown>) => {
      const cur = editor.getShape(shapeId as never) as { type?: string; props?: { data?: Record<string, unknown> } } | undefined;
      if (!cur || cur.type !== 'component') return;
      const merged = { ...(cur.props?.data ?? {}), ...dropUndefined(patch) };
      if (jsonBytes(merged) > MAX_MERGED_DATA_BYTES) return;
      editor.updateShape({ id: shapeId as never, type: 'component', props: { data: merged } });
    },
    [editor, shapeId],
  );

  // The component's reply capability: resolve WHICH chat this instance answers to (its
  // attached chat via the inbound arrow, else the focused chat) fresh at send time, then
  // post there. Injected so a component's button reaches the right chat instead of reaching
  // into a global. Null target => surface, never POST to a dead/wrong chat. The frame host has
  // already refused a send that no person's click made, and prefixed it `[from component X]`.
  const sendToAgent = React.useCallback(
    async (message: string) => {
      const target = resolveReplyTarget(readShapes(), shapeId, getActiveChat() || undefined);
      if (!target) throw new Error('No chat to reply to — focus or attach a chat card first.');
      await post(target, message);
    },
    [readShapes, post, shapeId],
  );

  // Mirror this host's lifecycle onto the shape's `meta.status` (same updateShape path
  // as setData, but on `meta` not `props`). Idempotent: skips a write when the stored
  // status already equals what we'd set, so it never churns the record.
  const writeStatus = React.useCallback(
    (status: ComponentStatus) => {
      const cur = editor.getShape(shapeId as never) as unknown as ComponentShapeTl | undefined;
      if (!cur || cur.type !== 'component') return;
      if (sameStatus(cur.meta?.status, status)) return;
      editor.updateShape({ id: shapeId as never, type: 'component', meta: { ...(cur.meta ?? {}), status } as never });
    },
    [editor, shapeId],
  );

  // The board export (`view_canvas`) finds this card's frame here.
  const snapshotRef = React.useRef<Snapshotter | null>(null);
  React.useEffect(() => {
    const refs = snapshotters.get(shapeId) ?? new Set();
    refs.add(snapshotRef);
    snapshotters.set(shapeId, refs);
    return () => {
      const now = snapshotters.get(shapeId);
      now?.delete(snapshotRef);
      if (now?.size === 0) snapshotters.delete(shapeId);
    };
  }, [shapeId]);

  // A fresh frame is a fresh load: the card is `loading` until its frame says otherwise.
  React.useEffect(() => {
    writeStatus({ phase: 'loading', attempt: 1 });
    // writeStatus is stable (keyed on editor+shapeId); a fresh load is driven by module@rev.
  }, [module, rev]);

  const handlers = React.useMemo<ComponentFrameHandlers>(
    () => ({
      setData,
      sendToAgent,
      setDisplayName,
      // The frame reports `ready`, `load_error` and `render_error`; `loading` is written above.
      status: (status) => writeStatus(status),
      // Put another library component beside this card, as the member: the same POST the palette
      // makes. The canvas's own rules answer (a guest's session is refused at the edge).
      place: async (body) => {
        const bounds = editor.getShapePageBounds?.(shapeId as never);
        if (!bounds) throw new Error('this card cannot place components here');
        const res = await fetch('/api/components/place', {
          method: 'POST',
          headers: withCanvasHeader({ 'content-type': 'application/json' }),
          body: JSON.stringify({ ...body, x: bounds.maxX + PLACE_GAP, y: bounds.minY, page: editor.getCurrentPageId?.() }),
        });
        if (!res.ok) throw new Error(`place failed (${res.status})`);
      },
      listComponents: async () => {
        const res = await fetch('/api/components', { headers: withCanvasHeader() });
        if (!res.ok) throw new Error(`list failed (${res.status})`);
        const { components } = (await res.json()) as { components: string[] };
        return components;
      },
      gesture: (g, frame) => dispatchGesture(editor, frame, g),
      hitsCard: (point, frame) => cardIsAt(editor, shapeId, frame, point),
      held: (info) => {
        setHeldFor({ key: loadKey, info });
        writeStatus({ phase: 'ready' });
      },
    }),
    [setData, sendToAgent, writeStatus, editor, shapeId, loadKey],
  );

  // A held Component (src/held-component.tsx): the edge sent a stand-in, not the code, and the
  // frame was never given it. A member's approval reloads every placed instance for everyone
  // (the same blunt bump a write makes), then this page, because a module another one imports
  // is cached by URL.
  if (held) {
    return (
      <HeldCard
        info={held}
        onApproved={() => {
          bumpComponentRevs(editor);
          setTimeout(() => window.location.reload(), 400);
        }}
      />
    );
  }
  return (
    <Frame
      module={module}
      rev={rev}
      canvasId={canvasId}
      data={data}
      viewer={viewerOf(currentUser) as Viewer | null}
      unguarded={unguarded}
      handlers={handlers}
      snapshotRef={snapshotRef}
    />
  );
}

export class ComponentShapeUtil extends InteractiveBoxShapeUtil<
  'component',
  { module: string; data: Record<string, unknown>; rev: number; dataSource: unknown }
> {
  static override type = 'component' as const;
  // Defined in ./shape-props (React-free) so the sync room's schema and this
  // ShapeUtil validate `component` identically. See ADR-0019.
  static override props = componentShapeProps;

  override getDefaultProps(): ComponentShapeTl['props'] {
    return { w: 360, h: 260, module: 'Missing', data: {}, rev: 0, dataSource: null };
  }

  // Pointer: swallow on actual controls (and, in the base, on scrollbar gutters) so
  // clicking a button/input or dragging the scrollbar interacts, while clicking the
  // card background still selects/drags the shape. Wheel: always own it so scrolling
  // a tall component scrolls its content instead of zooming the canvas.
  // wheel:()=>true still means a hovered non-scrollable component eats a PLAIN wheel, so
  // the board does not move under the cursor. The zoom gesture is no longer caught with it:
  // `InteractiveBoxShapeUtil` lets ctrl+wheel (and trackpad pinch) through ahead of this
  // predicate, so zooming no longer means finding a gap between cards first.
  // The card's content is a frame now, so these predicates never see an event from inside it:
  // the frame's own runtime applies the same rule (`isInteractiveControl`, the scrollbar) and
  // sends the gestures the board owns (see component-frame/gestures.ts).
  override readonly guards: EventGuards = { pointer: isInteractiveControl, wheel: () => true };
  override containerStyle = { background: 'var(--surface)', boxShadow: 'var(--shadow-float), 0 0 0 1px var(--line)' };

  // What the board export draws for a card (`view_canvas`, the agent's eyes). A card's content is
  // in a frame the page cannot draw from outside, so the frame draws itself and sends pixels
  // (`frame-runtime.tsx` "a picture of the card"). A frame that is not up, or does not answer in
  // time, leaves the card's box and its module name, which is what the agent can still act on.
  override async toSvg(shape: ComponentShapeTl) {
    const { w, h, module } = shape.props;
    const png = await takeSnapshot(shape.id, w, h);
    const surface = getComputedStyle(document.documentElement).getPropertyValue('--surface').trim() || '#1a1a1a';
    return (
      <g>
        <rect width={w} height={h} rx={this.cornerRadius} fill={surface} />
        {png ? (
          <image href={png} width={w} height={h} />
        ) : (
          <text x={12} y={24} fill="#888" fontSize={14} fontFamily="sans-serif">
            {module}
          </text>
        )}
      </g>
    );
  }

  protected override renderContent(shape: ComponentShapeTl) {
    return (
      <>
        <ComponentHost
          shapeId={shape.id}
          editor={this.editor}
          module={shape.props.module}
          data={shape.props.data}
          rev={shape.props.rev}
        />
        {/* Hover-revealed expand: App owns the fullscreen overlay (it has the editor);
            the button only signals over the agent-link-style singleton bus. */}
        <button type="button" className="component-expand" title="Expand to fullscreen" onClick={() => requestExpand(shape.id)}>
          ⛶
        </button>
      </>
    );
  }
}
