/**
 * `view_canvas` must not freeze the human's tab.
 *
 * The agent's `view_canvas` is a round trip through the human's own browser: the bridge sends
 * a `screenshot` frame, the tab renders the board to a PNG with tldraw's exporter and POSTs it
 * back. The exporter mounts a hidden second React tree and reads computed styles on the main
 * thread, so the cost is the tab's, and it grows with whatever the board holds. Reported: the
 * whole app unresponsive for 5+ seconds on a board with a long chat card.
 *
 * This drives the REAL path (the bridge's `/api/canvas/view` route, the real SSE frame, the
 * real export) against a stand-in board and watches the main thread while it runs.
 */
import type { Page } from '@playwright/test';

import { OWNER_STATE, expect, test } from '../fixtures/test.ts';

const BRIDGE = `http://localhost:${process.env.CANVAS_BRIDGE_PORT}`;

test.use({ storageState: OWNER_STATE, viewport: { width: 1440, height: 900 } });

type Variant = { chat: 'none' | 'short' | 'long'; components: boolean; image: boolean; shapes: boolean};

/** Frames of ordinary shapes, optionally a chat card, a pasted image. All through the live editor. */
async function buildBoard(page: Page, v: Variant): Promise<void> {
  if (v.chat !== 'none') {
    // The chat card reads its transcript from the server on mount (and again on any stream
    // reopen), so the long conversation is served the same way, for this one card.
    const n = v.chat === 'long' ? 300 : 6;
    const events: unknown[] = [];
    for (let i = 0; i < n; i++) {
      events.push({ kind: 'delta', role: 'user', text: `Question ${i}: can you check the **quarterly** numbers in \`report_${i}.csv\`?` });
      events.push({
        kind: 'delta',
        role: 'agent',
        text: `## Result ${i}\n\nHere is what I found:\n\n- first point with **bold** and *italic* text\n- second point with a [link](https://example.com/${i})\n- third point with \`inline code\`\n\n| region | q1 | q2 |\n| --- | --- | --- |\n| north | ${i} | ${i + 1} |\n| south | ${i + 2} | ${i + 3} |\n\n\`\`\`ts\nconst total = ${i} + ${i + 1};\nconsole.log(total);\n\`\`\`\n\nThat is the answer.`,
      });
    }
    await page.route(/\/api\/chat\/shape(%3A|:)chatcard\/transcript/, (route) =>
      route.fulfill({ json: { config: {}, events, busy: false } }),
    );
  }
  await page.evaluate(
    async ({ v }) => {
      const e = (window as any).__canvasEditor;
      const rt = (t: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: t ? [{ type: 'text', text: t }] : [] }] });
      const shapes: any[] = [];
      if (v.shapes) {
        for (let f = 0; f < 2; f++) {
          const fid = `shape:frame${f}`;
          shapes.push({ id: fid, type: 'frame', x: f * 1500, y: 0, props: { w: 1400, h: 900, name: `Frame ${f}` } });
          for (let i = 0; i < 14; i++) {
            shapes.push({
              id: `shape:r${f}_${i}`,
              type: 'geo',
              parentId: fid,
              x: 40 + (i % 5) * 270,
              y: 60 + Math.floor(i / 5) * 200,
              props: { geo: 'rectangle', w: 220, h: 140, richText: rt(`Labelled box ${f}-${i} with a few words`), color: i % 2 ? 'blue' : 'black' },
            });
          }
          for (let i = 0; i < 6; i++) {
            shapes.push({ id: `shape:t${f}_${i}`, type: 'text', parentId: fid, x: 60 + i * 200, y: 700, props: { richText: rt(`Note ${i}: ordinary text on the board`), autoSize: true } });
          }
          for (let i = 0; i < 8; i++) {
            shapes.push({
              id: `shape:a${f}_${i}`,
              type: 'arrow',
              parentId: fid,
              x: 40 + (i % 4) * 300,
              y: 800,
              props: { start: { x: 0, y: 0 }, end: { x: 240, y: 60 }, richText: rt(i % 2 ? 'link' : '') },
            });
          }
        }
      }
      if (v.chat !== 'none') {
        shapes.push({ id: 'shape:chatcard', type: 'chat', x: 3000, y: 0, props: { w: 420, h: 700, title: 'Chat' } });
      }
      if (v.image) {
        const c = document.createElement('canvas');
        c.width = 1200;
        c.height = 800;
        const g = c.getContext('2d')!;
        for (let i = 0; i < 400; i++) {
          g.fillStyle = `hsl(${(i * 37) % 360} 60% 50%)`;
          g.fillRect((i * 97) % 1200, (i * 53) % 800, 120, 80);
        }
        const src = c.toDataURL('image/png');
        e.createAssets([{ id: 'asset:img1', typeName: 'asset', type: 'image', props: { w: 1200, h: 800, src, name: 'pasted.png', isAnimated: false, mimeType: 'image/png' }, meta: {} }]);
        shapes.push({ id: 'shape:img1', type: 'image', x: 3500, y: 0, props: { w: 600, h: 400, assetId: 'asset:img1' } });
      }
      e.createShapes(shapes);
      e.zoomToBounds(e.getCurrentPageBounds(), { immediate: true });

    },
    { v },
  );
}

