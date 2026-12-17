import { describe, expect, it, vi } from 'vitest';

// Public ESM also runs unchanged in the isolated preview origin.
const runtimePath = '../../public/preview/files.js';
const {
  readProject,
  previewLimitation,
  resolveLocal,
  previewCss,
  packageStylesheetPath,
  expandPackageStylesheet,
  installPreviewCoreStyle,
  compiledStylesheetUrl,
} = await import(runtimePath);

describe('browser workspace source resolution', () => {
  const files = {
    'package.json': JSON.stringify({ dependencies: { '@freegamestore/games': '^0.21.22' } }),
    'web/package.json': JSON.stringify({
      dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
    }),
    'web/index.html': '<div id="root"></div><script type="module" src="/src/main.tsx"></script>',
    'web/src/main.tsx': 'import App from "./App";',
    'web/src/App.tsx': 'export default function App() {}',
    'web/src/screens/index.tsx': 'export {}',
  };
  it('keeps the actual nested starter entry and root SDK dependencies', () => {
    const project = readProject(files);
    expect(project.entry).toBe('web/src/main.tsx');
    expect(project.dependencies['@freegamestore/games']).toBe('^0.21.22');
    expect(resolveLocal(files, project.entry, './App')).toBe('web/src/App.tsx');
    expect(resolveLocal(files, project.entry, './screens')).toBe('web/src/screens/index.tsx');
  });
  it('reports unavailable entries, unsupported CSS and unresolved source imports', () => {
    expect(() =>
      readProject({
        ...files,
        'web/index.html': '<script type="module" src="/missing.tsx"></script>',
      }),
    ).toThrow('missing');
    expect(() => resolveLocal(files, 'web/src/main.tsx', '../../../secret')).toThrow(
      'leaves the workspace',
    );
    expect(() => resolveLocal(files, 'web/src/main.tsx', './Missing')).toThrow('Cannot find');
    expect(() => previewCss('@import "some-postcss-plugin";')).toThrow('production build');
  });
  it('preserves Tailwind 4 themes and CSS while replacing disk source scanning', () => {
    const result = previewCss(
      '@import "tailwindcss";\n@source "../node_modules/@freegamestore/games/dist";\n@theme { --color-paper: white; }\nbody { margin: 0; }',
    );
    expect(result).not.toContain('@source');
    expect(result).not.toContain('@import "tailwindcss"');
    expect(result).toContain('@theme');
    expect(result).toContain('body { margin: 0; }');
  });
});

// @ts-expect-error Shared public browser runtime module has no TS declarations.
import { publicAsset, resolveStylesheet } from '../../public/preview/files.js';

it('resolves local CSS imports and SVG URLs relative to each stylesheet', () => {
  const files = {
    'web/src/index.css':
      '@import "tailwindcss"; @import "./theme.css"; body{background:url("/mark.svg#logo")}',
    'web/src/theme.css': '.logo{background:url(./icons/check.svg)}',
    'web/src/icons/check.svg': '<svg />',
    'web/public/mark.svg': '<svg />',
  };
  const css = resolveStylesheet(files, 'web/src/index.css', (path: string) => `blob:${path}`);
  expect(css).toContain('.logo{background:url("blob:web/src/icons/check.svg")}');
  expect(css).toContain('body{background:url("blob:web/public/mark.svg#logo")}');
  expect(css).not.toContain('@import');
  expect(() =>
    resolveStylesheet(
      { ...files, 'web/src/theme.css': '.logo{background:url(./missing.svg)}' },
      'web/src/index.css',
      () => '',
    ),
  ).toThrow('missing.svg');
});

it('maps real public asset references without treating screen navigation as an asset', () => {
  const files = { 'web/public/logo.svg': '<svg />' };
  const base = 'https://preview-test.freegamestore.online/';
  expect(publicAsset(files, 'web/', '/logo.svg?v=2#mark', base)).toEqual({
    path: 'web/public/logo.svg',
    hash: '#mark',
  });
  expect(publicAsset(files, 'web/', '/list', base)).toBeNull();
  expect(publicAsset(files, 'web/', 'https://other.example/logo.svg', base)).toBeNull();
  expect(
    publicAsset({ 'web/src/private.svg': '<svg />' }, 'web/', '/%2e%2e%2fsrc/private.svg', base),
  ).toBeNull();
});

