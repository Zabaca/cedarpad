// A picture of a card, `view_canvas`'s way, and of the pages nested in it.
//
// A card can show another page: `HtmlCard` puts its `html` in `<iframe sandbox="allow-scripts"
// srcdoc>`. That is a document of its own, so the card's DOM has an empty box where it is and a
// picture of the card (the frame draws its DOM as an SVG `foreignObject`, `frame-runtime.tsx`)
// leaves it blank. Nothing outside the nested document can read it (no `allow-same-origin`), so it
// draws itself: the card injects a small responder into the page (`withSnapshotResponder`), the
// frame asks each nested iframe for a picture (`askNestedPages`) and draws the answer where the
// iframe is.
//
// The nested page is as untrusted as the card. The answer is read only if it comes from that
// iframe's own window, carries the id the frame issued, is a base64 PNG data URL under a cap and
// declares a size no bigger than the box asked for (`parseNestedSnapshot`); nothing else of it
// reaches the frame, and a page that does not answer in time leaves its box as it was.
//
// DOM-free at import: bun test loads this. `drawPicture` runs in two documents, so it takes
// everything it uses as arguments or from the globals of whichever document runs it.

import { MAX_NESTED_SNAPSHOT_CHARS, NESTED_SNAPSHOT, NESTED_SNAPSHOT_REQUEST, parseNestedSnapshot } from '../../shared/component-frame-messages';

/** How long the frame waits for the nested pages in all. Under the page's own wait
 *  (`SNAPSHOT_TIMEOUT_MS`), so a silent page costs a moment and never the whole picture. */
export const NESTED_WAIT_MS = 2_000;
/** How many nested pages one picture asks, so the answers together stay small. */
export const MAX_NESTED_PAGES = 4;

/** What to draw, and with what the nested pages said (frame side). */
export interface DrawOptions {
  /** A picture to draw in place of each of these iframes. */
  pictures?: Map<Element, string>;
  /** `root` is a document's element: draw its page (background, scroll position) in a `w` x `h`
   *  viewport, as the nested page sees itself. Otherwise `root` is drawn as the box it is. */
  page?: boolean;
}

/**
 * Draw `root` into a PNG data URL no longer than `maxChars`, or null. Its DOM with every computed
 * style written inline becomes an SVG `foreignObject`, which an `<img>` draws onto a canvas.
 *
 * SELF-CONTAINED ON PURPOSE: the nested page runs this function's source text (`toString`), so it
 * may use only its own arguments and globals, never a name from this module.
 */
