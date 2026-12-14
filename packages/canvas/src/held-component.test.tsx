// What a member sees for a Component a guest wrote: a placeholder naming who wrote it, and
// one button. The edge is what keeps the code out of the member's browser
// (worker/held-components.test.ts); these pin what the pad does with the stand-in it is sent.
import './happydom-harness.ts';

import { describe, expect, test } from 'bun:test';
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Editor } from 'tldraw';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import type { ComponentFrameProps } from './component-frame/ComponentFrame';
import { ComponentHost } from './ComponentShape';
import { HeldCard, type HeldInfo, type HeldSource, heldInfoOf, heldStub, readHeldSource } from './held-component';

const INFO: HeldInfo = { module: 'Card', canvasId: 'cv_1', by: 'guest:0123456789ab', rev: 4 };

async function mount(node: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => void root.render(node));
  return {
    container,
    unmount: () =>
      act(async () => {
        root.unmount();
        container.remove();
      }),
  };
}

describe('the stand-in module', () => {
  test('is recognisable as one, and an ordinary component is not', () => {
    expect(heldInfoOf(heldStub(INFO))).toEqual(INFO);
    expect(heldInfoOf(() => null)).toBeNull();
    expect(heldInfoOf(undefined)).toBeNull();
  });

  test('rendered inside another component it is a plain notice with no button', async () => {
    const view = await mount(React.createElement(heldStub(INFO)));
    expect(view.container.textContent).toContain('Card was written by a guest (share link 0123456789ab)');
    expect(view.container.querySelector('button')).toBeNull();
    await view.unmount();
  });
});

describe('a placed instance of a held Component', () => {
  const editor = { getShape: () => undefined, updateShape: () => {} } as unknown as Editor;

  test('the host shows who wrote it and the approve button, in place of the component', async () => {
    // The page, not the frame, is told the card's module came back as a stand-in (the edge marks
    // it in a header, `module-fetch.ts`); the frame is never handed the stand-in to run.
    const Frame = (props: ComponentFrameProps) => {
      React.useEffect(() => props.handlers.held(INFO), []);
      return React.createElement('div', { 'data-frame': props.module });
    };
    const view = await mount(React.createElement(ComponentHost, { shapeId: 'shape:held', editor, module: 'Card', data: {}, rev: 1, Frame }));
    await act(async () => {});
    expect(view.container.querySelector('[data-frame]')).toBeNull();
    expect(view.container.querySelector('[data-held-component="Card"]')).not.toBeNull();
    expect(view.container.textContent).toContain('Card (version 4) was written by a guest (share link 0123456789ab)');
    expect(view.container.textContent).toContain('It has not run in your browser');
    expect(view.container.querySelector('[data-action="approve"]')?.textContent).toBe('Approve and run');
    // What approving gives, said plainly beside the button: a sandbox with no account access, and what a
    // click can still do as the member.
    const means = view.container.querySelector('[data-approve-means]')?.textContent ?? '';
    expect(means).toContain('in a sandbox that has no access to your cedarpad account');
    expect(means).toContain('when you click in the card it can send a message into the chat');
    expect(means).toContain('Approve only code from someone you trust');
    expect(view.container.querySelector('[data-action="read"]')?.textContent).toBe('Read the code first');
    // Nothing of the code is on the page until the member asks for it.
    expect(view.container.querySelector('[data-held-source]')).toBeNull();
    await view.unmount();
  });

  // Who wrote it is shown as words. Nothing the author column or the module name holds is
  // ever markup on a member's page: the mark's tag is shown only in the shape the edge mints,
  // and both values reach the page as text.
  test('nothing a guest could have put in the author or the name becomes an element', async () => {
    const markup = '<img src=x onerror="globalThis.__ran = 1"><script>globalThis.__ran = 1</script>';
    for (const info of [
      { ...INFO, by: `guest:${markup}` },
      { ...INFO, by: markup },
      { ...INFO, module: markup },
    ]) {
      for (const node of [React.createElement(HeldCard, { info, onApproved: () => {} }), React.createElement(heldStub(info))]) {
        const view = await mount(node);
        expect(view.container.querySelector('img, script, iframe, a, [onerror]')).toBeNull();
        expect((globalThis as { __ran?: number }).__ran).toBeUndefined();
        await view.unmount();
      }
    }
    const view = await mount(React.createElement(HeldCard, { info: { ...INFO, by: `guest:${markup}` }, onApproved: () => {} }));
    expect(view.container.textContent).toContain('Card (version 4) was written by a guest. It has not run in your browser.');
    expect(view.container.textContent).not.toContain('onerror');
    await view.unmount();
  });

  test('approving asks the edge for that module at the version shown, then tells the host to reload', async () => {
    const asked: Array<[string, number]> = [];
    let approved = 0;
    const view = await mount(
      React.createElement(HeldCard, {
        info: INFO,
        approve: async (module: string, rev: number) => void asked.push([module, rev]),
        onApproved: () => {
          approved += 1;
        },
      }),
    );
    await act(async () => view.container.querySelector<HTMLButtonElement>('[data-action="approve"]')!.click());
    expect(asked).toEqual([['Card', 4]]);
    expect(approved).toBe(1);
    await view.unmount();
  });

  test('a refused approval is shown and nothing reloads', async () => {
    let approved = 0;
    const view = await mount(
      React.createElement(HeldCard, {
        info: INFO,
        approve: async () => {
          throw new Error('canvas not found');
        },
        onApproved: () => {
          approved += 1;
        },
      }),
    );
    await act(async () => view.container.querySelector<HTMLButtonElement>('[data-action="approve"]')!.click());
    expect(view.container.textContent).toContain('canvas not found');
    expect(approved).toBe(0);
    await view.unmount();
  });
});