it('resolves root-relative CSS imports from public while retaining source imports', () => {
  const files = {
    'web/src/index.css': '@import "/theme.css"; @import "/src/other.css";',
    'web/public/theme.css': '.public { color: red; }',
    'web/src/other.css': '.source { color: blue; }',
  };
  const css = resolveStylesheet(files, 'web/src/index.css', () => '');
  expect(css).toContain('.public { color: red; }');
  expect(css).toContain('.source { color: blue; }');
});

// @ts-expect-error Shared public runtime module has no TS declarations.
import { assertPackageExport } from '../../public/preview/files.js';

it('reports an SDK subpath/version mismatch with its importing source file', () => {
  const sdk = {
    version: '0.14.36',
    exports: { '.': './dist/index.js', './ui': './dist/ui.js', './hooks': './dist/hooks.js' },
  };
  expect(() =>
    assertPackageExport('@freegamestore/games/persist', sdk, 'web/src/data/saved.ts'),
  ).toThrow('@freegamestore/games@0.14.36');
  expect(() =>
    assertPackageExport('@freegamestore/games/persist', sdk, 'web/src/data/saved.ts'),
  ).toThrow('web/src/data/saved.ts');
  expect(() =>
    assertPackageExport('@freegamestore/games/ui', sdk, 'web/src/App.tsx'),
  ).not.toThrow();
});

it('honors conditional roots and wildcard subpaths without inventing private exports', () => {
  expect(() =>
    assertPackageExport(
      'react',
      { version: '19.0.0', exports: { import: './index.js', default: './index.js' } },
      'main.tsx',
    ),
  ).not.toThrow();
  expect(() =>
    assertPackageExport(
      'react/private',
      { version: '19.0.0', exports: { import: './index.js' } },
      'main.tsx',
    ),
  ).toThrow('not exported');
  const pkg = {
    version: '1.0.0',
    exports: { './features/*': './dist/*.js', './features/private/*': null },
  };
  expect(() => assertPackageExport('example/features/public', pkg, 'main.tsx')).not.toThrow();
  expect(() => assertPackageExport('example/features/private/key', pkg, 'main.tsx')).toThrow(
    'not exported',
  );
  expect(() =>
    assertPackageExport('legacy/internal.js', { version: '1.0.0' }, 'main.tsx'),
  ).not.toThrow();
});

describe('published game stylesheets', () => {
  it('resolves SDK CSS exports to actual published disk paths', () => {
    expect(
      packageStylesheetPath('@freegamestore/games/theme.css', {
        exports: { './theme.css': './dist/theme.css' },
      }),
    ).toBe('dist/theme.css');
    expect(() =>
      packageStylesheetPath('@freegamestore/games/private.css', {
        exports: { './theme.css': './dist/theme.css' },
      }),
    ).toThrow('not exported');
    expect(() =>
      packageStylesheetPath('game/unsafe.css', { exports: { './unsafe.css': '../private.css' } }),
    ).toThrow('Unsupported CSS export');
  });
});

it('ignores SDK import documentation and string content while expanding real package CSS', async () => {
  const documentedTheme = `/* Import after @import "tailwindcss";
 * @import "@freegamestore/games/theme.css";
 */
@theme { --color-paper: white; }
.example { content: '@import "example.css";'; }`;
  const resolveImport = vi.fn(async () => ({
    url: 'https://cdn.jsdelivr.net/npm/@freegamestore/games@0.19.1/dist/theme.css',
    source: documentedTheme,
  }));
  const expanded = await expandPackageStylesheet(
    '@import "tailwindcss"; @import "@freegamestore/games/theme.css";',
    resolveImport,
  );
  expect(resolveImport).toHaveBeenCalledExactlyOnceWith('@freegamestore/games/theme.css');
  expect(expanded).toContain('@theme { --color-paper: white; }');
  expect(expanded).toContain(`content: '@import "example.css";'`);
  expect(() => resolveStylesheet({ 'index.css': expanded }, 'index.css', () => '')).not.toThrow();
});