export async function drawPicture(root: Element, w: number, h: number, scale: 1 | 2, maxChars: number, options: DrawOptions = {}): Promise<string | null> {
  const XHTML = 'http://www.w3.org/1999/xhtml';
  const pictures = options.pictures;

  /** A deep copy of `source` with each element's computed style written into its `style`, so the
   *  copy looks the same with no stylesheet and no document around it. */
  const inline = (source: Element): Element => {
    const clone = source.cloneNode(false) as Element;
    if (source instanceof HTMLElement || source instanceof SVGElement) {
      const computed = getComputedStyle(source);
      let css = '';
      for (const name of computed) css += `${name}:${computed.getPropertyValue(name)};`;
      clone.setAttribute('style', css);
    }
    if (source instanceof HTMLInputElement || source instanceof HTMLTextAreaElement) {
      clone.setAttribute('value', source.value);
      if (source instanceof HTMLTextAreaElement) clone.textContent = source.value;
    }
    if (source instanceof HTMLCanvasElement) {
      const img = document.createElement('img');
      try {
        img.setAttribute('src', source.toDataURL('image/png'));
      } catch {
        /* a tainted canvas: drawn blank */
      }
      img.setAttribute('style', clone.getAttribute('style') ?? '');
      return img;
    }
    if (source instanceof HTMLIFrameElement) {
      const picture = pictures?.get(source);
      if (!picture) return clone;
      const img = document.createElement('img');
      img.setAttribute('src', picture);
      img.setAttribute('style', `${clone.getAttribute('style') ?? ''}object-fit:fill`);
      return img;
    }
    for (const child of source.childNodes) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        if ((child as Element).tagName === 'SCRIPT') continue;
        clone.appendChild(inline(child as Element));
      } else if (child.nodeType === Node.TEXT_NODE) {
        clone.appendChild(child.cloneNode(false));
      }
    }
    return clone;
  };

  try {
    let body: Element;
    if (options.page) {
      // What a viewport shows: the page's background (the root's, else the body's, else the white
      // an iframe sits on), then the body, moved up and left by how far the page is scrolled.
      const doc = root.ownerDocument;
      const paints = (el: Element): boolean => {
        const s = getComputedStyle(el);
        return (s.backgroundColor !== 'rgba(0, 0, 0, 0)' && s.backgroundColor !== 'transparent') || s.backgroundImage !== 'none';
      };
      const painter = paints(doc.documentElement) ? doc.documentElement : doc.body && paints(doc.body) ? doc.body : null;
      const bg = painter ? getComputedStyle(painter) : null;
      const view = doc.createElement('div');
      view.setAttribute(
        'style',
        `position:relative;overflow:hidden;width:${w}px;height:${h}px;` +
          (bg
            ? `background-color:${bg.backgroundColor};background-image:${bg.backgroundImage};background-repeat:${bg.backgroundRepeat};background-position:${bg.backgroundPosition};background-size:${bg.backgroundSize}`
            : 'background-color:#fff'),
      );
      const moved = doc.createElement('div');
      moved.setAttribute('style', `position:absolute;left:${-Math.round(window.scrollX)}px;top:${-Math.round(window.scrollY)}px`);
      if (doc.body) moved.appendChild(inline(doc.body));
      view.appendChild(moved);
      body = view;
    } else {
      body = inline(root);
    }
    body.setAttribute('xmlns', XHTML);
    const xhtml = new XMLSerializer().serializeToString(body);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><foreignObject x="0" y="0" width="${w}" height="${h}">${xhtml}</foreignObject></svg>`;
    if (svg.length > 12_000_000) return null;
    const image = new Image();
    const loaded = new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('the card could not be drawn'));
    });
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await loaded;
    // A foreignObject image can report loaded before it has painted; decode it, then give it a
    // frame. A frame that is out of view gets none (the browser holds rendering back for it), so
    // a timer ends the wait too.
    await image.decode().catch(() => undefined);
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
      setTimeout(resolve, 100);
    });
    for (const s of scale === 2 ? [2, 1] : [1]) {
      const canvas = document.createElement('canvas');
      canvas.width = w * s;
      canvas.height = h * s;
      canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height);
      const png = canvas.toDataURL('image/png');
      if (png.length <= maxChars) return png;
    }
    return null;
  } catch {
    return null;
  }
}

// --- the nested page's side ------------------------------------------------------------

/** The script that answers the frame's request with a picture of the page it runs in. It removes
 *  its own element once it has run, so the page's `document.scripts` and `head` read as written. */
export function snapshotResponderScript(): string {
  responder ??= buildResponder();
  return responder;
}

let responder: string | undefined;

function buildResponder(): string {
  const source = `(function () {
  var draw = ${drawPicture.toString()};
  var self = document.currentScript;
  window.addEventListener('message', function (e) {
    if (e.source !== window.parent) return;
    var m = e.data;
    if (!m || m.type !== ${JSON.stringify(NESTED_SNAPSHOT_REQUEST)} || typeof m.id !== 'string' || m.id.length > 64) return;
    var w = Math.round(m.w), h = Math.round(m.h);
    if (!(w >= 1 && w <= 4000 && h >= 1 && h <= 4000)) return;
    draw(document.documentElement, w, h, m.scale === 2 ? 2 : 1, ${MAX_NESTED_SNAPSHOT_CHARS}, { page: true }).then(function (png) {
      if (png) window.parent.postMessage({ type: ${JSON.stringify(NESTED_SNAPSHOT)}, id: m.id, png: png }, '*');
    });
  });
  if (self && self.parentNode) self.parentNode.removeChild(self);
})();`;
  // Nothing in it may end the element or open a comment.
  return source.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');
}

const AFTER_DOCTYPE = /^(?:\uFEFF|\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/i;

/** `html` with the responder at its start, for a card's `srcDoc`. After a doctype when there is
 *  one: anything before it would put the page in quirks mode and change its layout. The page's
 *  own markup is otherwise as written. */
export function withSnapshotResponder(html: string): string {
  const script = `<script>${snapshotResponderScript()}</script>`;
  const doctype = AFTER_DOCTYPE.exec(html);
  return doctype ? html.slice(0, doctype[0].length) + script + html.slice(doctype[0].length) : script + html;
}

// --- the frame's side ----------------------------------------------------------------------

/** A picture from each `<iframe>` under `root` that answers in time. The ones that do not (no
 *  responder, a page that is slow, hostile or broken) are left out and keep their empty box. */
export function askNestedPages(root: Element, scale: 1 | 2, waitMs: number = NESTED_WAIT_MS): Promise<Map<Element, string>> {
  const pictures = new Map<Element, string>();
  const asking = new Map<MessageEventSource, { frame: HTMLIFrameElement; id: string; w: number; h: number; scale: 1 | 2 }>();
  for (const frame of Array.from(root.querySelectorAll('iframe')).slice(0, MAX_NESTED_PAGES)) {
    const win = frame.contentWindow;
    const w = Math.min(4_000, Math.round(frame.clientWidth));
    const h = Math.min(4_000, Math.round(frame.clientHeight));
    if (win && w >= 1 && h >= 1) asking.set(win, { frame, id: `n${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`, w, h, scale });
  }
  if (asking.size === 0) return Promise.resolve(pictures);
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(pictures);
    };
    const onMessage = (event: MessageEvent) => {
      const entry = event.source ? asking.get(event.source) : undefined;
      if (!entry) return;
      const png = parseNestedSnapshot(event.data, entry);
      if (!png) return;
      asking.delete(event.source as MessageEventSource);
      pictures.set(entry.frame, png);
      if (asking.size === 0) finish();
    };
    const timer = setTimeout(finish, waitMs);
    window.addEventListener('message', onMessage);
    for (const [win, entry] of asking) {
      try {
        (win as Window).postMessage({ type: NESTED_SNAPSHOT_REQUEST, id: entry.id, w: entry.w, h: entry.h, scale }, '*');
      } catch {
        asking.delete(win);
      }
    }
    if (asking.size === 0) finish();
  });
}
