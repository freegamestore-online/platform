/** Browser preview source rules. No credentials or package scripts are executed. */
export function normalizePath(path) {
  const parts = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) throw new Error('Import leaves the workspace.');
      parts.pop();
    } else parts.push(part);
  }
  return parts.join('/');
}

export function resolveLocal(files, importer, request) {
  const path = normalizePath(
    request.startsWith('/')
      ? `${importer.startsWith('web/') ? 'web/' : ''}${request}`
      : `${importer.slice(0, importer.lastIndexOf('/') + 1)}${request}`,
  );
  for (const candidate of [
    path,
    ...[
      '.tsx',
      '.ts',
      '.jsx',
      '.js',
      '.json',
      '.css',
      '/index.tsx',
      '/index.ts',
      '/index.jsx',
      '/index.js',
    ].map((ext) => path + ext),
  ]) {
    if (Object.hasOwn(files, candidate)) return candidate;
  }
  throw new Error(`Cannot find ${request} imported by ${importer || 'index.html'}.`);
}

export function packageName(specifier) {
  return specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2).join('/')
    : specifier.split('/')[0];
}

/**
 * Starters the isolated preview cannot run yet. Reported up front as a limitation
 * instead of compiling, loading and then showing Ready over a blank or broken frame
 * (platform#556). Evidence is the all-engine runner diagnosis of 2026-12-12; the CSP
 * is not loosened to make these pass.
 */
export function previewLimitation(files, dependencies) {
  if (dependencies['pixi.js']) {
    // Pixi's default build compiles shaders with eval, which the preview CSP forbids.
    const csp = Object.values(files).some(
      (text) => typeof text === 'string' && text.includes('pixi.js/unsafe-eval'),
    );
    if (!csp)
      return 'This Pixi game needs eval for its renderer, which the isolated preview does not allow, so it cannot be previewed yet. Open the published game to play it.';
  }
  if (Object.keys(dependencies).some((name) => name.startsWith('@babylonjs/')))
    return 'Babylon.js games cannot be previewed yet: their module graph does not load in the isolated preview (createUniformBuffer fails). Open the published game to play it.';
  return null;
}

export function readProject(files) {
  const htmlPath = files['web/index.html'] !== undefined ? 'web/index.html' : 'index.html';
  const html = files[htmlPath];
  if (typeof html !== 'string')
    throw new Error('This preview needs an index.html and a browser JavaScript entry.');
  const entries = [
    ...html.matchAll(
      /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["'][^>]*>|<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*\btype=["']module["'][^>]*>/gi,
    ),
  ];
  if (entries.length !== 1)
    throw new Error(
      'This preview supports one module entry in index.html. Use the live app for other build configurations.',
    );
  const request = entries[0][1] || entries[0][2];
  const root = htmlPath === 'index.html' ? '' : 'web/';
  const entry = request.startsWith('/')
    ? normalizePath(root + request)
    : normalizePath(root + request);
  if (!Object.hasOwn(files, entry))
    throw new Error(`The entry ${entry} is missing from the workspace.`);
  let dependencies = {};
  for (const path of ['package.json', ...(root ? ['web/package.json'] : [])]) {
    if (!files[path]) continue;
    let pkg;
    try {
      pkg = JSON.parse(files[path]);
    } catch {
      throw new Error(`${path} is not valid JSON.`);
    }
    dependencies = { ...dependencies, ...pkg.devDependencies, ...pkg.dependencies };
  }
  if (!dependencies.react || !dependencies['react-dom'])
    throw new Error(
      'This browser preview currently supports React apps. Use the live app for other frameworks.',
    );
  const limitation = previewLimitation(files, dependencies);
  if (limitation) throw new Error(limitation);
  return { html, entry, dependencies, root };
}

function cssImportTokens(css) {
  return [
    ...css.matchAll(
      /\/\*[\s\S]*?\*\/|@import\s+(?:url\(\s*)?["']([^"']+)["']\s*\)?([^;]*);|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,
    ),
  ].filter((match) => match[1]);
}

