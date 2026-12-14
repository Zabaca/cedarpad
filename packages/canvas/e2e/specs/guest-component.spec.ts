/**
 * A component a guest wrote renders for a member like any other, in the sandboxed frame, and a
 * guest still writes nothing over what a member wrote (canvas ADR-0021).
 *
 * Canvas ADR-0015 invites a guest to ONE canvas. A component is JavaScript, and before
 * ADR-0019 it ran in the member's page with the member's session, so the edge held a guest's
 * component back until a member approved it. It now renders in the card's frame (opaque origin,
 * no cookies, a CSP that sends nothing out), so there is nothing to approve and nothing held.
 * What stays is the store's rule: a guest's write is refused when the Component's current
 * version is a member's.
 *
 * Every hop is the real one, and the pages are opened at the EDGE origin: a guest writes source
 * through the link's own door, the room holds the placed instance, a member's pad asks for the
 * module. The component under test asks for the viewer's own workspace list and shows whether
 * it was answered, which is how the page tells a member's session from a guest's.
 */
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { Page } from '@playwright/test';

import { EDGE_BASE_URL, OWNER_STATE, expect, test } from '../fixtures/test.ts';

const PROBE = `
import { useEffect, useState } from 'react';

export default function Probe() {
  const [seen, setSeen] = useState('probe:pending');
  useEffect(() => {
    fetch('/api/workspaces')
      .then((r) => r.json())
      .then((b) => setSeen(Array.isArray(b?.workspaces) ? 'probe:member-session' : 'probe:no-session'))
      .catch(() => setSeen('probe:no-session'));
  }, []);
  return <div data-probe="">{seen}</div>;
}
`;

/** The canvas this spec materializes components into: real files in `src/`, swept afterwards. */
const materialized: string[] = [];
test.afterAll(() => {
  for (const id of materialized.splice(0)) rmSync(fileURLToPath(new URL(`../../src/canvas-${id}/`, import.meta.url)), { recursive: true, force: true });
});

/** The probe, where a Component renders: inside its own sandboxed frame. */
const probe = (page: Page) => page.frameLocator('iframe[data-component-frame]').locator('[data-probe]');

