// A chat session as a first-class canvas shape. Each `chat` shape renders one
// conversation (its chatId is the shape id) by subscribing to the cull-safe
// chat-store. Drag the header to move the card; the body (log + input) is
// interactive. Deleting the shape ends the session (App watches for removal).

import type { TLBaseShape } from 'tldraw';

import { setActiveChat } from './agent-link';
import { ChatView } from '../shared/ChatView';
import { DOCK_CHAT, isEmbedded, postDockMessage } from '../shared/dock-messages';
import { type EventGuards, InteractiveBoxShapeUtil } from './InteractiveBoxShapeUtil';
import { inChatBody, inChatLog, isInteractiveControl } from './predicates';
import { chatShapeProps } from './shape-props';

// `chatId` overrides which chat the card fronts (the attach flow places a card for a chat
// born elsewhere); '' — the default — means "the shape id IS the chat id", as always.
export type ChatShapeTl = TLBaseShape<'chat', { w: number; h: number; title: string; chatId: string }>;

// Register `chat` as a first-class tldraw shape type (joins the TLShape union).
declare module '@tldraw/tlschema' {
  interface TLGlobalShapePropsMap {
    chat: { w: number; h: number; title: string; chatId: string };
  }
}

/** The chat a card fronts: its `chatId` prop when set (attach flow), else its shape id. */
export const chatIdOf = (shape: ChatShapeTl): string => shape.props.chatId || shape.id;

export class ChatShapeUtil extends InteractiveBoxShapeUtil<'chat', { title: string; chatId: string }> {
  static override type = 'chat' as const;
  // Defined in ./shape-props (React-free) so the sync room's schema and this
  // ShapeUtil validate `chat` identically. See ADR-0019.
  static override props = chatShapeProps;

  override getDefaultProps(): ChatShapeTl['props'] {
    return { w: 380, h: 460, title: 'Chat', chatId: '' };
  }

  override cornerRadius = 12;

  // Pointer/keyboard inside the body must reach the chat UI, not tldraw (the header
  // is left un-guarded so it drags the whole card); wheel is only swallowed inside
  // the log so it scrolls the transcript instead of zooming the canvas.
  // Body reaches the chat UI; the header drags the card — EXCEPT interactive
  // controls in the header (the model select) must reach the control, not drag.
  override readonly guards: EventGuards = {
    pointer: (t) => inChatBody(t) || isInteractiveControl(t),
    wheel: inChatLog,
    key: inChatBody,
  };

  override onContainerPointerDown = (shape: ChatShapeTl) => setActiveChat(chatIdOf(shape));

  // What the board export draws for a chat card (`view_canvas`, the agent's eyes): the card's box
  // and its title, not its transcript. tldraw draws a shape with no `toSvg` by mounting a second
  // live copy of it and reading the computed style of every element in it on the main thread, and
  // a long conversation is thousands of elements (measured: a 300-message chat held the human's
  // tab for about 5 seconds). The agent already has its own conversation, so the picture does not
  // need it.
  override toSvg(shape: ChatShapeTl) {
    const { w, h, title } = shape.props;
    const surface = getComputedStyle(document.documentElement).getPropertyValue('--surface').trim() || '#1a1a1a';
    const shown = title.length > 40 ? `${title.slice(0, 39)}…` : title;
    return (
      <g>
        <rect width={w} height={h} rx={this.cornerRadius} fill={surface} />
        <text x={12} y={24} fill="#888" fontSize={14} fontFamily="sans-serif">
          {shown}
        </text>
      </g>
    );
  }

  protected override renderContent(shape: ChatShapeTl) {
    const chatId = chatIdOf(shape);
    // The dock gesture (CONTEXT.md "Docked chat"): only when embedded in the Shell —
    // a standalone pad tab has no panel to dock into.
    const onDock = isEmbedded()
      ? () => postDockMessage({ type: DOCK_CHAT, chatId, title: shape.props.title })
      : undefined;
    return <ChatView chatId={chatId} title={shape.props.title} onDock={onDock} />;
  }
}
