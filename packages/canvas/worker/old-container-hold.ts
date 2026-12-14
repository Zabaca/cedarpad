// The one-release bridge for containers from before the Component frame and the command sandbox
// (canvas ADR-0021, "The release window"). It is not the hold of ADR-0015 coming back.
//
// A release replaces the edge before the containers, and a container takes the new image on its
// next request (a workspace's default sandbox later still). An image up to v0.5.7 serves the pad
// itself, and that pad imports a Component into its own page, with the member's session, and has
// no frame. So behind such a container the edge must still answer a member's request for a
// Component whose current version a guest wrote with a stand-in that renders a placeholder, as it
// did before ADR-0021. The container says it runs the frame by a header on every response
// (`COMPONENTS_SANDBOXED_HEADER`); a container that does not say so is judged old. So is a REQUEST
// that is not the new pad's: a tab left open from before the update still runs the old pad, behind
// a container that has updated (`runsGuestModuleInFrame`).
//
// There is no approval in the window: the approve and held-source routes are gone with the hold,
// so the placeholder stays until the container updates, and the page of such an image shows its
// card's buttons failing. That is the cost of a short window; running a guest's code in a member's
// session is the other choice.
//
// Delete this file, its test and its call in `worker/index.ts` in the release after the one that
// ships ADR-0021, with `COMPONENTS_SANDBOXED_HEADER`, `heldBy` in the catalog and
// `AGENT_CALL_HEADER`.

import { DATA_FILE_NAME_RE } from '../shared/bridge-wire.ts';
import { COMPONENTS_SANDBOXED_HEADER } from '../shared/component-module-paths.ts';
import { isOutsideAuthor } from '../shared/guest-author.ts';
import { assertComponentName } from './component-store.ts';
import type { RecordStore } from './record-store.ts';

/**
 * Whether a member's request for a module may be answered with what the container served, if the
 * module turns out to be a guest's: the container runs the frame (it says so by the header) AND
 * the request is the frame pad's own `fetch()`, which carries `Sec-Fetch-Dest: empty`.
 *
 * The container's header is not enough, because the code that runs a Component is the PAGE the
 * member has open: a tab left open from before the update (a background tab is not reloaded by
 * the dev server's client until it is shown) keeps the old pad, which `import()`s the module into
 * the member's own page with `Sec-Fetch-Dest: script`. A page's code cannot set that header, so
 * it is the one thing the edge can believe about who is asking. A request with no such header (an
 * old browser, curl) fails closed: it is not the frame pad's fetch until it says so.
 *
 * One exception to the container's header: a 304 to an `empty`-destination request passes without
 * it. The dev server answers a conditional request (a reload, or a module asked for again after the
 * page's reuse window) with a 304 before it sets its response headers, so a current container's
 * 304 carries no mark. A 304 has no body, and the browser reuses what it already holds under the
 * validator it sent, which only a 200 the edge let through (or a member's own module) could have
 * given it: the stand-in is `no-store` and has none. A `script` 304 is still swapped.
 */
export function runsGuestModuleInFrame(requestHeaders: Headers, container: Pick<Response, 'headers' | 'status'>): boolean {
  if (requestHeaders.get('sec-fetch-dest') !== 'empty') return false;
  return container.status === 304 || container.headers.has(COMPONENTS_SANDBOXED_HEADER);
}

/** Any path that ends in a canvas's own component directory and one file name, whatever
 *  prefix the dev server would accept in front of it (`/src/`, `/@fs/<absolute>/src/`) and
 *  with or without an extension. Deliberately wider than the URL the pad builds: a module must
 *  not be reachable by spelling its path another way, and answering a placeholder for a path
 *  that is not quite a module costs nothing. */
const OWN_COMPONENT_FILE = /(?:^|\/)canvas-([A-Za-z0-9][A-Za-z0-9_-]*)\/components\/([A-Za-z][A-Za-z0-9_-]*)((?:\.[^/]*)?)$/;

/** Pure: the own-tier Component a request path could name, else null. A data file's own name
 *  (`Sales.json`, the closed set of extensions a data file may have) names the data file, not
 *  the Component `Sales` beside it: data is not code and costs no lookup. */
export function parseOwnComponentPath(pathname: string): { canvasId: string; module: string } | null {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const m = OWN_COMPONENT_FILE.exec(path.replace(/\\/g, '/').replace(/\/{2,}/g, '/'));
  if (!m || DATA_FILE_NAME_RE.test(`${m[2]}${m[3]}`)) return null;
  return { canvasId: m[1] as string, module: m[2] as string };
}

/** The module a member's old page is served for a Component a guest wrote. It imports the old
 *  pad's own placeholder (`src/held-component.tsx`, in the image the page came from) and
 *  nothing else; the values are data, written as a JSON literal with `<` and the two line
 *  separators JSON leaves raw escaped. */
export function standInSource(info: { module: string; canvasId: string; by: string; rev: number }): string {
  // `<` and the line and paragraph separators (U+2028, U+2029) are written as \u escapes.
  const unsafe = (c: string) => c === '<' || c === String.fromCharCode(0x2028) || c === String.fromCharCode(0x2029);
  const data = [...JSON.stringify(info)].map((c) => (unsafe(c) ? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}` : c)).join('');
  return `import { heldStub } from '/src/held-component.tsx';\nexport default heldStub(${data});\n`;
}

/**
 * The stand-in for a member's GET of a Component a guest wrote, or null when what the container
 * answered may go to the member. The caller asks only for a container that did not say it runs
 * the frame. A store failure is NOT caught: a request that cannot be judged is not answered with
 * the container's response.
 *
 * Asked AFTER the container has answered, not before: a write reaches the store before the
 * container's disk, so by the time the container has read a file a guest wrote, the store already
 * says a guest wrote it.
 */
export async function serveStandIn(
  /** Opened only for a path that names a Component, so every other request costs nothing. */
  records: () => RecordStore,
  workspaceId: string,
  pathname: string,
): Promise<Response | null> {
  const named = parseOwnComponentPath(pathname);
  if (!named) return null;
  assertComponentName(named.module);
  const head = await records().head({ workspaceId, canvasId: named.canvasId, name: named.module });
  if (!head || head.kind !== 'component' || !isOutsideAuthor(head.updatedBy)) return null;
  return new Response(standInSource({ ...named, by: head.updatedBy, rev: head.rev }), {
    headers: {
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}
