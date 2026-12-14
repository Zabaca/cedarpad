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
import { type DiffLine, lineDiff } from './line-diff';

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

/** What a member reads before deciding: the text of the held version, and the number of the
 *  newest earlier version that ran for members, when there is one to compare with. */
export interface HeldSource {
  text: string;
  base: number | null;
}

/**
 * Ask the edge for the text of version `rev` of a held Component (or, with `part`, of the
 * version it would replace for members). It is answered only to a signed-in member, as
 * text/plain, and it is only ever TEXT here: it is put on the page as a text node, never
 * parsed, rendered or imported. Throws with the edge's reason.
 */
export async function readHeldSource(module: string, rev: number, part?: 'base'): Promise<HeldSource> {
  const r = await fetch(`/api/components/${encodeURIComponent(module)}/held-source?rev=${rev}${part ? '&part=base' : ''}`, {
    credentials: 'same-origin',
    headers: withCanvasHeader(),
  });
  if (!r.ok) {
    const body = (await r.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `request failed (${r.status})`);
  }
  if (!(r.headers.get('content-type') ?? '').startsWith('text/plain')) throw new Error('the code could not be read');
  const base = Number(r.headers.get('x-component-base'));
  return { text: await r.text(), base: Number.isInteger(base) && base > 0 ? base : null };
}

const sizeOf = (text: string): string => {
  const bytes = new TextEncoder().encode(text).length;
  const lines = text.split('\n').length;
  return `${lines} ${lines === 1 ? 'line' : 'lines'}, ${bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(1)} KB`}`;
};

const codeStyle: React.CSSProperties = {
  margin: 0,
  padding: 8,
  maxHeight: 260,
  overflow: 'auto',
  whiteSpace: 'pre',
  font: '11px/1.45 var(--mono, ui-monospace, monospace)',
  color: 'var(--text)',
  background: 'var(--surface)',
  border: '1px solid var(--line)',
  borderRadius: 6,
  userSelect: 'text',
  cursor: 'text',
};

const diffColor: Record<DiffLine['op'], string | undefined> = { ' ': 'var(--muted)', '+': 'var(--accent)', '-': 'var(--danger)' };

/**
 * The held version's text, for reading: a scrollable block nothing can be typed into. Every
 * character of the source is a TEXT NODE. A source that contains tags, a closing `</pre>` or
 * a script is shown as those characters and creates no element.
 */
function HeldCode({ code, changes, onlyChanges }: { code: HeldSource; changes: DiffLine[] | null; onlyChanges: boolean }) {
  return (
    <pre style={codeStyle} data-held-source="" tabIndex={0} aria-label="The code waiting for approval, as text">
      {onlyChanges && changes
        ? changes
            .filter((l) => l.op !== ' ')
            .map((l, i) => (
              <span key={i} data-diff={l.op} style={{ display: 'block', color: diffColor[l.op] }}>
                {l.op} {l.text}
              </span>
            ))
        : code.text}
    </pre>
  );
}

/** What approving is, said once, next to the button: the whole of the trust it gives. An
 *  approved Component runs in a sandboxed frame (`src/component-frame/`): it has no session and
 *  no reach into this page, so what it can do as a member is what the page lets a click do. */
export const APPROVE_MEANS =
  'Approving runs this code on this canvas for every member who opens it, in a sandbox that has no access to your cedarpad account. It can still show anything in its card, and when you click in the card it can send a message into the chat or add a component to the canvas as you, and it can offer links that open in a new tab. Approve only code from someone you trust.';

/** The placeholder for a placed instance: who wrote it, what approving means, the code to
 *  read first, one button. */
export function HeldCard({
  info,
  approve = approveComponent,
  read = readHeldSource,
  onApproved,
}: {
  info: HeldInfo;
  approve?: (module: string, rev: number) => Promise<void>;
  read?: (module: string, rev: number, part?: 'base') => Promise<HeldSource>;
  /** Called once the approval has landed: the host reloads what was held. */
  onApproved: () => void;
}) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [code, setCode] = React.useState<HeldSource | null>(null);
  /** Against the version that last ran for members: the lines, null when there is nothing to
   *  compare with, 'large' when the two are too big to compare. */
  const [changes, setChanges] = React.useState<DiffLine[] | 'large' | null>(null);
  const [onlyChanges, setOnlyChanges] = React.useState(false);
  const [reading, setReading] = React.useState(false);
  // The card follows the Component to its next version: what was read is of the old one.
  React.useEffect(() => {
    setCode(null);
    setChanges(null);
    setOnlyChanges(false);
  }, [info.module, info.rev]);
  const onRead = async () => {
    setReading(true);
    setError(null);
    try {
      const held = await read(info.module, info.rev);
      setChanges(held.base === null ? null : (lineDiff((await read(info.module, info.rev, 'base')).text, held.text) ?? 'large'));
      setCode(held);
    } catch (e) {
      setError((e as Error).message);
    }
    setReading(false);
  };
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
        You can read its code here first; the canvas agent is not shown it. To drop it instead, delete this card, or ask
        the canvas agent to restore an earlier version that a member wrote.
      </span>
      {code ? (
        <>
          <span style={{ color: 'var(--muted)' }} data-held-source-size="">
            Version {info.rev}: {sizeOf(code.text)}. Shown as text; it has not run.{' '}
            {code.base === null
              ? 'No earlier version of it ran for members.'
              : changes === 'large'
                ? `Too large to compare with version ${code.base}, the last one that ran for members.`
                : `${(changes ?? []).filter((l) => l.op === '+').length} lines added and ${(changes ?? []).filter((l) => l.op === '-').length} removed since version ${code.base}, the last one that ran for members.`}
          </span>
          <HeldCode code={code} changes={Array.isArray(changes) ? changes : null} onlyChanges={onlyChanges} />
        </>
      ) : null}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {code === null ? (
          <button type="button" data-action="read" disabled={reading} onClick={() => void onRead()}>
            {reading ? 'Reading…' : 'Read the code first'}
          </button>
        ) : Array.isArray(changes) ? (
          <button type="button" data-action="changes" onClick={() => setOnlyChanges((v) => !v)}>
            {onlyChanges ? 'Show the whole code' : `Show only what changed since version ${code.base}`}
          </button>
        ) : null}
        <button type="button" data-action="approve" disabled={busy} onClick={() => void onClick()}>
          {busy ? 'Approving…' : 'Approve and run'}
        </button>
      </div>
      <span style={{ color: 'var(--muted)' }} data-approve-means="">
        {APPROVE_MEANS}
      </span>
      {error && <span style={{ color: 'var(--danger)' }}>{error}</span>}
    </div>
  );
}
