/**
 * Which workspace's container a signed-in request is proxied to.
 *
 * The edge picks it from the `cs_workspace` cookie, or `default` when the cookie is unset.
 * That cookie is a selection, not a credential, and the container behind the proxy does not
 * know who is asking, so the edge has to check the session's own access to the workspace on
 * every proxied request. This drives that check with every hop real: two real accounts, the
 * real gate, the real proxy into the bridge.
 *
 * The bridge here serves the `default` workspace, which the `owner` fixture belongs to and a
 * freshly signed-in user does not.
 */
import { expect, test } from '../fixtures/test.ts';

const shapeId = () => `shape:${crypto.randomUUID()}`;

test('a signed-in user outside a workspace is not served by its container', async ({ owner, signIn, edgeRequest }) => {
  // What the member has: a canvas with a card on it, a component of their own, a chat.
  const created = await owner.post('/api/canvases', { data: { name: `selection-${Date.now()}` } });
  expect(created.ok()).toBeTruthy();
  const canvasId = ((await created.json()) as { id: string }).id;
  const marker = `zabaca/selection-${Date.now()}`;
  const placed = await owner.post(`/api/canvas-sync/${canvasId}/mutate`, {
    data: {
      op: 'upsert',
      shapes: [
        {
          id: shapeId(),
          type: 'component',
          x: 100,
          y: 100,
          w: 320,
          h: 200,
          color: 'black',
          module: 'GithubRepoCard',
          data: { repo: marker, url: `https://github.com/${marker}` },
          rev: 1,
        },
      ],
    },
  });
  expect(placed.ok()).toBeTruthy();
  const module = `Selection${Date.now()}`;
  const source = `export default function ${module}() { return null; }`;
  const wrote = await owner.put(`/api/components/${module}`, { headers: { 'x-canvas-id': canvasId }, data: { source } });
  expect(wrote.ok()).toBeTruthy();
  const chatId = `e2e-selection-${Date.now()}`;

  // The member reads all of it through the proxy.
  const mine = await owner.get('/api/canvas', { headers: { 'x-canvas-id': canvasId } });
  expect(mine.status()).toBe(200);
  expect(await mine.text()).toContain(marker);

  // A second account with no access to the workspace. Its session cookie is replayed on a
  // bare request context so each attempt sends exactly the cookies it names.
  const outsider = await signIn();
  const { cookies } = await outsider.request.storageState();
  const sessionCookies = cookies.map((c) => `${c.name}=${c.value}`).join('; ');

  for (const selection of [null, 'default']) {
    const cookie = selection ? `${sessionCookies}; cs_workspace=${selection}` : sessionCookies;
    const canvasHeaders = { cookie, 'x-canvas-id': canvasId };
    const attempts = [
      await edgeRequest.get('/api/canvas', { headers: canvasHeaders }),
      await edgeRequest.get(`/api/components/${module}`, { headers: canvasHeaders }),
      await edgeRequest.get(`/api/chat/${chatId}/transcript`, { headers: { cookie } }),
      await edgeRequest.get('/api/canvases?workspace=default', { headers: { cookie } }),
      await edgeRequest.post('/api/canvas/shapes/create', {
        headers: canvasHeaders,
        data: { shapes: [{ type: 'note', x: 0, y: 0, text: 'not mine to write' }] },
      }),
      await edgeRequest.put(`/api/components/${module}`, { headers: canvasHeaders, data: { source: 'export default () => 1;' } }),
      await edgeRequest.put('/api/skills/selection-spec', {
        headers: { cookie },
        data: { files: [{ path: 'SKILL.md', content: 'not mine to write' }] },
      }),
      await edgeRequest.post(`/api/chat/${chatId}/send`, {
        headers: { ...canvasHeaders, 'x-headless-send': '1' },
        data: { message: 'not mine to send' },
      }),
    ];
    for (const res of attempts) {
      expect(res.status(), `${res.url()} with cs_workspace=${selection ?? '(unset)'}`).toBe(404);
      expect(await res.text()).not.toContain(marker);
    }
    // The doors the edge answers itself already asked the canvas; they still refuse.
    const socketDoor = await edgeRequest.post(`/api/canvas-sync/${canvasId}/mutate`, { headers: { cookie }, data: { op: 'read' } });
    expect(socketDoor.status()).toBe(403);
  }

  // Nothing the outsider sent landed: the member's source is what they wrote.
  const after = await owner.get(`/api/components/${module}`, { headers: { 'x-canvas-id': canvasId } });
  expect(((await after.json()) as { source: string }).source).toBe(source);
});
