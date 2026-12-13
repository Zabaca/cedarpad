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

import { ComponentHost } from './ComponentShape';
import { HeldCard, type HeldInfo, heldInfoOf, heldStub } from './held-component';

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
    const view = await mount(
      React.createElement(ComponentHost, { shapeId: 'shape:held', editor, module: 'Card', data: {}, rev: 1, load: async () => heldStub(INFO) }),
    );
    await act(async () => {});
    expect(view.container.querySelector('[data-held-component="Card"]')).not.toBeNull();
    expect(view.container.textContent).toContain('Card (version 4) was written by a guest (share link 0123456789ab)');
    expect(view.container.textContent).toContain('It has not run in your browser');
    expect(view.container.querySelector('button')?.textContent).toBe('Approve and run');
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
    await act(async () => view.container.querySelector('button')!.click());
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
    await act(async () => view.container.querySelector('button')!.click());
    expect(view.container.textContent).toContain('canvas not found');
    expect(approved).toBe(0);
    await view.unmount();
  });
});
