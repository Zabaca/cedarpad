// The document a Component's frame is created with (`<iframe sandbox srcdoc>`).
//
// The frame has an opaque origin (no `allow-same-origin`): no cookies, no storage, no way into
// the page. It starts with es-module-shims in shim mode, whose `source` hook is the ONLY way a
// module reaches it: it asks the page (`FETCH_MODULE`), which answers from an allowlist. The
// runtime the page starts the card with is itself loaded that way, so the frame needs nothing
// the page did not hand it. vite's two dev-only modules are answered here rather than fetched:
// the frame has no HMR connection and no fast-refresh, so a module that imports them gets inert
// stand-ins.
//
// A sandboxed document has no `localStorage` (touching it throws), and components written for the
// pad use it, so a per-frame in-memory one stands in for it: it lasts as long as the card does.

import { FETCH_MODULE, MODULE_RESULT, STATUS } from '../../shared/component-frame-messages';

/** The module the frame starts the card with. */
export const FRAME_RUNTIME_PATH = '/src/component-frame/frame-runtime.tsx';

/** `allow-same-origin` is the one flag that must never be here: it would give the frame the
 *  page's origin, its cookies and its DOM, which is the whole of what the frame is for.
 *  `allow-popups` is not here either: a window a card opens is a top-level request that carries
 *  the member's Lax cookie even from an opaque origin (`/__recycle`, which destroys the
 *  workspace container, is a same-origin POST for that reason). A link a person clicks in a
 *  card is opened by the page after a check (`linkToOpen`, the `open-link` message). */
export const FRAME_SANDBOX = 'allow-scripts';

/**
 * What the frame may load or send, which is nothing: a card has no business reaching an address
 * of its own choosing, and what it holds (its data, the sibling sources it was given) is exactly
 * what a request to one would carry out. `default-src 'none'` closes `fetch`, XHR, WebSocket,
 * EventSource, beacons, images, fonts, media, frames, objects and every other fetch the document
 * makes; what is opened again is only what the frame itself needs:
 *  - `script-src 'unsafe-inline' 'unsafe-eval' blob:`: the inline bootstrap, es-module-shims, which
 *    runs each module as a blob, and libraries that compile expressions (vega). Code is the one
 *    thing a card is for; the policy is about where bytes can go, not what runs;
 *  - `style-src 'unsafe-inline'`: the theme, and React's inline `style` attributes;
 *  - `img-src data: blob:` and `font-src data:`: what a card draws from its own data (SVG, a
 *    chart's canvas, an inlined font) and the picture the frame makes of itself for `view_canvas`.
 * `form-action 'none'` and no `allow-forms` close form submission, `base-uri 'none'` a rebased
 * relative URL. Not closed by any CSP: navigating the frame itself (`location = url`), which the
 * sandbox allows and the page sees afterwards (`ComponentFrame`'s navigated state), and WebRTC.
 */
export const FRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' blob:",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

/** The pad's design tokens a card's inline styles read (`var(--surface)` …), by name. */
export const THEME_TOKENS = [
  'void',
  'surface',
  'raised',
  'overlay',
  'line',
  'line-strong',
  'text',
  'muted',
  'faint',
  'accent',
  'accent-hi',
  'on-accent',
  'danger',
  'success',
  'warning',
  'shadow-float',
  'shadow-lift',
  'mono',
  'bg',
  'panel',
] as const;

/** `:root { --surface: …; }` for the tokens the page currently has, so a card looks the same
 *  in its frame as it did in the page. A value that could end the rule or the style element
 *  is dropped rather than written. */
export function themeCss(read: (token: string) => string): string {
  const decls = THEME_TOKENS.map((t) => [t, read(`--${t}`).trim()] as const)
    .filter(([, v]) => v !== '' && !/[<>{};]/.test(v))
    .map(([t, v]) => `--${t}:${v};`);
  return `:root{${decls.join('')}color-scheme:dark;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}`;
}

const BASE_CSS =
  '*{box-sizing:border-box}html,body{margin:0;height:100%;background:transparent;color:var(--text)}' +
  '#root{height:100%;overflow:auto}.loading{padding:12px;color:var(--muted);font:12px ui-sans-serif,system-ui,sans-serif}';

