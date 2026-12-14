// The module allowlist (`component-module-paths.ts`): what a Component's frame is answered, and
// what the guest gate lets a guest's browser read. Pure, so these are literal paths. The last
// describe walks the real source tree so the list cannot rot: a platform component that starts
// importing a pad file the list does not name fails HERE, not in a member's browser.

import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';

import { componentUrls } from '../src/component-loader';
import { CORE_MODULES, cleanModulePath, componentModuleTier, guestMayFetchModule } from './component-module-paths';

const CV = 'cv_0f9c7a52';
const OTHER = 'cv_ffffffff';
const tier = (path: string, canvas = CV) => {
  const [p = '', q = ''] = path.split('?');
  return componentModuleTier(p, q ? `?${q}` : '', canvas);
};

describe('componentModuleTier', () => {
  test('this canvas\'s own folder: components and their data files', () => {
    expect(tier(`/src/canvas-${CV}/components/Card.tsx?r=3&n=1`)).toBe('own');
    expect(tier(`/src/canvas-${CV}/components/Sales.json`)).toBe('own');
    expect(tier(`/src/canvas-${CV}/components/rows.csv`)).toBe('own');
    expect(tier('/src/canvas-default/components/Card.tsx', 'default')).toBe('own');
  });

  test('another canvas\'s folder is never answered, whatever else the request says', () => {
    expect(tier(`/src/canvas-${OTHER}/components/Card.tsx`)).toBeNull();
    expect(tier(`/src/canvas-${OTHER}/components/Card.tsx?c=${CV}`)).toBeNull();
    expect(tier('/src/canvas-default/components/Card.tsx')).toBeNull();
    // A folder is flat: no sub-paths, no other extensions.
    expect(tier(`/src/canvas-${CV}/components/sub/Card.tsx`)).toBeNull();
    expect(tier(`/src/canvas-${CV}/components/Card.ts`)).toBeNull();
    expect(tier(`/src/canvas-${CV}/other/Card.tsx`)).toBeNull();
    expect(tier(`/src/canvas-${CV}/server.ts`)).toBeNull();
  });

  test('the shared library, named for the canvas asking (or for none)', () => {
    expect(tier(`/shared/components/Roadmap.tsx?r=1&n=2&c=${CV}`)).toBe('shared');
    expect(tier('/shared/components/Roadmap.tsx?r=1')).toBe('shared');
    expect(tier(`/shared/components/Roadmap.tsx?c=${OTHER}`)).toBeNull();
    expect(tier(`/shared/components/Roadmap.tsx?c=${CV}&c=${OTHER}`)).toBeNull();
    expect(tier('/shared/components/nested/Roadmap.tsx')).toBeNull();
  });

  test('the platform tier, vite dependencies and the core files', () => {
    expect(tier('/src/canvas-components/ChartCard.tsx?r=0&n=3')).toBe('platform');
    expect(tier('/node_modules/.vite/deps/react.js?v=abc123')).toBe('deps');
    expect(tier('/node_modules/.vite/deps/chunk-ABC_1.js')).toBe('deps');
    expect(tier('/src/component-frame/frame-runtime.tsx')).toBe('core');
    expect(tier('/src/component-loader.ts')).toBe('core');
    expect(tier('/shared/bridge-wire.ts')).toBe('core');
  });

  test('everything else is refused: pad files a card has no use for, the server, the root', () => {
    for (const path of [
      '/src/App.tsx',
      '/src/identity.ts',
      '/src/ComponentShape.tsx',
      '/shared/dock-messages.ts',
      '/server/bridge.ts',
      '/worker/index.ts',
      '/package.json',
      '/.env',
      '/vite.config.ts',
      '/@fs/etc/passwd',
      '/@id/x',
      '/api/canvases',
      '/node_modules/react/index.js',
      '/node_modules/.vite/deps/../../../.env',
      '/',
    ]) {
      expect(tier(path)).toBeNull();
    }
  });

  test('a path spelled another way is not the path it looks like', () => {
    for (const path of [
      `/src/canvas-%63v_0f9c7a52/components/Card.tsx`, // an escape: the container decodes what the edge does not
      `/src/canvas-${CV}/components/%2e%2e/Card.tsx`,
      `/src/canvas-${CV}/components/../components/Card.tsx`,
      `/src/canvas-${CV}//components/Card.tsx`,
      `/src/canvas-${CV}\\components\\Card.tsx`,
      `/src/canvas-${CV}/components/Card.tsx\u0000.png`,
      `/src/canvas-${CV}/components/Card.tsx `,
      `/src/canvas-${CV}/components/Card.tsx\n`,
      `/@fs/app/src/canvas-${CV}/components/Card.tsx`,
      `/./src/canvas-${CV}/components/Card.tsx`,
    ]) {
      expect(componentModuleTier(path, '', CV)).toBeNull();
    }
    expect(cleanModulePath('/a/b')).toBe('/a/b');
    expect(cleanModulePath(`/${'a'.repeat(1100)}`)).toBeNull();
    expect(cleanModulePath('relative')).toBeNull();
  });

  test('a canvas id that is not a canvas id matches nothing', () => {
    expect(componentModuleTier('/src/canvas-../components/Card.tsx', '', '..')).toBeNull();
    expect(componentModuleTier('/src/canvas-a.b/components/Card.tsx', '', 'a.b')).toBeNull();
    expect(componentModuleTier('/src/canvas-x/components/Card.tsx', '', '')).toBeNull();
  });
});

