// What a member sees in place of a held Component: one whose current version was written by
// someone who is not a member (a guest, or the voice agent in a huddle a guest had joined; see
// `shared/guest-author.ts`). The edge answers a member's request for such a module with a
// two-line module that calls `heldStub` below (`worker/held-components.ts`), so the code that
// was written never reaches a member's browser until a member approves it.
//
// This file is pad code (the image), never workspace content: it is the only thing the edge's
// stand-in module imports.

import * as React from 'react';

import { describeOutsideAuthor } from '../shared/guest-author';
import { withCanvasHeader } from './active-canvas';

export interface HeldInfo {
  module: string;
  canvasId: string;
  /** The author's mark, as the Record carries it. */
  by: string;
  /** The version this placeholder stands in for: the one an approval names. */
  rev: number;
}

// A registered symbol, so the mark is found whichever URL this module was loaded under.
const HELD = Symbol.for('cedarpad.held-component');

type HeldStub = React.FC & { [HELD]?: HeldInfo };

/** The default export of the stand-in module. Rendered as-is it is a plain notice, which is
 *  what a held Component looks like when another Component imports it; `ComponentHost` reads
 *  the mark off it and shows `HeldCard` (with the approve button) for a placed instance. */
export function heldStub(info: HeldInfo): React.FC {
  const Stub: HeldStub = () => <HeldNotice info={info} />;
  Stub[HELD] = info;
  return Stub;
}

/** The held Component a loaded module stands in for, or null for an ordinary Component. */
export function heldInfoOf(component: unknown): HeldInfo | null {
  return (typeof component === 'function' && (component as HeldStub)[HELD]) || null;
}

const noticeStyle: React.CSSProperties = {
  padding: 12,
  font: '12px/1.5 ui-sans-serif, system-ui',
  color: 'var(--muted)',
};

function HeldNotice({ info }: { info: HeldInfo }) {
  return (
    <div style={noticeStyle}>
      {info.module} was written by {describeOutsideAuthor(info.by)} and is waiting for a member to approve it.
    </div>
  );
}

/** Tell the edge a member approves version `rev` of `module` on the open canvas: the version
 *  this page was shown the placeholder for. Throws with the edge's reason. */
export async function approveComponent(module: string, rev: number): Promise<void> {
  const r = await fetch(`/api/components/${encodeURIComponent(module)}/approve`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: withCanvasHeader({ 'content-type': 'application/json' }),
    body: JSON.stringify({ rev }),
  });
  if (!r.ok) {
    const body = (await r.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `request failed (${r.status})`);
  }
}

/** The placeholder for a placed instance: who wrote it, what approving means, one button. */
export function HeldCard({
  info,
  approve = approveComponent,
  onApproved,
}: {
  info: HeldInfo;
  approve?: (module: string, rev: number) => Promise<void>;
  /** Called once the approval has landed: the host reloads what was held. */
  onApproved: () => void;
}) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const onClick = async () => {
    setBusy(true);
    setError(null);
    try {
      await approve(info.module, info.rev);
      onApproved();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <div style={{ ...noticeStyle, color: 'var(--text)', display: 'flex', flexDirection: 'column', gap: 8 }} data-held-component={info.module}>
      <strong style={{ color: 'var(--warning)' }}>Waiting for a member's approval</strong>
      <span>
        <b>{info.module}</b> (version {info.rev}) was written by {describeOutsideAuthor(info.by)}. It has not run in your browser.
      </span>
      <span style={{ color: 'var(--muted)' }}>
        Approve it only if you trust whoever wrote it. Once approved it runs for every member who opens this canvas, with the
        same access to cedarpad that the member has. To drop it instead, delete this card, or ask the canvas agent to
        restore an earlier version that a member wrote.
      </span>
      <div>
        <button type="button" disabled={busy} onClick={() => void onClick()}>
          {busy ? 'Approving…' : 'Approve and run'}
        </button>
      </div>
      {error && <span style={{ color: 'var(--danger)' }}>{error}</span>}
    </div>
  );
}