const VITE_CLIENT_STUB =
  'export const createHotContext=()=>({accept(){},dispose(){},prune(){},invalidate(){},on(){},off(){},send(){},data:{}});' +
  'export const updateStyle=()=>{};export const removeStyle=()=>{};export const injectQuery=(u)=>u;';
const REACT_REFRESH_STUB =
  'export const getRefreshReg=()=>()=>{};export const createSignatureFunctionForTransform=()=>(t)=>t;' +
  'export const __hmr_import=()=>new Promise(()=>{});export const registerExportsForReactRefresh=()=>{};' +
  'export const validateRefreshBoundaryAndEnqueueUpdate=()=>undefined;export default {};';

/** A string as the source of a JS string literal inside an inline `<script>`: JSON, with the two
 *  sequences that would end or confuse the script element escaped. */
const literal = (value: unknown): string => JSON.stringify(value).replace(/</g, '\\u003c');

/** Library source as the text of an inline `<script>`: its `</script` and `<!--` escaped so
 *  neither can end the element or start an HTML comment (both only occur in strings or regexes). */
export const inlineScript = (source: string): string => source.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');

/** The frame's bootstrap: storage, the module hook that asks the page, and the fast-refresh
 *  globals vite's React plugin checks for. Plain ES2017, because nothing compiles it. */
function bootScript(): string {
  return `(function () {
  function memoryStorage() {
    var data = Object.create(null);
    return {
      get length() { return Object.keys(data).length; },
      key: function (i) { var k = Object.keys(data)[i]; return k === undefined ? null : k; },
      getItem: function (k) { k = String(k); return k in data ? data[k] : null; },
      setItem: function (k, v) { data[String(k)] = String(v); },
      removeItem: function (k) { delete data[String(k)]; },
      clear: function () { data = Object.create(null); }
    };
  }
  ['localStorage', 'sessionStorage'].forEach(function (name) {
    try { Object.defineProperty(window, name, { value: memoryStorage(), configurable: true }); } catch (e) {}
  });
  window.$RefreshReg$ = function () {};
  window.$RefreshSig$ = function () { return function (t) { return t; }; };
  var stubs = {};
  stubs['/@vite/client'] = ${literal(VITE_CLIENT_STUB)};
  stubs['/@react-refresh'] = ${literal(REACT_REFRESH_STUB)};
  var pending = {};
  var seq = 0;
  window.addEventListener('message', function (e) {
    if (e.source !== window.parent) return;
    var m = e.data;
    if (!m || m.type !== ${literal(MODULE_RESULT)}) return;
    var done = pending[m.id];
    if (done) { delete pending[m.id]; done(m); }
  });
  window.esmsInitOptions = {
    shimMode: true,
    noLoadEventRetriggers: true,
    source: function (url) {
      var path = new URL(url).pathname;
      if (stubs[path]) return Promise.resolve({ url: url, source: stubs[path], type: 'js' });
      var id = 'm' + (++seq);
      return new Promise(function (resolve, reject) {
        pending[id] = function (r) {
          if (r.status !== 200) reject(new Error('Unable to load ' + path + ' (' + r.status + ')'));
          else resolve({ url: url, source: r.body, type: 'js' });
        };
        window.parent.postMessage({ type: ${literal(FETCH_MODULE)}, id: id, url: url }, '*');
      });
    }
  };
  window.__cedarpadStart = function () {
    importShim(${literal(FRAME_RUNTIME_PATH)}).catch(function (e) {
      var message = String((e && e.message) || e).slice(0, 2000);
      window.parent.postMessage({ type: ${literal(STATUS)}, status: { phase: 'load_error', message: message, attempts: 1 } }, '*');
    });
  };
})();`;
}

/** The frame's whole document. `esmsSource` is the es-module-shims build (the page imports it
 *  as text); `theme` is `themeCss(...)`. */
export function frameSrcdoc(opts: { esmsSource: string; theme: string }): string {
  return (
    // The policy is the first thing the document parses: it binds everything after it. The DNS
    // prefetch switch is off because a prefetched host name is a request a policy does not see.
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">` +
    '<meta http-equiv="x-dns-prefetch-control" content="off">' +
    `<style>${opts.theme}${BASE_CSS}</style>` +
    `<script>${bootScript()}</script>` +
    `<script>${inlineScript(opts.esmsSource)}</script>` +
    '</head><body><div id="root"><div class="loading">loading…</div></div>' +
    '<script>window.__cedarpadStart()</script></body></html>'
  );
}