// Approving is a decision about code, so the member can read the code first: the held
// version, as text, in the card. It is text a non-member wrote, so the one thing that matters
// here is that it stays text.
describe('reading the code before approving', () => {
  const click = (view: { container: HTMLElement }, action: string) =>
    act(async () => view.container.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!.click());
  const card = (read: (module: string, rev: number, part?: 'base') => Promise<HeldSource>, info: HeldInfo = INFO) =>
    mount(React.createElement(HeldCard, { info, read, onApproved: () => {} }));

  test('the card asks for the version it shows and puts its text in a read-only block, with its size', async () => {
    const asked: Array<[string, number, string | undefined]> = [];
    const text = 'export default function Card() {\n  return null;\n}\n';
    const view = await card(async (module, rev, part) => {
      asked.push([module, rev, part]);
      return { text, base: null };
    });
    await click(view, 'read');
    const block = view.container.querySelector('[data-held-source]') as HTMLElement;
    expect(asked).toEqual([['Card', 4, undefined]]);
    expect(block.tagName).toBe('PRE');
    expect(block.textContent).toBe(text);
    expect(block.querySelector('textarea, input, [contenteditable]')).toBeNull();
    expect(block.style.overflow).toBe('auto');
    expect(view.container.querySelector('[data-held-source-size]')?.textContent).toContain(`4 lines, ${text.length} bytes`);
    expect(view.container.querySelector('[data-held-source-size]')?.textContent).toContain('No earlier version of it ran for members');
    // Reading is not approving: the button is still there, and nothing was approved.
    expect(view.container.querySelector('[data-action="approve"]')).not.toBeNull();
    await view.unmount();
  });

  // The text cannot get out of the block. Whatever the source holds (a closing tag for the
  // block itself, a script, an image with a handler, a frame, a link) it is shown as those
  // characters: no element is made from it and nothing in it runs.
  test('a source full of closing tags and script stays characters: no element is created and nothing runs', async () => {
    const hostile = [
      '</pre></div><script>globalThis.__heldRan = 1</script>',
      '<img src=x onerror="globalThis.__heldRan = 1">',
      '<iframe srcdoc="<script>parent.__heldRan = 1</script>"></iframe>',
      '<a href="javascript:globalThis.__heldRan = 1">approve</a>',
      '<button data-action="approve">Approve and run</button>',
      '<style>[data-held-component] { display: none }</style>',
      '&lt;b&gt; &amp; {`${1}`}',
    ].join('\n');
    for (const base of [null, 2]) {
      const view = await card(async (_m, _r, part) => (part ? { text: 'export default () => null;', base: null } : { text: hostile, base }));
      await click(view, 'read');
      for (const onlyChanges of [false, true]) {
        if (onlyChanges && base === null) continue;
        if (onlyChanges) await click(view, 'changes');
        const block = view.container.querySelector('[data-held-source]') as HTMLElement;
        expect(block.querySelector('script, img, iframe, a, button, style, pre, div, [onerror]')).toBeNull();
        expect(view.container.querySelectorAll('script, img, iframe, a, style').length).toBe(0);
        expect(view.container.querySelectorAll('[data-held-source]').length).toBe(1);
        expect(view.container.querySelectorAll('[data-action="approve"]').length).toBe(1);
        for (const line of hostile.split('\n')) expect(block.textContent).toContain(line);
      }
      expect((globalThis as { __heldRan?: number }).__heldRan).toBeUndefined();
      // The block is still inside the card: the text did not close anything around it.
      expect(view.container.querySelector('[data-held-component="Card"] [data-held-source]')).not.toBeNull();
      await view.unmount();
    }
  });

  test('with an earlier version that ran for members, the card says what changed and can show only that', async () => {
    const before = 'const a = 1;\nconst b = 2;\nexport default () => a + b;';
    const after = 'const a = 1;\nconst b = 3;\nconst c = 4;\nexport default () => a + b;';
    const asked: Array<string | undefined> = [];
    const view = await card(async (_m, _r, part) => {
      asked.push(part);
      return part ? { text: before, base: null } : { text: after, base: 2 };
    });
    await click(view, 'read');
    expect(asked).toEqual([undefined, 'base']);
    expect(view.container.querySelector('[data-held-source-size]')?.textContent).toContain(
      '2 lines added and 1 removed since version 2, the last one that ran for members',
    );
    expect(view.container.querySelector('[data-held-source]')?.textContent).toBe(after);
    await click(view, 'changes');
    const lines = [...view.container.querySelectorAll('[data-held-source] [data-diff]')].map((l) => l.textContent);
    expect(lines).toEqual(['- const b = 2;', '+ const b = 3;', '+ const c = 4;']);
    await click(view, 'changes');
    expect(view.container.querySelector('[data-held-source]')?.textContent).toBe(after);
    await view.unmount();
  });

  test('a refusal to read is shown, and no block appears', async () => {
    const view = await card(async () => {
      throw new Error('this component changed after you opened it; reload the canvas to see the current one');
    });
    await click(view, 'read');
    expect(view.container.textContent).toContain('this component changed after you opened it');
    expect(view.container.querySelector('[data-held-source]')).toBeNull();
    await view.unmount();
  });

  test('when the card moves to a newer version, what was read of the old one is gone', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const read = async (_m: string, rev: number) => ({ text: `// version ${rev}`, base: null });
    await act(async () => void root.render(React.createElement(HeldCard, { info: INFO, read, onApproved: () => {} })));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-action="read"]')!.click());
    expect(container.querySelector('[data-held-source]')?.textContent).toBe('// version 4');
    await act(async () => void root.render(React.createElement(HeldCard, { info: { ...INFO, rev: 5 }, read, onApproved: () => {} })));
    expect(container.querySelector('[data-held-source]')).toBeNull();
    expect(container.querySelector('[data-action="read"]')).not.toBeNull();
    await act(async () => {
      root.unmount();
      container.remove();
    });
  });
});

