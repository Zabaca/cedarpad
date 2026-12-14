/**
 * A component a guest wrote does not run in a member's browser until a member approves it.
 *
 * Canvas ADR-0015 invites a guest to ONE canvas. A component is JavaScript the pad imports
 * into its own page, and for a member that page carries the session that reaches everything
 * the member can. So the edge answers a member's request for a guest-written module with a
 * stand-in (worker/held-components.ts) and the member sees a placeholder naming who wrote it.
 *
 * Every hop is the real one, and the pages are opened at the EDGE origin, because the edge is
 * where this is decided: a guest writes source through the link's own door, the room holds the
 * placed instance, a member's pad asks for the module. The component under test asks for the
 * viewer's own workspace list and shows whether it was answered, which is how the page tells
 * a member's session from a guest's. It renders in the card's sandboxed frame (opaque origin, no
 * cookies), so what an approved component can read of the member's session is nothing: it sees
 * the guest answer after approval too, and that is what this pins.
 */
import type { Page } from '@playwright/test';

import { EDGE_BASE_URL, OWNER_STATE, expect, test } from '../fixtures/test.ts';

const PROBE = `
import { useEffect, useState } from 'react';

export default function Probe() {
  const [seen, setSeen] = useState('probe:pending');
  useEffect(() => {
    fetch('/api/workspaces')
      .then((r) => r.json())
      .then((b) => setSeen(Array.isArray(b?.workspaces) ? 'probe:member-session' : 'probe:guest-session'))
      .catch(() => setSeen('probe:guest-session'));
  }, []);
  return <div data-probe="">{seen}</div>;
}
`;

/** The probe, where a Component renders: inside its own sandboxed frame. */
const probe = (page: Page) => page.frameLocator('iframe[data-component-frame]').locator('[data-probe]');