describe('guestMayFetchModule: the same list, for a guest\'s browser', () => {
  const may = (path: string, canvas = CV) => {
    const [p = '', q = ''] = path.split('?');
    return guestMayFetchModule(p, q ? `?${q}` : '', canvas);
  };

  test('allows what a Component of the guest\'s own canvas needs', () => {
    expect(may(`/src/canvas-${CV}/components/Card.tsx`)).toBe(true);
    expect(may(`/shared/components/Roadmap.tsx?c=${CV}`)).toBe(true);
    expect(may('/src/canvas-components/ChartCard.tsx')).toBe(true);
    expect(may('/node_modules/.vite/deps/react.js')).toBe(true);
  });

  test('allows the pad\'s own modules (the guest\'s browser runs the pad)', () => {
    for (const path of ['/src/main.tsx', '/src/App.tsx', '/src/canvas-sync.ts', '/src/canvas-ops.ts', '/shared/dock-messages.ts', '/@vite/client', '/@react-refresh', '/node_modules/.vite/deps/tldraw.js']) {
      expect(may(path)).toBe(true);
    }
  });

  test('refuses another canvas\'s source in every spelling the dev server reads', () => {
    for (const path of [
      `/src/canvas-${OTHER}/components/Card.tsx`,
      `/src/canvas-${OTHER}/components/Card`,
      `/src/canvas-${OTHER}/components/Card.tsx?import&t=1`,
      `/SRC/CANVAS-${OTHER}/components/Card.tsx`,
      `/src/canvas-%63v_ffffffff/components/Card.tsx`,
      `/src/canvas-${CV}/../canvas-${OTHER}/components/Card.tsx`,
      `/@fs/app/packages/canvas/src/canvas-${OTHER}/components/Card.tsx`,
      `/@fs//app/packages/canvas/src/canvas-${OTHER}/components/Card.tsx`,
      `/src/canvas-default/components/Card.tsx`,
      `/shared/components/Roadmap.tsx?c=${OTHER}`,
    ]) {
      expect(may(path)).toBe(false);
    }
  });

  test('refuses what /@fs/ serves that is not a package: the server, the env, other code', () => {
    for (const path of ['/@fs/etc/passwd', '/@fs/app/packages/canvas/server/bridge.ts', '/@fs/app/.env', '/@fs/app/packages/canvas/worker/index.ts']) {
      expect(may(path)).toBe(false);
    }
    expect(may('/@fs/app/node_modules/.vite/deps/react.js')).toBe(true);
    expect(may('/@fs/app/node_modules/mermaid/dist/mermaid.js')).toBe(true);
  });
});

