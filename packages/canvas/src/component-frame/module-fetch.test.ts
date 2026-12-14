// The page's module fetcher: answers a frame's `import` only for the allowlist, only on this
// page's own origin, and reads the edge's held-Component mark.

import { describe, expect, test } from 'bun:test';

import { HELD_COMPONENT_HEADER } from '../../shared/component-module-paths';
import { canonicalQuery, createModuleFetcher, heldInfoFromHeader, MAX_VARIANTS_PER_PATH, NEW_SPELLINGS_BURST, NEW_SPELLINGS_PER_SECOND } from './module-fetch';

const ORIGIN = 'https://pad.example';
const CV = 'cv_1';

function setup(answer: (path: string, n: number) => Response, clock: { now: number } = { now: 1_000_000 }) {
  const seen: Array<{ url: string; init?: RequestInit }> = [];
  const counts = new Map<string, number>();
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    seen.push({ url: String(url), init });
    const n = (counts.get(String(url)) ?? 0) + 1;
    counts.set(String(url), n);
    return answer(String(url), n);
  }) as unknown as typeof fetch;
  const sleeps: number[] = [];
  const fetcher = createModuleFetcher({ origin: ORIGIN, canvasId: CV, fetchImpl, sleep: async (ms) => void sleeps.push(ms), retryDelaysMs: [1, 2, 3, 4], now: () => clock.now });
  return { fetcher, seen, sleeps };
}

const js = (text = 'export default 1') => new Response(text, { headers: { 'content-type': 'text/javascript' } });

describe('what is fetched, and what is refused without a request', () => {
  test('a path of the allowlist is fetched with the page\'s session', async () => {
    const t = setup(() => js('// ok'));
    const a = await t.fetcher(`/src/canvas-${CV}/components/Card.tsx?r=1&n=1`);
    expect(a).toEqual({ status: 200, body: '// ok' });
    expect(t.seen).toHaveLength(1);
    expect(t.seen[0]?.url).toBe(`/src/canvas-${CV}/components/Card.tsx?n=1&r=1`);
    expect(t.seen[0]?.init?.credentials).toBe('same-origin');
  });

  test('every path the frame could ask for that is not on it is a 403 and never reaches the network', async () => {
    const t = setup(() => js());
    for (const url of [
      '/api/canvases',
      '/api/components/Card/approve',
      '/api/auth/get-session',
      `/src/canvas-cv_2/components/Card.tsx`,
      '/src/identity.ts',
      '/server/bridge.ts',
      '/@fs/etc/passwd',
      `/src/canvas-%63v_1/components/Card.tsx`,
      `/src/canvas-${CV}/components/../../../server/bridge.ts`,
      'https://evil.example/x.js',
      '//evil.example/x.js',
      `${ORIGIN}/api/canvases`,
      `/src/canvas-${CV}/components/Card.tsx#frag`,
      'javascript:alert(1)',
      'data:text/javascript,1',
      'blob:https://pad.example/x',
      '',
    ]) {
      expect((await t.fetcher(url)).status).toBe(403);
    }
    expect(t.seen).toEqual([]);
  });

  test('an absolute URL on the page\'s own origin is read by its path, on the same list', async () => {
    const t = setup(() => js());
    expect((await t.fetcher(`${ORIGIN}/node_modules/.vite/deps/react.js?v=1`)).status).toBe(200);
    expect(t.seen[0]?.url).toBe('/node_modules/.vite/deps/react.js'); // a dependency is fetched under no query
  });

  test('the canvas is the page\'s, whatever the frame asks: the shared library for another canvas is refused', async () => {
    const t = setup(() => js());
    expect((await t.fetcher('/shared/components/Roadmap.tsx?c=cv_2')).status).toBe(403);
    expect((await t.fetcher(`/shared/components/Roadmap.tsx?c=${CV}`)).status).toBe(200);
  });

  test('a module past the size cap is not handed on', async () => {
    const t = setup(() => js('x'.repeat(12_000_001)));
    expect((await t.fetcher('/node_modules/.vite/deps/big.js')).status).toBe(413);
  });
});

