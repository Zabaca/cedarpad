// Renders ONE component module, with no canvas around it. What `?preview=<Module>` shows.
//
// Deliberately thinner than `ComponentGuestView`: there is no room connection, no shape, no
// `data`. A preview answers "what does this look like", not "what is this instance showing"
// — so it opens no WebSocket and reads nothing from D1.
//
// The module renders in its own sandboxed frame, like every card (`component-frame/`): a
// preview is a page of the app that runs a Component's code, so it gets no more than a card
// does. Nothing it asks of the app is answered here: there is no shape to write `data` to, no
// chat to send to, and no board to place on.
//
// CONSEQUENCE, worth stating rather than hiding: a component receives its placement `data`
// as props, and a preview has none. A component written to expect `data.rows` renders empty
// or throws here. That IS the honest answer for an unconfigured instance, and the error is
// shown (by the frame) rather than swallowed: a component that cannot survive empty props is
// a thing worth seeing before you place one.

import * as React from 'react';

import { ComponentFrame, type ComponentFrameHandlers } from './component-frame/ComponentFrame';
import { HeldCard, type HeldInfo } from './held-component';
import { useCurrentUser, viewerOf } from './identity';

const nothing = (what: string) => () => Promise.reject(new Error(`a preview has no ${what}`));

const HANDLERS: Omit<ComponentFrameHandlers, 'held' | 'status'> = {
  setData: () => {},
  sendToAgent: nothing('chat to send to'),
  setDisplayName: () => {},
  place: nothing('canvas to place on'),
  listComponents: async () => [],
  gesture: () => {},
  hitsCard: () => false, // no board: nothing to drag
};

export function ComponentPreview({ module, canvasId }: { module: string; canvasId: string }) {
  const user = useCurrentUser();
  const [held, setHeld] = React.useState<HeldInfo | null>(null);
  // `rev` 0: a preview has no instance whose revision could have been bumped.
  const handlers = React.useMemo<ComponentFrameHandlers>(() => ({ ...HANDLERS, status: () => {}, held: setHeld }), []);
  const empty = React.useMemo(() => ({}), []);
  if (held) return <HeldCard info={held} onApproved={() => window.location.reload()} />;
  return (
    <div style={{ position: 'fixed', inset: 0 }}>
      <ComponentFrame module={module} rev={0} canvasId={canvasId} data={empty} viewer={viewerOf(user)} unguarded handlers={handlers} />
    </div>
  );
}
