// The module surface a Component's frame may be answered, and a guest's browser may read.
//
// A Component runs in a sandboxed frame with no session (`src/component-frame/`), and the frame
// has no network of its own to the app: when it `import`s something, the PAGE fetches the module
// on its behalf, with the viewer's session, and answers only for the paths this module lists. So
// this is the one list of what a card's code can read of the app: its own canvas's folder, the
// shared library named for that canvas, the platform tier, the dependencies vite pre-bundled and
// the few core files platform components import.
//
// The guest gate (`worker/guest-gate.ts`) answers from the same file. The pad is served by the
// vite dev server, so a guest's browser needs the pad's own modules; what it must not reach is
// another canvas's component source, which sits in the same directory tree under every spelling
// vite accepts (`/src/`, `/@fs/<absolute>/src/`, with or without an extension). Pure and
// DOM-free: the worker, the pad and the frame all import it.

// The path grammar, defined ONCE: the container's on-demand materialization
// (`server/materialize.ts`) and this allowlist both import these, so a path one reads as a
// Component is the path the other answers or refuses (they used to be two copies).

/** A canvas id: the registry's `cv_<uuid>` or `default`. Never a regex-special character. */
export const CANVAS_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** A component's own-tier module URL `/src/canvas-<id>/components/<Name>.tsx` (anchored and
 *  character-classed, so a traversing path resolves to no Component at all): `[1]` canvas, `[2]` name. */
export const OWN_MODULE_PATH_RE = /^\/src\/canvas-([A-Za-z0-9][A-Za-z0-9_-]*)\/components\/([A-Za-z][A-Za-z0-9_-]*)\.tsx$/;
/** A data file beside them, the closed non-executable extension set: `[1]` canvas, `[2]` file name. */
export const OWN_DATA_PATH_RE = /^\/src\/canvas-([A-Za-z0-9][A-Za-z0-9_-]*)\/components\/([A-Za-z][A-Za-z0-9_-]*\.(?:json|csv|txt|md))$/;
/** The shared library's `/shared/components/<Name>.tsx`: `[1]` name. */
export const SHARED_MODULE_PATH_RE = /^\/shared\/components\/([A-Za-z][A-Za-z0-9_-]*)\.tsx$/;
const PLATFORM_FILE = /^\/src\/canvas-components\/[A-Za-z][A-Za-z0-9_-]*\.tsx$/;
/** vite's pre-bundled dependencies, and the chunks they split into. */
const DEPS_FILE = /^\/node_modules\/\.vite\/deps\/[A-Za-z0-9_.@+-]+\.js$/;

/**
 * Pad files a Component's code may import, and nothing wider. Platform components import
 * `chart-fit` and `outline-tree`; VariantBoard loads library components through the loader; the
 * frame's own runtime is what the page starts the card with. `component-module-paths.test.ts` walks the imports of the platform
 * tier and of every file listed here and fails when one leaves this list, so it cannot rot.
 */
export const CORE_MODULES: ReadonlySet<string> = new Set([
  '/src/component-frame/frame-runtime.tsx',
  '/src/component-frame/nested-snapshot.ts',
  '/src/component-loader.ts',
  '/src/active-canvas.ts',
  '/src/chart-fit.ts',
  '/src/outline-tree.ts',
  '/src/predicates.ts',
  '/shared/bridge-wire.ts',
  '/shared/component-frame-messages.ts',
]);

/** A workspace's container says, on every response its dev server gives (`vite.config.ts`), that
 *  it runs a Component in the sandboxed frame and its commands in the command sandbox (canvas
 *  ADR-0019, ADR-0020). The edge serves a guest's Component to a member plainly only behind a
 *  container that says so; behind one that does not (an image from before those) it answers the
 *  stand-in of `worker/old-container-hold.ts`. Delete it, and that module, in the release after
 *  the one that ships canvas ADR-0021. */
export const COMPONENTS_SANDBOXED_HEADER = 'x-components-sandboxed';

export type ModuleTier = 'own' | 'shared' | 'platform' | 'deps' | 'core';

/**
 * A request path in the one spelling the dev server would read it as, or null for anything it
 * could read differently. No escapes, no backslashes, no dot segments, no empty segments, no
 * control characters: a path that needs any of those is not one the pad builds, and refusing it
 * costs nothing. (The container decodes what the edge does not, so a path that spells a canvas
 * id with escapes would name another canvas to the container and not to this check.)
 */
export function cleanModulePath(pathname: string): string | null {
  if (!pathname.startsWith('/') || pathname.length > 1024) return null;
  if (/[%\\\x00-\x20\x7f]/.test(pathname)) return null;
  if (pathname.includes('//')) return null;
  if (pathname.split('/').some((s) => s === '.' || s === '..')) return null;
  return pathname;
}

/** `?c=`: the canvas a shared-library request is made FROM (`src/component-loader.ts`). Absent
 *  is allowed (a shared module's own imports carry none); present, it must be the one asking. */
function sharedAskedBy(search: string, canvasId: string): boolean {
  const asked = new URLSearchParams(search).getAll('c');
  return asked.length === 0 || (asked.length === 1 && asked[0] === canvasId);
}

/**
 * Which tier of what a Component may read this request names, for the canvas asking, or null
 * when it is none of them. The frame's host answers a module fetch only when this says yes.
 *
 * `canvasId` is the canvas the page itself is on, never a value the frame claims.
 */
export function componentModuleTier(pathname: string, search: string, canvasId: string): ModuleTier | null {
  const path = cleanModulePath(pathname);
  if (!path || !CANVAS_ID_RE.test(canvasId)) return null;
  const own = OWN_MODULE_PATH_RE.exec(path) ?? OWN_DATA_PATH_RE.exec(path);
  if (own) return own[1] === canvasId ? 'own' : null;
  if (SHARED_MODULE_PATH_RE.test(path)) return sharedAskedBy(search, canvasId) ? 'shared' : null;
  if (PLATFORM_FILE.test(path)) return 'platform';
  if (DEPS_FILE.test(path)) return 'deps';
  return CORE_MODULES.has(path) ? 'core' : null;
}

/** True when the path is inside a canvas's component directory or the shared library, in any
 *  spelling and any case: a place whose files are Components' source, not the pad's. */
function inComponentSource(path: string): boolean {
  // A DIRECTORY named `canvas-…` (`/src/canvas-ops.ts` is a pad file, not one).
  return /\/canvas-[^/]+\//i.test(path) || /\/shared\/components(?:\/|$)/i.test(path);
}

/**
 * Whether a GUEST's browser may be sent this vite module path, for the canvas its link opens.
 * The pad needs its own modules (`/src/`, `/shared/`, vite's client and the dependencies), so
 * those are allowed; a Component's source is allowed only as `componentModuleTier` allows it
 * for that canvas. Everything under `/@fs/` is refused unless it is a package under
 * `node_modules`: `/@fs/` serves any file under the workspace root, other canvases' components
 * and the server's own code included.
 */
export function guestMayFetchModule(pathname: string, search: string, canvasId: string): boolean {
  const path = cleanModulePath(pathname);
  if (!path) return false;
  if (componentModuleTier(path, search, canvasId)) return true;
  if (path.startsWith('/@fs/')) {
    const nm = path.indexOf('/node_modules/');
    return nm > 0 && !inComponentSource(path.slice(0, nm));
  }
  if (path.startsWith('/node_modules/')) return true;
  return !inComponentSource(path);
}