describe('retries', () => {
  test('a module a component imports, not written yet, is asked again until it is there', async () => {
    const t = setup((_p, n) => (n < 3 ? new Response('', { status: 404 }) : js('// there')));
    const a = await t.fetcher(`/src/canvas-${CV}/components/Sibling.tsx`);
    expect(a).toEqual({ status: 200, body: '// there' });
    expect(t.seen).toHaveLength(3);
    expect(t.sleeps).toEqual([1, 2]);
  });

  test('an entry URL (it carries its own nonce) is not retried on a 404: the loader walks its tiers', async () => {
    const t = setup(() => new Response('', { status: 404 }));
    const a = await t.fetcher(`/src/canvas-${CV}/components/Card.tsx?r=1&n=1`);
    expect(a.status).toBe(404);
    expect(t.seen).toHaveLength(1);
  });

  test('a 5xx is retried briefly; a dependency that is missing is not waited for', async () => {
    const t = setup(() => new Response('', { status: 503 }));
    expect((await t.fetcher('/node_modules/.vite/deps/react.js')).status).toBe(503);
    expect(t.seen.length).toBe(3); // the first try and two more
    const u = setup(() => new Response('', { status: 404 }));
    expect((await u.fetcher('/node_modules/.vite/deps/gone.js')).status).toBe(404);
    expect(u.seen).toHaveLength(1);
  });

  test('a network failure is an answer (502), never a throw', async () => {
    const fetcher = createModuleFetcher({
      origin: ORIGIN,
      canvasId: CV,
      fetchImpl: (async () => {
        throw new TypeError('network');
      }) as unknown as typeof fetch,
      sleep: async () => {},
      retryDelaysMs: [1],
    });
    expect((await fetcher('/node_modules/.vite/deps/react.js')).status).toBe(502);
  });
});

describe('reuse', () => {
  test('cards that ask for the same module at once share one request, and a failure is not kept', async () => {
    const t = setup((_p, n) => (n === 1 ? new Response('', { status: 404 }) : js('// ok')));
    const url = '/node_modules/.vite/deps/react.js';
    const [a, b] = await Promise.all([t.fetcher(url), t.fetcher(url)]);
    expect(a).toEqual(b);
    expect(t.seen).toHaveLength(1);
    expect((await t.fetcher(url)).status).toBe(200); // the 404 was not kept
  });
});

