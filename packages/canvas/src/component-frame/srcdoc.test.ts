// The frame's document: what makes it a sandbox in the first place, and the few ways text could
// break out of the inline scripts it is built from.

import { describe, expect, test } from 'bun:test';

import { FRAME_CSP, FRAME_RUNTIME_PATH, FRAME_SANDBOX, frameSrcdoc, inlineScript, THEME_TOKENS, themeCss } from './srcdoc';

describe('the sandbox', () => {
  test('lets scripts run, and never gives the frame the page\'s origin', () => {
    expect(FRAME_SANDBOX.split(' ')).toEqual(['allow-scripts']);
    // Each of these would hand a card something the whole design takes away.
    for (const flag of ['allow-same-origin', 'allow-top-navigation', 'allow-modals', 'allow-downloads', 'allow-popups-to-escape-sandbox', 'allow-popups', 'allow-forms']) {
      expect(FRAME_SANDBOX).not.toContain(flag);
    }
  });
});

// A card holds its own data and the sources it was given; a request to an address of its own
// choosing is how they would leave. The policy opens only what the frame itself needs.
describe('the policy', () => {
  const directives = Object.fromEntries(FRAME_CSP.split('; ').map((d) => [d.split(' ')[0], d.split(' ').slice(1)]));

  test('denies everything by default, and forms and a rebased base', () => {
    expect(directives['default-src']).toEqual(["'none'"]);
    expect(directives['form-action']).toEqual(["'none'"]);
    expect(directives['base-uri']).toEqual(["'none'"]);
  });

  test('opens only the sources the frame\'s own machinery needs, and none that names a host', () => {
    expect(Object.keys(directives).sort()).toEqual(['base-uri', 'default-src', 'font-src', 'form-action', 'img-src', 'script-src', 'style-src']);
    expect(directives['script-src']).toEqual(["'unsafe-inline'", "'unsafe-eval'", 'blob:']);
    expect(directives['style-src']).toEqual(["'unsafe-inline'"]);
    expect(directives['img-src']).toEqual(['data:', 'blob:']);
    expect(directives['font-src']).toEqual(['data:']);
    // No connect-src at all (so fetch, XHR, sockets and beacons fall to 'none'), and nothing anywhere
    // that is a scheme or a host a card could send to.
    expect(FRAME_CSP).not.toMatch(/connect-src|https?:|wss?:|\*/);
  });

  test('is the first thing the document parses, before any script, and DNS prefetch is off', () => {
    const doc = frameSrcdoc({ esmsSource: '', theme: '' });
    const meta = doc.indexOf('http-equiv="Content-Security-Policy"');
    expect(meta).toBeGreaterThan(-1);
    expect(meta).toBeLessThan(doc.indexOf('<script>'));
    expect(meta).toBeLessThan(doc.indexOf('<style>'));
    expect(doc).toContain(`content="${FRAME_CSP}"`);
    expect(doc).toContain('http-equiv="x-dns-prefetch-control" content="off"');
    // It names no quote that would end its own attribute.
    expect(FRAME_CSP).not.toContain('"');
  });
});

describe('the document', () => {
  const doc = frameSrcdoc({ esmsSource: '/* esms */ window.importShim = () => {};', theme: ':root{--surface:#111}' });

  test('starts the card\'s runtime through the page, and asks the page for every module', () => {
    expect(doc).toContain(FRAME_RUNTIME_PATH);
    expect(doc).toContain('shimMode');
    expect(doc).toContain('cedarpad:fetch-module');
  });

  test('has an in-memory localStorage, because a sandboxed document has none', () => {
    expect(doc).toContain("['localStorage', 'sessionStorage']");
  });

  test('carries no page content: no session, no token, no URL of the page', () => {
    expect(doc).not.toMatch(/cookie|authorization|bearer|csrf/i);
  });

  test('stands in for the two dev-only vite modules so a component needs no HMR connection', () => {
    expect(doc).toContain('/@vite/client');
    expect(doc).toContain('/@react-refresh');
  });
});

describe('text inside an inline script', () => {
  test('a closing script tag or a comment opener in a library cannot end the element', () => {
    const out = inlineScript('a = "</script><script>alert(1)</script>"; b = "<!--"; c = "</SCRIPT >"');
    expect(out).not.toMatch(/<\/script/i);
    expect(out).not.toContain('<!--');
    expect(out).toContain('<\\/script');
  });

  test('a library that contains one still produces exactly the document\'s own script elements', () => {
    const doc = frameSrcdoc({ esmsSource: 'x = "</script><img src=x onerror=alert(1)>"', theme: '' });
    expect(doc.match(/<script>/g)?.length).toBe(3);
    expect(doc.match(/<\/script>/g)?.length).toBe(3);
  });
});

describe('the theme', () => {
  test('writes the tokens the page has, and only those', () => {
    const css = themeCss((t) => (t === '--surface' ? ' #101114 ' : t === '--text' ? '#eee' : ''));
    expect(css).toContain('--surface:#101114;');
    expect(css).toContain('--text:#eee;');
    expect(css).not.toContain('--muted');
  });

  test('a token value that could end the rule or the style element is dropped', () => {
    const css = themeCss((t) => (t === '--surface' ? '#fff;}</style><script>alert(1)</script>' : t === '--text' ? 'red}' : '#abc'));
    expect(css).not.toContain('<');
    expect(css).not.toContain('alert');
    expect(css).not.toContain('--surface');
    expect(css).not.toContain('--text:');
    expect(css).toContain('--muted:#abc;');
  });

  test('names the tokens the pad\'s own cards read', () => {
    for (const token of ['surface', 'text', 'muted', 'line', 'accent', 'danger']) expect(THEME_TOKENS).toContain(token as never);
  });
});