// --- the list against the source tree -----------------------------------------------

const ROOT = resolve(import.meta.dir, '..');
const EXTENSIONS = ['', '.ts', '.tsx', '.json'];

/** A relative import's URL path as the dev server would serve it, or null if it resolves to no
 *  file (a code sample inside a string, for example). */
function resolveImport(fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  for (const ext of EXTENSIONS) {
    const file = `${base}${ext}`;
    if (existsSync(file) && !existsSync(`${file}/`)) {
      const rel = file.slice(ROOT.length);
      return rel.startsWith('/') ? rel : `/${rel}`;
    }
  }
  return null;
}

const relativeImports = (file: string): string[] => {
  const text = readFileSync(file, 'utf8');
  const out: string[] = [];
  // Only a statement at the start of a line: `import { x } from './y'` and `import './y'`,
  // and a dynamic `import('./y')`. A code sample in a template string is indented or quoted.
  for (const m of text.matchAll(/^(?:import|export)\b[^'"\n]*?(?:from\s*)?['"](\.[^'"]*)['"]/gm)) out.push(m[1] as string);
  for (const m of text.matchAll(/\bimport\(\s*['"](\.[^'"]*)['"]\s*\)/g)) out.push(m[1] as string);
  return out;
};

describe('the list against the source tree', () => {
  const platformDir = join(ROOT, 'src/canvas-components');
  const platformFiles = readdirSync(platformDir)
    .filter((f) => f.endsWith('.tsx') && !f.includes('.test.'))
    .map((f) => join(platformDir, f));

  test('there are platform components to walk (the test is not vacuous)', () => {
    expect(platformFiles.length).toBeGreaterThan(10);
    // ...and the import reader sees a known import, and resolves it to the file vite serves.
    const chart = join(platformDir, 'ChartCard.tsx');
    expect(relativeImports(chart)).toContain('../chart-fit');
    expect(resolveImport(chart, '../chart-fit')).toBe('/src/chart-fit.ts');
  });

  test('a pad file that is not on the list would be caught (the walk can fail)', () => {
    expect(componentModuleTier(resolveImport(join(platformDir, 'ChartCard.tsx'), '../identity') ?? '', '', CV)).toBeNull();
  });

  test('every pad file a platform component imports is on the list', () => {
    const outside: string[] = [];
    for (const file of platformFiles) {
      for (const spec of relativeImports(file)) {
        const url = resolveImport(file, spec);
        if (url && !componentModuleTier(url, '', CV)) outside.push(`${file.slice(ROOT.length)} imports ${spec} (${url})`);
      }
    }
    expect(outside).toEqual([]);
  });

  test('every core file exists, and every pad file a core file imports is on the list too', () => {
    const outside: string[] = [];
    for (const path of CORE_MODULES) {
      const file = join(ROOT, path);
      expect(existsSync(file)).toBe(true);
      for (const spec of relativeImports(file)) {
        const url = resolveImport(file, spec);
        if (url && !componentModuleTier(url, '', CV)) outside.push(`${path} imports ${spec} (${url})`);
      }
    }
    expect(outside).toEqual([]);
  });

  test('every URL the loader builds for a component is one the list answers', () => {
    for (const url of componentUrls('Card', 4, 1, 2, CV)) {
      const q = url.indexOf('?');
      expect(componentModuleTier(url.slice(0, q), url.slice(q), CV)).not.toBeNull();
    }
    for (const url of componentUrls('Card', 0, 1, 2, 'default')) {
      const q = url.indexOf('?');
      expect(componentModuleTier(url.slice(0, q), url.slice(q), 'default')).not.toBeNull();
    }
  });

  test('the frame\'s first module is a core file', () => {
    expect(componentModuleTier('/src/component-frame/frame-runtime.tsx', '', CV)).toBe('core');
    expect(posix.basename('/src/component-frame/frame-runtime.tsx')).toBe('frame-runtime.tsx');
  });
});