// The request the card makes, and what it will take for an answer: plain text only.
describe('readHeldSource', () => {
  const realFetch = globalThis.fetch;
  const answer = (res: () => Response) => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      seen.push({ url: String(url), init });
      return res();
    }) as typeof fetch;
    return seen;
  };
  const restore = () => {
    globalThis.fetch = realFetch;
  };

  test('asks for the named version of the module on the open canvas, with the session', async () => {
    const seen = answer(() => new Response('the text', { headers: { 'content-type': 'text/plain; charset=utf-8', 'x-component-base': '2' } }));
    try {
      expect(await readHeldSource('My Card', 4)).toEqual({ text: 'the text', base: 2 });
      expect(seen[0]?.url).toBe('/api/components/My%20Card/held-source?rev=4');
      expect(seen[0]?.init?.credentials).toBe('same-origin');
      expect(Object.keys(seen[0]?.init?.headers ?? {})).toContain('x-canvas-id');
      await readHeldSource('Card', 4, 'base');
      expect(seen[1]?.url).toBe('/api/components/Card/held-source?rev=4&part=base');
    } finally {
      restore();
    }
  });

  test('an answer that is not plain text is not shown, and a refusal carries its reason', async () => {
    answer(() => new Response('<html>sign in</html>', { headers: { 'content-type': 'text/html' } }));
    try {
      await expect(readHeldSource('Card', 4)).rejects.toThrow('the code could not be read');
    } finally {
      restore();
    }
    answer(() => Response.json({ error: 'canvas not found' }, { status: 404 }));
    try {
      await expect(readHeldSource('Card', 4)).rejects.toThrow('canvas not found');
    } finally {
      restore();
    }
  });
});
