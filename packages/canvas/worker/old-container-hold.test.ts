// The one-release bridge for containers from before the Component frame (canvas ADR-0021, "The
// release window"): which requests are answered with the stand-in, and what the stand-in is.
// What decides that the container is an older one is the edge's (`worker/index.test.ts`).

import { describe, expect, test } from 'bun:test';

import { HUDDLE_AUTHOR } from '../shared/guest-author.ts';
import { componentStore } from './component-store.ts';
import { COMPONENTS_SANDBOXED_HEADER } from '../shared/component-module-paths.ts';
import { parseOwnComponentPath, runsGuestModuleInFrame, serveStandIn, standInSource } from './old-container-hold.ts';
import { memRecordStore } from './record-store.ts';

const WS = 'ws_1';
const CV = 'cv_1';
const GUEST = 'guest:0123456789ab';
const url = (module = 'Card') => `/src/canvas-${CV}/components/${module}.tsx`;

async function setup(author: string | null = GUEST) {
  const records = memRecordStore();
  await componentStore(records).write({ workspaceId: WS, canvasId: CV, name: 'Card', source: 'export default function Card() { return "written by a guest" }\n', userId: author });
  return { records, serve: (pathname: string, workspaceId = WS) => serveStandIn(() => records, workspaceId, pathname) };
}

