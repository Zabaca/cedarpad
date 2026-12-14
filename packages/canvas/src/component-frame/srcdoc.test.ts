// The frame's document: what makes it a sandbox in the first place, and the few ways text could
// break out of the inline scripts it is built from.

import { describe, expect, test } from 'bun:test';

import { FRAME_RUNTIME_PATH, FRAME_SANDBOX, frameSrcdoc, inlineScript, THEME_TOKENS, themeCss } from './srcdoc';

describe('the sandbox', () => {
  test('lets scripts, forms and popups run, and never gives the frame the page\'s origin', () => {
    expect(FRAME_SANDBOX.split(' ').sort()).toEqual(['allow-forms', 'allow-popups', 'allow-scripts']);
    // Each of these would hand a card something the whole design takes away.
    for (const flag of ['allow-same-origin', 'allow-top-navigation', 'allow-modals', 'allow-downloads', 'allow-popups-to-escape-sandbox']) {
      expect(FRAME_SANDBOX).not.toContain(flag);
    }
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