test('a guest-written component is a placeholder for a member until the member approves it', async ({ browser, owner }) => {
  const created = await owner.post('/api/canvases', { data: { name: `held-${Date.now()}` } });
  expect(created.ok()).toBeTruthy();
  const canvasId = ((await created.json()) as { id: string }).id;
  const module = `Probe${Date.now()}`;
  const pad = `${EDGE_BASE_URL}/w/default/canvas/${canvasId}/pad`;

  const minted = await owner.post(`/api/canvases/${canvasId}/share-links`, { data: { guestEditSource: true } });
  expect(minted.ok()).toBeTruthy();
  const linkId = ((await minted.json()) as { id: string }).id;

  // The guest: an anonymous browser holding only what the link hands it.
  const guestContext = await browser.newContext();
  const door = await guestContext.request.get(`${EDGE_BASE_URL}/share/${linkId}`, { maxRedirects: 0 });
  expect(door.status()).toBe(302);
  const wrote = await guestContext.request.put(`${EDGE_BASE_URL}/api/components/${module}`, {
    headers: { 'x-canvas-id': canvasId },
    data: { source: PROBE },
  });
  expect(wrote.ok()).toBeTruthy();

  const placed = await owner.post(`/api/canvas-sync/${canvasId}/mutate`, {
    data: {
      op: 'upsert',
      shapes: [{ id: `shape:${crypto.randomUUID()}`, type: 'component', x: 100, y: 100, w: 360, h: 220, color: 'black', module, data: {}, rev: 1 }],
    },
  });
  expect(placed.ok()).toBeTruthy();

  // The guest still sees what they built, running with a guest's session.
  const guest = await guestContext.newPage();
  await guest.goto(pad);
  await expect(probe(guest)).toHaveText('probe:guest-session', { timeout: 60_000 });

  // The member: the placeholder, and the component's code never ran in their page.
  const memberContext = await browser.newContext({ storageState: OWNER_STATE });
  const member = await memberContext.newPage();
  const asked: string[] = [];
  member.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/workspaces') asked.push(r.url());
  });
  await member.goto(pad);
  const held = member.locator(`[data-held-component="${module}"]`);
  await expect(held).toBeVisible({ timeout: 60_000 });
  await expect(held).toContainText('was written by a guest');
  await expect(probe(member)).toHaveCount(0);
  expect(asked).toEqual([]);

  // Approving is not done blind: the member reads the held version first, in the card, as
  // text. Its JSX is shown as characters (no probe element appears) and still nothing ran.
  await held.getByRole('button', { name: 'Read the code first' }).click();
  const code = held.locator('[data-held-source]');
  await expect(code).toContainText("useState('probe:pending')");
  await expect(code).toContainText('<div data-probe="">{seen}</div>');
  await expect(held.locator('[data-held-source-size]')).toContainText('Version 1:');
  await expect(probe(member)).toHaveCount(0);
  expect(asked).toEqual([]);
  // That text is a member's to read: plain text from the edge, to this site's own page only,
  // and not to the guest's session through this door.
  const sourceUrl = `${EDGE_BASE_URL}/api/components/${module}/held-source?rev=1`;
  const asPage = { 'x-canvas-id': canvasId, 'sec-fetch-site': 'same-origin' };
  const read = await memberContext.request.get(sourceUrl, { headers: asPage });
  expect(read.status()).toBe(200);
  expect(read.headers()['content-type']).toBe('text/plain; charset=utf-8');
  expect(read.headers()['x-content-type-options']).toBe('nosniff');
  expect(await read.text()).toBe(PROBE);
  expect((await memberContext.request.get(sourceUrl, { headers: { 'x-canvas-id': canvasId } })).status()).toBe(403);
  const guestRead = await guestContext.request.get(sourceUrl, { headers: asPage });
  expect(await guestRead.text()).not.toContain('probe:pending');

  // No guest reaches the approval, whatever the page shows them.
  const guestApprove = await guestContext.request.post(`${EDGE_BASE_URL}/api/components/${module}/approve`, {
    headers: { 'x-canvas-id': canvasId },
    data: { rev: 1 },
  });
  expect(await guestApprove.text()).not.toContain('"ok":true');

  // The guest edits it. An approval is of one version: one that names the first version, which
  // is no longer the current one, approves nothing.
  const writeAsGuest = (source: string) =>
    guestContext.request.put(`${EDGE_BASE_URL}/api/components/${module}`, { headers: { 'x-canvas-id': canvasId }, data: { source } });
  // This version also carries, in a comment, text that would be markup and script if the card
  // ever put the source on the page as anything but text.
  const BREAKOUT = `// </pre></div><script>window.__heldRan = 1</script><img src=x onerror="window.__heldRan = 1">`;
  expect((await writeAsGuest(`${PROBE.replaceAll('probe:', 'probe-v2:')}${BREAKOUT}\n`)).ok()).toBeTruthy();
  const approveUrl = `${EDGE_BASE_URL}/api/components/${module}/approve`;
  const sameSite = { 'x-canvas-id': canvasId, origin: new URL(EDGE_BASE_URL).origin };
  const stale = await memberContext.request.post(approveUrl, { headers: sameSite, data: { rev: 1 } });
  expect(stale.status()).toBe(409);
  // The member's cookie alone approves nothing: the request has to be this site's own page
  // asking, as JSON. Sent with the CURRENT version, so only that is what refuses these.
  const noOrigin = await memberContext.request.post(approveUrl, { headers: { 'x-canvas-id': canvasId }, data: { rev: 2 } });
  expect(noOrigin.status()).toBe(403);
  const elsewhere = await memberContext.request.post(approveUrl, { headers: { ...sameSite, origin: 'https://example.com' }, data: { rev: 2 } });
  expect(elsewhere.status()).toBe(403);
  const asForm = await memberContext.request.post(approveUrl, { headers: sameSite, form: { rev: '2' } });
  expect(asForm.status()).toBe(403);
  await expect(held).toContainText('version 2');
  await expect(probe(member)).toHaveCount(0);
  expect(asked).toEqual([]);
  // The card moved to version 2, so what was read of version 1 is gone; read again. The
  // comment is shown as its characters, inside the block, and made nothing on the page.
  await held.getByRole('button', { name: 'Read the code first' }).click();
  await expect(code).toContainText(BREAKOUT);
  await expect(code).toContainText('probe-v2:pending');
  await expect(held.locator('img, script, iframe')).toHaveCount(0);
  await expect(held.locator('[data-held-source]')).toHaveCount(1);
  expect(await member.evaluate(() => (window as { __heldRan?: number }).__heldRan)).toBeUndefined();
  await expect(probe(member)).toHaveCount(0);

  // Shown the current version, approving is the member's decision to let it run, for
  // members, as a member.
  await held.getByRole('button', { name: 'Approve and run' }).click();
  await expect(probe(member)).toHaveText('probe-v2:guest-session', { timeout: 60_000 });
  await expect(held).toHaveCount(0);

  // A guest edit after the approval is held again, on the page the member already has open.
  expect((await writeAsGuest(PROBE.replaceAll('probe:', 'probe-v3:'))).ok()).toBeTruthy();
  await expect(held).toBeVisible({ timeout: 60_000 });
  await expect(held).toContainText('version 4');
  await expect(probe(member)).toHaveCount(0);
  await member.reload();
  await expect(held).toBeVisible({ timeout: 60_000 });
  await expect(probe(member)).toHaveCount(0);

  // A save over it does not lift the hold, a member's own included: only an approval does, or
  // bringing back a version a member wrote. The save is refused and the card stays.
  const own = await memberContext.request.put(`${EDGE_BASE_URL}/api/components/${module}`, {
    headers: { 'x-canvas-id': canvasId },
    data: { source: PROBE.replaceAll('probe:', 'probe-own:') },
  });
  expect(own.status()).toBe(400);
  expect(await own.text()).toContain('Approve button');
  await member.reload();
  await expect(held).toBeVisible({ timeout: 60_000 });
  await expect(held).toContainText('version 4');
  await expect(probe(member)).toHaveCount(0);

  await memberContext.close();
  await guestContext.close();
});