it('still refuses actual recursive package stylesheet imports', async () => {
  await expect(
    expandPackageStylesheet('@import "loop.css";', async () => ({
      url: 'https://cdn.test/loop.css',
      source: '@import "loop.css";',
    })),
  ).rejects.toThrow('Circular package stylesheet import: loop.css');
});

it('places one real Tailwind core import ahead of SDK documentation before compiler startup', () => {
  const page = document.implementation.createHTMLDocument('Game preview');
  const project = page.createElement('style');
  project.type = 'text/tailwindcss';
  project.textContent = previewCss(`/* SDK docs: @import "@freegamestore/games/theme.css"; */
@theme { --color-paper: white; }`);
  page.head.append(project);
  // The pinned browser compiler treats any raw @import substring as proof the
  // core exists, so a commented SDK example alone suppresses its auto-injection.
  expect(project.textContent).toContain('@import');
  installPreviewCoreStyle(page);
  installPreviewCoreStyle(page);
  const styles = page.querySelectorAll('style[type="text/tailwindcss"]');
  expect(styles).toHaveLength(2);
  expect(styles[0]!.textContent).toBe('@import "tailwindcss";');
  expect(styles[1]).toBe(project);
  expect(styles[1]!.textContent).toContain('--color-paper: white');
});

it('loads extracted CSS only beside the exact immutable esm.sh module build', () => {
  const build = '/@freegamestore/games@0.19.1/X-ZHJlYWN0LWRvbUAxOS4zLjE/es2022/games.mjs';
  expect(compiledStylesheetUrl(build, '@freegamestore/games', '0.19.1')).toBe(
    'https://esm.sh/@freegamestore/games@0.19.1/X-ZHJlYWN0LWRvbUAxOS4zLjE/es2022/games.css',
  );
  for (const path of [
    null,
    'https://evil.test/styles.mjs',
    '//evil.test/styles.mjs',
    `${build}?redirect=evil`,
    build.replace('0.19.1', '0.20.3'),
    build.replace('/es2022/', '/../'),
    build.replace('/es2022/', '/%2e%2e/'),
    build.replace('/es2022/', '//'),
    build.replace('.mjs', '.js'),
  ])
    expect(compiledStylesheetUrl(path, '@freegamestore/games', '0.19.1')).toBeNull();
});

// platform#556: the ten canonical starters, from the immutable fixtures the runner uses.
describe('canonical starters in the browser preview', () => {
  const ENGINES = [
    'canvas',
    'grid',
    'phaser',
    '3d',
    'cards',
    'kaplay',
    'pixi',
    'babylon',
    'excalibur',
    'littlejs',
  ];
  const fixture = async (engine: string) =>
    (await import(`../../e2e/fixtures/${engine}.json`)).default.files as Record<string, string>;

  it.each(ENGINES.filter((e) => e !== 'pixi' && e !== 'babylon'))(
    'reads the %s starter: entry, React and engine dependencies resolve',
    async (engine) => {
      const files = await fixture(engine);
      const project = readProject(files);
      expect(project.entry).toMatch(/main\.tsx$/);
      expect(Object.hasOwn(files, project.entry)).toBe(true);
      expect(project.dependencies.react).toBeDefined();
      expect(previewLimitation(files, project.dependencies)).toBeNull();
    },
  );

  it('reports an honest, actionable limitation for the Pixi starter instead of previewing it', async () => {
    const files = await fixture('pixi');
    expect(() => readProject(files)).toThrow(/Pixi.*eval.*published game/);
  });

  it('lets a Pixi game that ships the CSP-safe build through', async () => {
    const files = await fixture('pixi');
    const safe = {
      ...files,
      'web/src/main.tsx': `import 'pixi.js/unsafe-eval';\n${files['web/src/main.tsx']}`,
    };
    expect(() => readProject(safe)).not.toThrow();
  });

  it('reports an honest, actionable limitation for the Babylon starter', async () => {
    const files = await fixture('babylon');
    expect(() => readProject(files)).toThrow(/Babylon.*cannot be previewed.*published game/);
  });

  it('does not flag games that merely mention the engines', () => {
    expect(previewLimitation({}, { react: '^19.0.0' })).toBeNull();
    expect(previewLimitation({ 'a.ts': 'pixi' }, { phaser: '^3' })).toBeNull();
  });
});