// A card could ask the shared dev server for one path under endless queries (each its own
// compile), so a request carries only the keys the loader and vite use.
describe('queries', () => {
  test('a dependency or a core file is fetched under no query, so every card shares one spelling', async () => {
    const t = setup(() => js());
    await t.fetcher('/node_modules/.vite/deps/react.js?v=aaa');
    await t.fetcher('/node_modules/.vite/deps/react.js?v=bbb&t=1');
    await t.fetcher('/src/component-loader.ts?t=9');
    expect(t.seen.map((s) => s.url)).toEqual(['/node_modules/.vite/deps/react.js', '/src/component-loader.ts']);
  });

  test('a key that is not the loader\'s or vite\'s, or a value that is not a plain token, is refused unfetched', async () => {
    const t = setup(() => js());
    for (const url of [
      '/node_modules/.vite/deps/react.js?cachebust=1',
      `/src/canvas-${CV}/components/Card.tsx?r=1&x=2`,
      `/src/canvas-${CV}/components/Card.tsx?r=1&n=1&r=2`,
      `/src/canvas-${CV}/components/Card.tsx?r=${'9'.repeat(65)}`,
      `/src/canvas-${CV}/components/Card.tsx?r=a%20b`,
      `/src/canvas-${CV}/components/Card.tsx?n=../../x`,
    ]) {
      expect((await t.fetcher(url)).status).toBe(403);
    }
    expect(t.seen).toEqual([]);
  });

  test('a component file keeps the loader\'s keys in a fixed order, and vite\'s bare ?import stays bare', async () => {
    const t = setup(() => js());
    await t.fetcher(`/src/canvas-${CV}/components/Card.tsx?n=2&r=1`);
    await t.fetcher(`/src/canvas-${CV}/components/sales.json?import`);
    await t.fetcher(`/shared/components/Roadmap.tsx?c=${CV}&n=1&r=3`);
    expect(t.seen.map((s) => s.url)).toEqual([
      `/src/canvas-${CV}/components/Card.tsx?n=2&r=1`,
      `/src/canvas-${CV}/components/sales.json?import`,
      `/shared/components/Roadmap.tsx?c=${CV}&n=1&r=3`,
    ]);
  });

  test('one path is fetched under only so many spellings, then a 429, and a spelling already fetched still answers', async () => {
    const t = setup(() => js());
    for (let n = 0; n < MAX_VARIANTS_PER_PATH; n++) await t.fetcher(`/src/canvas-${CV}/components/Card.tsx?r=1&n=${n}`);
    expect((await t.fetcher(`/src/canvas-${CV}/components/Card.tsx?r=1&n=${MAX_VARIANTS_PER_PATH}`)).status).toBe(429);
    expect((await t.fetcher(`/src/canvas-${CV}/components/Card.tsx?r=1&n=0`)).status).toBe(200);
    expect(t.seen).toHaveLength(MAX_VARIANTS_PER_PATH); // that one came from the page's own reuse
  });

  test('a spelling ages out of the count after the reuse window, so a long editing session is not cut off', async () => {
    const clock = { now: 1_000_000 };
    const t = setup(() => js(), clock);
    const path = `/src/canvas-${CV}/components/Card.tsx`;
    // A full window of spellings, then the next is refused.
    for (let n = 0; n < MAX_VARIANTS_PER_PATH; n++) await t.fetcher(`${path}?r=1&n=${n}`);
    expect((await t.fetcher(`${path}?r=1&n=${MAX_VARIANTS_PER_PATH}`)).status).toBe(429);
    clock.now += 2_999; // still inside the reuse window
    expect((await t.fetcher(`${path}?r=1&n=${MAX_VARIANTS_PER_PATH}`)).status).toBe(429);
    clock.now += 1; // the window has passed: those spellings no longer count
    expect((await t.fetcher(`${path}?r=1&n=${MAX_VARIANTS_PER_PATH}`)).status).toBe(200);
    // And it carries on for as long as the editing does: a fresh revision a second, for a long while.
    for (let i = 0; i < 1_000; i++) {
      clock.now += 1_000;
      expect((await t.fetcher(`${path}?r=${i + 2}&n=1`)).status).toBe(200);
    }
  });

  test('a loop inside one window is still cut, window after window', async () => {
    const clock = { now: 1_000_000 };
    const t = setup(() => js(), clock);
    const path = `/src/canvas-${CV}/components/Card.tsx`;
    for (let round = 0; round < 3; round++) {
      let refused = 0;
      for (let n = 0; n < MAX_VARIANTS_PER_PATH * 3; n++) if ((await t.fetcher(`${path}?r=${round}&n=${n}`)).status === 429) refused++;
      expect(refused).toBe(MAX_VARIANTS_PER_PATH * 2);
      clock.now += 5_000; // long enough for the page-wide rate for new spellings to refill what the round took
    }
    expect(t.seen).toHaveLength(MAX_VARIANTS_PER_PATH * 3);
  });

  test('a spelling not seen before is also held to a page-wide rate, across paths, and a repeat does not use it', async () => {
    const clock = { now: 1_000_000 };
    const t = setup(() => js(), clock);
    const own = (name: string, n = 1) => `/src/canvas-${CV}/components/${name}.tsx?r=1&n=${n}`;
    // A burst: a board of cards loading at once (one spelling each, so the per-path count is far off).
    for (let i = 0; i < NEW_SPELLINGS_BURST; i++) expect((await t.fetcher(own(`C${i}`))).status).toBe(200);
    expect((await t.fetcher(own('Over'))).status).toBe(429);
    // A spelling already fetched is answered from the page's own reuse, not counted.
    expect((await t.fetcher(own('C0'))).status).toBe(200);
    expect(t.seen).toHaveLength(NEW_SPELLINGS_BURST);
    // Then the steady rate: a second's worth, and not one more.
    clock.now += 1_000;
    let ok = 0;
    for (let i = 0; i < NEW_SPELLINGS_PER_SECOND * 2; i++) if ((await t.fetcher(own(`D${i}`))).status === 200) ok++;
    expect(ok).toBe(NEW_SPELLINGS_PER_SECOND);
  });

  test('an editing session (a fresh spelling each save) stays well under the rate for as long as it lasts', async () => {
    const clock = { now: 1_000_000 };
    const t = setup(() => js(), clock);
    for (let i = 0; i < 2_000; i++) {
      clock.now += 500; // two saves a second is far beyond a person
      expect((await t.fetcher(`/src/canvas-${CV}/components/Card.tsx?r=${i}&n=1`)).status).toBe(200);
    }
  });

  test('canonicalQuery on its own', () => {
    expect(canonicalQuery(new URLSearchParams(''), 'own')).toBe('');
    expect(canonicalQuery(new URLSearchParams('?v=x'), 'deps')).toBe('');
    expect(canonicalQuery(new URLSearchParams('?q=1'), 'deps')).toBeNull();
    expect(canonicalQuery(new URLSearchParams('?t=5&r=2'), 'platform')).toBe('?r=2&t=5');
  });
});

describe('the held mark', () => {
  const info = { module: 'Card', canvasId: CV, by: 'guest:0123456789ab', rev: 4 };
  const marked = () => new Response('stand-in', { headers: { [HELD_COMPONENT_HEADER]: encodeURIComponent(JSON.stringify(info)) } });

  test('an answer the edge marked as a stand-in carries who held it and at which version', async () => {
    const t = setup(marked);
    expect(await t.fetcher(`/src/canvas-${CV}/components/Card.tsx?r=1&n=1`)).toEqual({ status: 200, body: 'stand-in', held: info });
  });

  test('a malformed mark is no mark', () => {
    for (const value of [null, '', 'not json', encodeURIComponent('{}'), encodeURIComponent(JSON.stringify({ ...info, rev: 0 })), encodeURIComponent(JSON.stringify({ ...info, module: 3 })), '%E0%A4%A']) {
      expect(heldInfoFromHeader(value)).toBeNull();
    }
    expect(heldInfoFromHeader(encodeURIComponent(JSON.stringify({ ...info, extra: 'x' })))).toEqual(info);
  });
});