export function previewCss(css) {
  // The browser compiler observes rendered SDK components, replacing disk scanning.
  const unsupported = cssImportTokens(css)
    .map((m) => m[1])
    .filter((path) => path !== 'tailwindcss' && !/^https:\/\//.test(path));
  if (unsupported.length)
    throw new Error(`CSS imports need the production build: ${unsupported.join(', ')}.`);
  return css.replace(/@import\s+["']tailwindcss["'];?/g, '').replace(/@source\s+[^;]+;/g, '');
}

/** Resolve CSS before execution so browser URLs never point at the runtime host. */
export function resolveStylesheet(files, path, assetUrl, stack = []) {
  if (stack.includes(path)) return ''; // Browsers ignore circular CSS imports.
  let css = files[path];
  if (typeof css !== 'string') throw new Error(`Missing stylesheet: ${path}`);
  css = css.replace(
    /\/\*[\s\S]*?\*\/|@import\s+(?:url\(\s*)?["']([^"']+)["']\s*\)?([^;]*);|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,
    (statement, request, conditions) => {
      if (!request || request === 'tailwindcss' || /^https:\/\//.test(request)) return statement;
      if (!request.startsWith('.') && !request.startsWith('/'))
        throw new Error(`CSS import ${request} in ${path} needs the production build.`);
      if (conditions.trim())
        throw new Error(`Conditional CSS import ${request} in ${path} needs the production build.`);
      let imported;
      try {
        imported = resolveLocal(files, path, request);
      } catch (error) {
        const root = path.startsWith('web/') ? 'web/' : '';
        imported = request.startsWith('/')
          ? publicAsset(files, root, request, 'https://preview.invalid/')?.path
          : null;
        if (!imported) throw error;
      }
      return resolveStylesheet(files, imported, assetUrl, [...stack, path]);
    },
  );
  css = previewCss(css);
  return css.replace(
    /\/\*[\s\S]*?\*\/|url\(\s*(?:["']([^"']*)["']|([^\s)]*))\s*\)/g,
    (expression, quoted, bare) => {
      const request = quoted ?? bare;
      if (!request || /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(request)) return expression;
      const [file] = request.split(/[?#]/);
      const root = path.startsWith('web/') ? 'web/' : '';
      const asset = file.startsWith('/')
        ? normalizePath(`${root}public/${file}`)
        : normalizePath(`${path.slice(0, path.lastIndexOf('/') + 1)}${file}`);
      if (!Object.hasOwn(files, asset))
        throw new Error(`Cannot find asset ${request} referenced by ${path}.`);
      const hash = request.includes('#') ? request.slice(request.indexOf('#')) : '';
      return `url("${assetUrl(asset)}${hash}")`;
    },
  );
}

/** Match only actual public files, leaving application navigation URLs intact. */
export function publicAsset(files, root, value, base) {
  const url = new URL(value, base);
  if (url.origin !== new URL(base).origin) return null;
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  const path = normalizePath(`${root}public/${pathname}`);
  return path.startsWith(`${root}public/`) && Object.hasOwn(files, path)
    ? { path, hash: url.hash }
    : null;
}

/** Reject a missing public package entry before a blob import hides its cause. */
export function assertPackageExport(specifier, pkg, importer) {
  if (!Object.hasOwn(pkg, 'exports')) return; // Legacy packages may resolve file paths.
  const name = packageName(specifier);
  const key = specifier === name ? '.' : `.${specifier.slice(name.length)}`;
  let target;
  const exports = pkg.exports;
  if (
    exports &&
    typeof exports === 'object' &&
    !Array.isArray(exports) &&
    Object.keys(exports).some((entry) => entry.startsWith('.'))
  ) {
    if (Object.hasOwn(exports, key)) target = exports[key];
    else {
      const pattern = Object.keys(exports)
        .filter((entry) => {
          const star = entry.indexOf('*');
          return (
            star >= 0 &&
            key.startsWith(entry.slice(0, star)) &&
            key.endsWith(entry.slice(star + 1)) &&
            key.length >= entry.length - 1
          );
        })
        .sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)[0];
      if (pattern) target = exports[pattern];
    }
  } else if (key === '.') target = exports;
  if (target !== undefined && target !== null) return;
  throw new Error(
    `Dependency ${specifier} is not exported by ${name}@${pkg.version}. Imported by ${importer || 'the game entry'}. Update the import or use a package version that exports ${key}.`,
  );
}

/** Resolve CSS exports to the actual published file, rather than assuming an npm subpath exists on disk. */
export function packageStylesheetPath(specifier, pkg) {
  const name = packageName(specifier);
  const subpath = specifier.slice(name.length);
  const key = `.${subpath}`;
  assertPackageExport(specifier, pkg, 'a project stylesheet');
  let target = pkg.exports && typeof pkg.exports === 'object' ? pkg.exports[key] : undefined;
  if (target && typeof target === 'object' && !Array.isArray(target))
    target = target.browser ?? target.import ?? target.default;
  if (target === undefined) target = subpath;
  if (
    typeof target !== 'string' ||
    !/^(?:\.\/|\/)?[A-Za-z0-9_./-]+\.css$/.test(target) ||
    target.split('/').includes('..')
  )
    throw new Error(
      `Unsupported CSS export ${specifier}. Use the published game for this stylesheet.`,
    );
  return target.replace(/^\.?\//, '');
}

/** Expand actual package imports, skipping CSS comments and quoted example text. */
export async function expandPackageStylesheet(css, resolveImport, stack = []) {
  const imports = cssImportTokens(css);
  // Right-to-left replacements preserve every original match's source offset.
  for (const item of imports.reverse()) {
    const request = item[1];
    if (item[2].trim())
      throw new Error(
        `Conditional package stylesheet import ${request} needs the production build.`,
      );
    if (
      request === 'tailwindcss' ||
      request.startsWith('.') ||
      request.startsWith('/') ||
      /^https:/.test(request)
    )
      continue;
    const { url, source } = await resolveImport(request);
    if (stack.includes(url)) throw new Error(`Circular package stylesheet import: ${request}.`);
    if (stack.length >= 20)
      throw new Error('Package stylesheet nesting exceeds the browser preview limit.');
    const expanded = await expandPackageStylesheet(source, resolveImport, [...stack, url]);
    css = css.slice(0, item.index) + expanded + css.slice(item.index + item[0].length);
  }
  return css;
}

/** Tailwind browser must see an actual core import even when SDK comments contain @import examples. */
export function installPreviewCoreStyle(document) {
  if (document.getElementById('preview-tailwind-core')) return;
  const core = document.createElement('style');
  core.id = 'preview-tailwind-core';
  core.type = 'text/tailwindcss';
  core.textContent = '@import "tailwindcss";';
  document.head.prepend(core);
}

/** A CDN's compiled CSS must match the exact immutable module build, never a caller-selected host. */
export function compiledStylesheetUrl(path, name, version) {
  if (
    typeof path !== 'string' ||
    !path.startsWith(`/${name}@${version}/`) ||
    !/^\/[A-Za-z0-9@._/-]+\.mjs$/.test(path)
  )
    return null;
  if (
    path
      .slice(1)
      .split('/')
      .some((part) => !part || part === '.' || part === '..')
  )
    return null;
  return `https://esm.sh${path.slice(0, -4)}.css`;
}