test('a guest-written component runs for a member in the frame, and a guest cannot write over a member', async ({ browser, owner }) => {
  const created = await owner.post('/api/canvases', { data: { name: `guest-${Date.now()}` } });
  expect(created.ok()).toBeTruthy();
  const canvasId = ((await created.json()) as { id: string }).id;
  materialized.push(canvasId);
  const module = `Probe${Date.now()}`;
  const mine = `Mine${Date.now()}`;
  const pad = `${EDGE_BASE_URL}/w/default/canvas/${canvasId}/pad`;

  const minted = await owner.post(`/api/canvases/${canvasId}/share-links`, { data: { guestEditSource: true } });
  expect(minted.ok()).toBeTruthy();
  const linkId = ((await minted.json()) as { id: string }).id;

  // The guest: an anonymous browser holding only what the link hands it.
  const guestContext = await browser.newContext();
  const door = await guestContext.request.get(`${EDGE_BASE_URL}/share/${linkId}`, { maxRedirects: 0 });
  expect(door.status()).toBe(302);
  const writeAsGuest = (name: string, source: string) =>
    guestContext.request.put(`${EDGE_BASE_URL}/api/components/${name}`, { headers: { 'x-canvas-id': canvasId }, data: { source } });
  expect((await writeAsGuest(module, PROBE)).ok()).toBeTruthy();

  const placed = await owner.post(`/api/canvas-sync/${canvasId}/mutate`, {
    data: {
      op: 'upsert',
      shapes: [{ id: `shape:${crypto.randomUUID()}`, type: 'component', x: 100, y: 100, w: 360, h: 220, color: 'black', module, data: {}, rev: 1 }],
    },
  });
  expect(placed.ok()).toBeTruthy();

  // The member: no placeholder, no card to approve. The component renders in its frame, and
  // that frame carries no session: the member's own workspace list is not answered to it.
  const memberContext = await browser.newContext({ storageState: OWNER_STATE });
  const member = await memberContext.newPage();
  await member.goto(pad);
  await expect(probe(member)).toHaveText('probe:no-session', { timeout: 60_000 });
  await expect(member.locator('[data-held-component]')).toHaveCount(0);

  // The container says it runs the frame (the header the edge reads, canvas ADR-0021), and the
  // frame pad's own fetch (which the page above just made, with a real browser's headers) is
  // served the real module. The same module asked for as a script (an old pad of a tab left open),
  // or by a request that says nothing about its destination, is the stand-in an older image gets.
  const moduleUrl = `${EDGE_BASE_URL}/src/canvas-${canvasId}/components/${module}.tsx`;
  const served = await memberContext.request.get(moduleUrl, { headers: { 'x-canvas-id': canvasId, 'sec-fetch-dest': 'empty' } });
  expect(served.status()).toBe(200);
  expect(served.headers()['x-components-sandboxed']).toBe('1');
  expect(await served.text()).not.toContain('heldStub');
  for (const headers of [{ 'sec-fetch-dest': 'script' }, {}]) {
    const asScript = await memberContext.request.get(moduleUrl, { headers: { 'x-canvas-id': canvasId, ...headers } });
    expect(await asScript.text()).toContain('heldStub');
  }
  // The dev server answers a conditional request with a 304 that carries none of its headers, the
  // container's mark included. The frame pad's fetch gets it as it is; a script load of the same
  // URL (the old pad) is still the stand-in.
  const etag = served.headers().etag;
  expect(etag).toBeTruthy();
  const conditional = (dest: string) =>
    memberContext.request.get(moduleUrl, { headers: { 'x-canvas-id': canvasId, 'sec-fetch-dest': dest, 'if-none-match': etag as string } });
  const notModified = await conditional('empty');
  expect(notModified.status()).toBe(304);
  expect(notModified.headers()['x-components-sandboxed']).toBeUndefined();
  const scriptNotModified = await conditional('script');
  expect(scriptNotModified.status()).toBe(200);
  expect(await scriptNotModified.text()).toContain('heldStub');

  // A member's reload asks for the module again. (Chromium answered it with a fresh 200 here, so
  // the 304 itself is pinned above with a conditional request; this is the render after a reload.)
  await member.reload();
  await expect(probe(member)).toHaveText('probe:no-session', { timeout: 60_000 });

  // The guest sees the same thing.
  const guest = await guestContext.newPage();
  await guest.goto(pad);
  await expect(probe(guest)).toHaveText('probe:no-session', { timeout: 60_000 });

  // The guest edits its own component: the member's open page shows the new version at once,
  // with nothing held back.
  expect((await writeAsGuest(module, PROBE.replaceAll('probe:', 'probe-v2:'))).ok()).toBeTruthy();
  await expect(probe(member)).toHaveText('probe-v2:no-session', { timeout: 60_000 });

  // The routes the approval used are gone: a guest or a member asking for them finds nothing
  // to approve and no held text to read.
  const approve = await memberContext.request.post(`${EDGE_BASE_URL}/api/components/${module}/approve`, {
    headers: { 'x-canvas-id': canvasId, origin: new URL(EDGE_BASE_URL).origin },
    data: { rev: 1 },
  });
  expect(approve.ok()).toBeFalsy();
  const heldSource = await memberContext.request.get(`${EDGE_BASE_URL}/api/components/${module}/held-source?rev=1`, {
    headers: { 'x-canvas-id': canvasId, 'sec-fetch-site': 'same-origin' },
  });
  expect(await heldSource.text()).not.toContain('probe-v2:pending');

  // What the guest may not do. A member writes a component; the guest's save over it is
  // refused with a reason, and so is a restore. The member's text stays what runs.
  const member1 = await memberContext.request.put(`${EDGE_BASE_URL}/api/components/${mine}`, {
    headers: { 'x-canvas-id': canvasId },
    data: { source: PROBE.replaceAll('probe:', 'mine:') },
  });
  expect(member1.ok()).toBeTruthy();
  const over = await writeAsGuest(mine, PROBE.replaceAll('probe:', 'taken:'));
  expect(over.ok()).toBeFalsy();
  expect(await over.text()).toContain('another name');
  const read = await memberContext.request.get(`${EDGE_BASE_URL}/api/components/${mine}`, { headers: { 'x-canvas-id': canvasId } });
  expect(await read.text()).toContain('mine:');
  expect(await read.text()).not.toContain('taken:');

  // A member's edit of the guest's component makes it the member's, and the guest is then out
  // of it: the same rule from the other side.
  const takeover = await memberContext.request.put(`${EDGE_BASE_URL}/api/components/${module}`, {
    headers: { 'x-canvas-id': canvasId },
    data: { source: PROBE.replaceAll('probe:', 'probe-own:') },
  });
  expect(takeover.ok()).toBeTruthy();
  const back = await writeAsGuest(module, PROBE.replaceAll('probe:', 'probe-back:'));
  expect(back.ok()).toBeFalsy();
  await expect(probe(member)).toHaveText('probe-own:no-session', { timeout: 60_000 });

  await memberContext.close();
  await guestContext.close();
});