async function placeComponents(request: any, canvasId: string, page: Page): Promise<void> {
  const headers = { 'x-canvas-id': canvasId, 'content-type': 'application/json' };
  const md = '# Summary\n\n- one\n- two\n- three\n\nSome **bold** text and a table.\n\n| a | b |\n| - | - |\n| 1 | 2 |';
  for (let i = 0; i < 3; i++) {
    const r = await request.post(`${BRIDGE}/api/components/place`, {
      headers,
      data: { module: 'MarkdownCard', x: 3000 + i * 500, y: 1000, w: 460, h: 360, data: { title: `Card ${i}`, markdown: md } },
    });
    expect(r.ok()).toBeTruthy();
  }
  // The cards arrive over sync; the caller fits the camera and waits for their frames.
  await page.waitForTimeout(1000);
}

async function fitCamera(page: Page): Promise<void> {
  await page.evaluate(() => {
    const e = (window as any).__canvasEditor;
    e.zoomToBounds(e.getCurrentPageBounds(), { immediate: true });
  });
}

/** Watch the main thread from inside the page while `run` asks the agent's question. */
async function measure(page: Page, run: () => Promise<{ url: string | null }>) {
  await page.evaluate(() => {
    const w = window as any;
    w.__long = [];
    w.__maxGap = 0;
    w.__stop = false;
    new PerformanceObserver((l) => {
      for (const en of l.getEntries()) w.__long.push(Math.round(en.duration));
    }).observe({ entryTypes: ['longtask'] });
    let last = performance.now();
    const tick = () => {
      const now = performance.now();
      w.__maxGap = Math.max(w.__maxGap, now - last);
      last = now;
      if (!w.__stop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.waitForTimeout(300);
  await page.evaluate(() => ((window as any).__maxGap = 0));
  const t0 = Date.now();
  const res = await run();
  const wall = Date.now() - t0;
  await page.waitForTimeout(300);
  const out = await page.evaluate(() => {
    const w = window as any;
    w.__stop = true;
    return { long: w.__long as number[], maxGap: Math.round(w.__maxGap) };
  });
  return { wall, ...out, longest: Math.max(0, ...out.long), pngChars: res.url?.length ?? 0 };
}

/** The boards that matter: the reported one (ordinary shapes plus a long conversation), and the same with
 *  components and a pasted image beside it. Measured before the chat card drew itself as a stand-in:
 *  about 5.3 s in one block on either; after: about 0.1 s. */
const VARIANTS: Array<[string, Variant]> = [
  ['shapes + long chat', { chat: 'long', components: false, image: false, shapes: true }],
  ['shapes, long chat, components, image', { chat: 'long', components: true, image: true, shapes: true }],
];

/** Generous on purpose: a slow CI runner may take several times the 0.1 s a laptop does, and the
 *  freeze it guards against is 5 s or more on a fast machine. */
const LONGEST_BLOCK_MS = 1500;

for (const [name, v] of VARIANTS) {
  test(`view_canvas does not hold the tab: ${name}`, async ({ page, owner, request }) => {
    test.setTimeout(180_000);
    const created = await owner.post('/api/canvases', { data: { name: `view-freeze-${Date.now()}` } });
    expect(created.ok()).toBeTruthy();
    const canvasId = ((await created.json()) as { id: string }).id;
    await page.goto(`/w/default/canvas/${canvasId}/pad`);
    await page.waitForSelector('.tl-canvas', { timeout: 30_000 });
    await page.waitForTimeout(2000);

    await buildBoard(page, v);
    if (v.components) await placeComponents(request, canvasId, page);
    await fitCamera(page);
    if (v.components) {
      await expect(page.locator('iframe[data-component-frame="MarkdownCard"]').first()).toBeVisible({ timeout: 30_000 });
      await page.waitForTimeout(4000); // frames report ready
    }
    await page.waitForTimeout(1500);
    const dom = await page.evaluate(() => ({
      chatMsgs: document.querySelectorAll('.tl-canvas .chat-card-body *').length,
      all: document.querySelectorAll('.tl-canvas *').length,
      frames: document.querySelectorAll('iframe[data-component-frame]').length,
    }));
    console.log(`DOM ${name} :: ${JSON.stringify(dom)}`);

    const view = async () => {
      const r = await request.post(`${BRIDGE}/api/canvas/view`, { headers: { 'x-canvas-id': canvasId, 'content-type': 'application/json' }, data: {} });
      expect(r.ok()).toBeTruthy();
      return (await r.json()) as { url: string | null };
    };
    const first = await measure(page, view);
    const second = await measure(page, view);
    // eslint-disable-next-line no-console
    console.log(`MEASURE ${name} :: ${JSON.stringify({ first, second })}`);
    // The chat is really mounted (thousands of elements), so a pass is not a board with no chat.
    expect(dom.chatMsgs).toBeGreaterThan(5000);
    expect(first.pngChars).toBeGreaterThan(0);
    expect(first.maxGap).toBeLessThan(LONGEST_BLOCK_MS);
    expect(second.maxGap).toBeLessThan(LONGEST_BLOCK_MS);
  });
}
