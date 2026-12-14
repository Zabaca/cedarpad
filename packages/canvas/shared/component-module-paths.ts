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

/** A canvas id: the registry's `cv_<uuid>` or `default`. Never a regex-special character. */
const CANVAS_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const NAME = '[A-Za-z][A-Za-z0-9_-]*';
/** What a component directory holds: one flat file per component (`<Name>.tsx`) or per data file. */
const OWN_FILE = new RegExp(`^/src/canvas-([A-Za-z0-9][A-Za-z0-9_-]*)/components/${NAME}\\.(?:tsx|json|csv|txt|md)$`);
const SHARED_FILE = new RegExp(`^/shared/components/${NAME}\\.tsx$`);
const PLATFORM_FILE = new RegExp(`^/src/canvas-components/${NAME}\\.tsx$`);
/** vite's pre-bundled dependencies, and the chunks they split into. */
const DEPS_FILE = /^\/node_modules\/\.vite\/deps\/[A-Za-z0-9_.@+-]+\.js$/;

/**
 * Pad files a Component's code may import, and nothing wider. Platform components import
 * `chart-fit` and `outline-tree`; VariantBoard loads library components through the loader; the
 * stand-in for a held Component imports `held-component`; the frame's own runtime is what the
 * page starts the card with. `component-module-paths.test.ts` walks the imports of the platform
 * tier and of every file listed here and fails when one leaves this list, so it cannot rot.
 */
export const CORE_MODULES: ReadonlySet<string> = new Set([
  '/src/component-frame/frame-runtime.tsx',
  '/src/component-loader.ts',
  '/src/active-canvas.ts',
  '/src/chart-fit.ts',
  '/src/outline-tree.ts',
  '/src/predicates.ts',
  '/src/held-component.tsx',
  '/src/line-diff.ts',
  '/shared/bridge-wire.ts',
  '/shared/guest-author.ts',
  '/shared/component-frame-messages.ts',
]);

/** The header the edge marks a held-Component stand-in with (`worker/held-components.ts`): the
 *  stand-in's own `{module, canvasId, by, rev}` as URL-encoded JSON. The page's module fetcher
 *  reads it (`src/component-frame/module-fetch.ts`), so the PAGE can show the placeholder for
 *  a card's own module and hand the frame nothing to run. */
export const HELD_COMPONENT_HEADER = 'x-held-component';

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
  if (!path || !CANVAS_ID.test(canvasId)) return null;
  const own = OWN_FILE.exec(path);
  if (own) return own[1] === canvasId ? 'own' : null;
  if (SHARED_FILE.test(path)) return sharedAskedBy(search, canvasId) ? 'shared' : null;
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