describe("a request for a Component a guest wrote, behind a container from before the frame", () => {
  test('is answered with a stand-in module that carries none of the source', async () => {
    const { serve } = await setup();
    const res = await serve(url());
    expect(res).not.toBeNull();
    expect(res!.headers.get('content-type')).toContain('text/javascript');
    expect(res!.headers.get('cache-control')).toBe('no-store');
    expect(res!.headers.get('x-content-type-options')).toBe('nosniff');
    const body = await res!.text();
    expect(body).toBe(standInSource({ canvasId: CV, module: 'Card', by: GUEST, rev: 1 }));
    expect(body).toContain("from '/src/held-component.tsx'");
    expect(body).not.toContain('written by a guest');
  });

  test('the voice agent is the same: anyone in a huddle can ask it for a component', async () => {
    const { serve } = await setup(HUDDLE_AUTHOR);
    expect(await serve(url())).not.toBeNull();
  });

  test('a Component a member wrote, or one with no recorded author, goes to the container as before', async () => {
    for (const author of ['u_ada', null]) {
      const { serve } = await setup(author);
      expect(await serve(url())).toBeNull();
    }
  });

  test('a Component a member took over from a guest goes to the container as before', async () => {
    const { records, serve } = await setup();
    await componentStore(records).write({ workspaceId: WS, canvasId: CV, name: 'Card', source: 'export default () => null', userId: 'u_ada' });
    expect(await serve(url())).toBeNull();
  });

  test('only that Component, on that canvas, in that workspace', async () => {
    const { serve } = await setup();
    expect(await serve(url('Other'))).toBeNull();
    expect(await serve('/src/canvas-cv_2/components/Card.tsx')).toBeNull();
    expect(await serve(url(), 'ws_2')).toBeNull();
    expect(await serve('/shared/components/Card.tsx')).toBeNull();
    expect(await serve('/src/canvas-components/Card.tsx')).toBeNull();
    expect(await serve('/src/App.tsx')).toBeNull();
  });

  // The dev server accepts more than one spelling of a file's path. None of them may be a way
  // to the code: a path that could name the module is judged as naming it.
  test.each([
    [`/src/canvas-${CV}/components/Card.tsx`],
    [`/src/canvas-${CV}/components/Card`],
    [`/src/canvas-${CV}/components/Card.jsx`],
    [`/src/canvas-${CV}/components/Car%64.tsx`],
    [`/src//canvas-${CV}//components//Card.tsx`],
    [`/@fs/app/agent-canvas/packages/canvas/src/canvas-${CV}/components/Card.tsx`],
    [`/src/canvas-${CV}%2Fcomponents%2FCard.tsx`],
    [`/src/canvas-${CV}/components/Card.tsx.json`],
    [`/src/canvas-${CV}/components/Card.json.tsx`],
  ])('%s is answered the stand-in too', async (pathname) => {
    const { serve } = await setup();
    expect(await serve(pathname)).not.toBeNull();
  });

  test('a data file named like the Component is not, and no path but an own component costs a read', async () => {
    const { serve } = await setup();
    for (const name of ['Card.json', 'Card.csv', 'Card.txt', 'Card.md']) expect(await serve(`/src/canvas-${CV}/components/${name}`)).toBeNull();
    const never = () => {
      throw new Error('the store was asked');
    };
    for (const pathname of [
      `/src/canvas-${CV}/components/Card.json`,
      '/shared/components/Card.tsx',
      '/src/canvas-components/Card.tsx',
      '/src/App.tsx',
      '/node_modules/.vite/deps/react.js',
      '/api/components',
    ]) {
      expect(await serveStandIn(never as never, WS, pathname)).toBeNull();
    }
  });

  // The stand-in is the one thing the member's old page runs for the Component, and the author
  // column is the one value in it that did not come from the edge's own parsing. So it goes in as
  // data: a JSON literal, nothing of it a statement, and no `<` in the text.
  test('whatever the author column holds, the stand-in is one call with one JSON literal', async () => {
    const by = `guest:"});globalThis.ran=1;({"x":"</script><img src=x onerror=1>${String.fromCharCode(0x2028)}`;
    const { serve } = await setup(by);
    const body = await (await serve(url()))!.text();
    expect(body).not.toContain('<');
    expect(body).not.toContain(String.fromCharCode(0x2028));
    const lines = body.trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("import { heldStub } from '/src/held-component.tsx';");
    const literal = /^export default heldStub\((.*)\);$/.exec(lines[1] as string)?.[1] as string;
    expect(JSON.parse(literal)).toEqual({ canvasId: CV, module: 'Card', by, rev: 1 });
    // Run it as the module it is, with a recording heldStub: one call, and nothing else ran.
    const calls: unknown[] = [];
    const scope = { ran: 0 };
    new Function('heldStub', 'globalThis', lines[1]!.replace('export default ', ''))((info: unknown) => calls.push(info), scope);
    expect(calls).toEqual([{ canvasId: CV, module: 'Card', by, rev: 1 }]);
    expect(scope.ran).toBe(0);
  });

  test('a store that cannot answer is an error, never a pass', async () => {
    const failing = () => {
      throw new Error('d1 unavailable');
    };
    await expect(serveStandIn(failing as never, WS, url())).rejects.toThrow('d1 unavailable');
  });

  test("runsGuestModuleInFrame is true only for a container that says it runs the frame AND the frame pad's own fetch", () => {
    const sandboxed = { status: 200, headers: new Headers({ [COMPONENTS_SANDBOXED_HEADER]: '1' }) };
    const older = { status: 200, headers: new Headers() };
    const dest = (value?: string) => new Headers(value === undefined ? {} : { 'sec-fetch-dest': value });
    expect(runsGuestModuleInFrame(dest('empty'), sandboxed)).toBe(true);
    expect(runsGuestModuleInFrame(dest('script'), sandboxed)).toBe(false);
    expect(runsGuestModuleInFrame(dest(), sandboxed)).toBe(false);
    expect(runsGuestModuleInFrame(dest('empty'), older)).toBe(false);
    expect(runsGuestModuleInFrame(dest('script'), older)).toBe(false);
    expect(runsGuestModuleInFrame(dest(), older)).toBe(false);
  });

  // The dev server answers a conditional request with a 304 before it sets its headers, so a
  // current container's 304 has no mark. The frame pad's fetch passes on it; nothing else does.
  test('a 304 passes for the frame pads fetch without the container header, and for nothing else', () => {
    const notModified = { status: 304, headers: new Headers() };
    const dest = (value?: string) => new Headers(value === undefined ? {} : { 'sec-fetch-dest': value });
    expect(runsGuestModuleInFrame(dest('empty'), notModified)).toBe(true);
    expect(runsGuestModuleInFrame(dest('script'), notModified)).toBe(false);
    expect(runsGuestModuleInFrame(dest(), notModified)).toBe(false);
    expect(runsGuestModuleInFrame(dest('document'), notModified)).toBe(false);
  });

  test('parseOwnComponentPath reads a module and refuses what is not one', () => {
    expect(parseOwnComponentPath(url())).toEqual({ canvasId: CV, module: 'Card' });
    expect(parseOwnComponentPath('/%E0%A4%A')).toBeNull();
    expect(parseOwnComponentPath('/src/canvas-cv_1/components/')).toBeNull();
  });
});
