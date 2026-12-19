// A picture of a page nested in a card. The drawing needs a browser (e2e: component-frame-isolation
// "view_canvas shows a page nested in a card"); what is pinned here is what does not: where the
// responder goes in a page, that the function the page runs is self-contained, and who the frame
// listens to.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { NESTED_SNAPSHOT, NESTED_SNAPSHOT_REQUEST } from '../../shared/component-frame-messages';
import { askNestedPages, drawPicture, MAX_NESTED_PAGES, snapshotResponderScript, withSnapshotResponder } from './nested-snapshot';

const png = (w: number, h: number): string => {
  const bytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52];
  for (const n of [w, h]) bytes.push((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
  return `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}AAAA`;
};

describe('withSnapshotResponder', () => {
  const script = `<script>${snapshotResponderScript()}</script>`;

  test('a fragment gets the responder first and is otherwise as written', () => {
    expect(withSnapshotResponder('<div id="a">x</div>')).toBe(`${script}<div id="a">x</div>`);
  });

  test('a document keeps its doctype first: anything before it would switch the page to quirks mode', () => {
    const html = '<!DOCTYPE html>\n<html><head><title>t</title></head><body>hi</body></html>';
    const out = withSnapshotResponder(html);
    expect(out.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(out).toBe(`<!DOCTYPE html>${script}\n<html><head><title>t</title></head><body>hi</body></html>`);
    expect(withSnapshotResponder('\uFEFF  <!-- note -->\n<!doctype html><p>x</p>')).toBe(`\uFEFF  <!-- note -->\n<!doctype html>${script}<p>x</p>`);
  });

  test('a doctype that is not at the start is page content, not a doctype', () => {
    expect(withSnapshotResponder('<p>x</p><!doctype html>')).toBe(`${script}<p>x</p><!doctype html>`);
  });

  test('the script cannot end its own element or open a comment, and asks for nothing outside the page', () => {
    const source = snapshotResponderScript();
    expect(source).not.toMatch(/<\/script/i);
    expect(source).not.toContain('<!--');
    expect(source).toContain(NESTED_SNAPSHOT_REQUEST);
    expect(source).toContain(NESTED_SNAPSHOT);
    for (const word of ['fetch(', 'XMLHttpRequest', 'WebSocket', 'localStorage', 'document.cookie']) expect(source).not.toContain(word);
  });

  test('the answer goes to the page that asked and to no other address it names', () => {
    expect(snapshotResponderScript().match(/postMessage\(/g)).toHaveLength(1);
    expect(snapshotResponderScript()).toContain("window.parent.postMessage({ type: ");
  });
});

// A tiny DOM: enough for `drawPicture` to walk a tree, write styles and serialise it.
class FakeNode {
  nodeType = 1;
  tagName = 'DIV';
  attrs = new Map<string, string>();
  childNodes: FakeNode[] = [];
  data = '';
  ownerDocument: unknown = null;
  constructor(tag = 'DIV') {
    this.tagName = tag;
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  appendChild(c: FakeNode) {
    this.childNodes.push(c);
    return c;
  }
  cloneNode() {
    const c = new (this.constructor as new (t: string) => FakeNode)(this.tagName);
    c.nodeType = this.nodeType;
    c.data = this.data;
    for (const [k, v] of this.attrs) c.attrs.set(k, v);
    return c;
  }
  set textContent(v: string) {
    this.data = v;
  }
}
class FakeHTMLElement extends FakeNode {}
class FakeIframe extends FakeHTMLElement {}
class FakeCanvas extends FakeHTMLElement {
  width = 0;
  // The card's own `<canvas>` has no size here; the one the picture is drawn on is given one.
  toDataURL() {
    return this.width ? 'data:image/png;base64,DRAWN' : 'data:image/png;base64,CANVAS';
  }
}
const el = (Type: typeof FakeNode, tag: string, attrs: Record<string, string> = {}, ...kids: FakeNode[]) => {
  const n = new Type(tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  for (const k of kids) n.appendChild(k);
  return n;
};
const text = (data: string) => Object.assign(new FakeNode('#text'), { nodeType: 3, data });
const serialise = (n: FakeNode): string =>
  n.nodeType === 3 ? n.data : `<${n.tagName.toLowerCase()}${[...n.attrs].map(([k, v]) => ` ${k}="${v}"`).join('')}>${n.childNodes.map(serialise).join('')}</${n.tagName.toLowerCase()}>`;

describe('drawPicture, run as the nested page runs it: from its source text, with only the globals a document has', () => {
  const g = globalThis as Record<string, unknown>;
  const saved: Record<string, unknown> = {};
  let svgs: string[];

  beforeEach(() => {
    svgs = [];
    const doc = {
      createElement: (tag: string) => (tag === 'canvas' ? Object.assign(new FakeCanvas('CANVAS'), { getContext: () => ({ drawImage() {} }) }) : new FakeHTMLElement(tag.toUpperCase())),
      documentElement: new FakeHTMLElement('HTML'),
      body: new FakeHTMLElement('BODY'),
    };
    const fakes: Record<string, unknown> = {
      HTMLElement: FakeHTMLElement,
      SVGElement: class {},
      HTMLInputElement: class {},
      HTMLTextAreaElement: class {},
      HTMLCanvasElement: FakeCanvas,
      HTMLIFrameElement: FakeIframe,
      Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
      document: doc,
      window: { scrollX: 3, scrollY: 40 },
      getComputedStyle: () => Object.assign(['color'], { getPropertyValue: () => 'red', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none' }),
      XMLSerializer: class {
        serializeToString = serialise;
      },
      Image: class {
        onload?: () => void;
        decode = () => Promise.resolve();
        set src(v: string) {
          svgs.push(decodeURIComponent(v.slice(v.indexOf(',') + 1)));
          queueMicrotask(() => this.onload?.());
        }
      },
      requestAnimationFrame: (f: () => void) => f(),
    };
    for (const [k, v] of Object.entries(fakes)) {
      saved[k] = g[k];
      g[k] = v;
    }
    (doc.documentElement as FakeNode).ownerDocument = doc;
    (doc.body as FakeNode).ownerDocument = doc;
  });
  afterEach(() => {
    for (const k of Object.keys(saved)) g[k] = saved[k];
  });

  // The source text the page runs, evaluated where no name of this module exists.
  const fromSource = (): typeof drawPicture => new Function(`return (${drawPicture.toString()})`)() as typeof drawPicture;

  test('draws a card: the element, its text, an iframe with an answer as an image and one without as it was', async () => {
    const answered = el(FakeIframe, 'IFRAME', { title: 'a' });
    const silent = el(FakeIframe, 'IFRAME', { title: 'b' });
    const root = el(FakeHTMLElement, 'DIV', { id: 'root' }, text('hello'), answered, silent, el(FakeCanvas, 'CANVAS'), el(FakeHTMLElement, 'SCRIPT'));
    const out = await fromSource()(root as unknown as Element, 300, 200, 1, 1000, { pictures: new Map([[answered as unknown as Element, png(300, 200)]]) });
    expect(out).toBe('data:image/png;base64,DRAWN');
    const svg = svgs[0] as string;
    expect(svg).toContain('<foreignObject x="0" y="0" width="300" height="200">');
    expect(svg).toContain('hello');
    expect(svg).toContain(`<img src="${png(300, 200)}"`);
    expect(svg).toContain('object-fit:fill');
    expect(svg).toContain('<iframe title="b"');
    expect(svg).not.toContain('title="a"');
    expect(svg).toContain('<img src="data:image/png;base64,CANVAS"');
    expect(svg).not.toContain('<script');
  });

  test('draws a page as a viewport: its background, its body, moved by how far it is scrolled', async () => {
    const d = g.document as { documentElement: FakeNode; body: FakeNode };
    d.body.appendChild(text('page text'));
    g.getComputedStyle = (e: unknown) =>
      Object.assign([], { getPropertyValue: () => '', backgroundColor: e === d.documentElement ? 'rgb(1, 2, 3)' : 'rgba(0, 0, 0, 0)', backgroundImage: 'none', backgroundRepeat: 'repeat', backgroundPosition: '0% 0%', backgroundSize: 'auto' });
    const out = await fromSource()(d.documentElement as unknown as Element, 300, 200, 2, 1000, { page: true });
    expect(out).toBe('data:image/png;base64,DRAWN');
    const svg = svgs[0] as string;
    expect(svg).toContain('width:300px;height:200px;background-color:rgb(1, 2, 3)');
    expect(svg).toContain('left:-3px;top:-40px');
    expect(svg).toContain('page text');
  });

  test('a page with no background of its own is drawn on white, as an iframe sits on its card', async () => {
    const d = g.document as { documentElement: FakeNode };
    await fromSource()(d.documentElement as unknown as Element, 50, 50, 1, 1000, { page: true });
    expect(svgs[0]).toContain('background-color:#fff');
  });

  test('a picture over the allowance is not returned', async () => {
    const d = g.document as { documentElement: FakeNode };
    expect(await fromSource()(d.documentElement as unknown as Element, 50, 50, 2, 5)).toBeNull();
  });

  test('a page that cannot be drawn gives null, never a throw', async () => {
    g.XMLSerializer = class {
      serializeToString() {
        throw new Error('no');
      }
    };
    const d = g.document as { documentElement: FakeNode };
    expect(await fromSource()(d.documentElement as unknown as Element, 50, 50, 1, 1000)).toBeNull();
  });
});

describe('askNestedPages: whose word the frame takes', () => {
  type Listener = (e: { source: unknown; data: unknown }) => void;
  const g = globalThis as Record<string, unknown>;
  let listeners: Listener[];
  let saved: unknown;
  beforeEach(() => {
    listeners = [];
    saved = g.window;
    g.window = {
      addEventListener: (_: string, f: Listener) => void listeners.push(f),
      removeEventListener: (_: string, f: Listener) => void (listeners = listeners.filter((l) => l !== f)),
    };
  });
  afterEach(() => {
    g.window = saved;
  });

  const nested = (w = 300, h = 180) => {
    const sent: { data: Record<string, unknown>; target: string }[] = [];
    const win = { postMessage: (data: Record<string, unknown>, target: string) => void sent.push({ data, target }) };
    return { frame: { contentWindow: win, clientWidth: w, clientHeight: h }, win, sent };
  };
  const rootOf = (...frames: unknown[]) => ({ querySelectorAll: () => frames }) as unknown as Element;
  const say = (source: unknown, data: unknown) => {
    for (const l of [...listeners]) l({ source, data });
  };
  const reply = (id: unknown, p: unknown) => ({ type: NESTED_SNAPSHOT, id, png: p });

  test('asks each nested page for a picture of the size of its box, and takes its answer', async () => {
    const a = nested(300, 180);
    const done = askNestedPages(rootOf(a.frame), 2, 500);
    expect(a.sent).toHaveLength(1);
    expect(a.sent[0]?.target).toBe('*');
    const ask = a.sent[0]?.data as { type: string; id: string; w: number; h: number; scale: number };
    expect(ask).toMatchObject({ type: NESTED_SNAPSHOT_REQUEST, w: 300, h: 180, scale: 2 });
    say(a.win, reply(ask.id, png(600, 360)));
    const pictures = await done;
    expect(pictures.get(a.frame as unknown as Element)).toBe(png(600, 360));
    expect(listeners).toHaveLength(0); // done as soon as everyone answered, and listening stops
  });

  test('an answer from any other window, or for any other id, is not taken', async () => {
    const a = nested();
    const b = nested();
    const done = askNestedPages(rootOf(a.frame), 2, 40);
    const ask = a.sent[0]?.data as { id: string };
    say(b.win, reply(ask.id, png(10, 10)));
    say(window, reply(ask.id, png(10, 10)));
    say(a.win, reply('another', png(10, 10)));
    say(a.win, reply(ask.id, 'data:image/svg+xml;base64,PHN2Zz4='));
    say(a.win, reply(ask.id, png(9_000, 9_000)));
    say(a.win, { type: 'cedarpad:set-data', patch: {} });
    expect((await done).size).toBe(0);
    expect(listeners).toHaveLength(0);
  });

  test('a page that never answers leaves nothing, at the deadline, and the others still count', async () => {
    const quiet = nested();
    const talks = nested();
    const done = askNestedPages(rootOf(quiet.frame, talks.frame), 1, 60);
    say(talks.win, reply((talks.sent[0]?.data as { id: string }).id, png(100, 100)));
    const started = Date.now();
    const pictures = await done;
    expect(Date.now() - started).toBeLessThan(500);
    expect(pictures.has(talks.frame as unknown as Element)).toBe(true);
    expect(pictures.has(quiet.frame as unknown as Element)).toBe(false);
  });

  test('a page answers once: the second answer for the same ask changes nothing', async () => {
    const a = nested();
    const done = askNestedPages(rootOf(a.frame), 1, 500);
    const id = (a.sent[0]?.data as { id: string }).id;
    say(a.win, reply(id, png(10, 10)));
    say(a.win, reply(id, png(20, 20)));
    expect((await done).get(a.frame as unknown as Element)).toBe(png(10, 10));
  });

  test('does not ask what has no window or no size, and asks no more than the limit', async () => {
    const none = { contentWindow: null, clientWidth: 100, clientHeight: 100 };
    const flat = nested(0, 100);
    expect((await askNestedPages(rootOf(none, flat.frame), 1, 20)).size).toBe(0);
    expect(flat.sent).toHaveLength(0);
    const many = Array.from({ length: MAX_NESTED_PAGES + 3 }, () => nested());
    const done = askNestedPages(rootOf(...many.map((m) => m.frame)), 1, 20);
    expect(many.filter((m) => m.sent.length === 1)).toHaveLength(MAX_NESTED_PAGES);
    await done;
  });

  test('asks for no more than the page may be given: a box wider than the limit is asked at the limit', async () => {
    const wide = nested(9_000, 9_000);
    const done = askNestedPages(rootOf(wide.frame), 2, 20);
    expect(wide.sent[0]?.data).toMatchObject({ w: 4_000, h: 4_000 });
    await done;
  });
});
