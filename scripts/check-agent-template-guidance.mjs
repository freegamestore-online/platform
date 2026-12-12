// Read-only starter contract audit (#401). No build, mutation, AI call or secret is needed.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const run = promisify(execFile);
// Parse configuration statically; never execute template code during the audit.
const ts = createRequire(new URL('../workers/agent/package.json', import.meta.url))('typescript');
export const catalog = JSON.parse(
  await readFile(new URL('../workers/agent/src/template-guidance.json', import.meta.url), 'utf8'),
);
const toolingFiles = ['web/package.json', 'web/vite.config.ts', 'web/tsconfig.app.json'];

function major(range) {
  return typeof range === 'string' ? Number(range.match(/\d+/)?.[0]) : NaN;
}

function configuredPwa(source) {
  const parsed = ts.createSourceFile('vite.config.ts', source, ts.ScriptTarget.Latest, true);
  const names = new Set();
  for (const node of parsed.statements) {
    if (!ts.isImportDeclaration(node) || node.moduleSpecifier.text !== 'vite-plugin-pwa') continue;
    const bindings = node.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings))
      for (const entry of bindings.elements)
        if ((entry.propertyName?.text ?? entry.name.text) === 'VitePWA') names.add(entry.name.text);
  }
  let found = false;
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      names.has(node.expression.text)
    )
      found = true;
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return found;
}

/** Compare claims with actual starter files, not with another copy of the claims. */
export function guidanceDrift(entry, files, paths = Object.keys(files)) {
  const problems = [];
  for (const path of [...entry.files, ...toolingFiles])
    if (!paths.includes(path)) problems.push(`missing documented file ${path}`);
  let pkg;
  let compiler;
  try {
    pkg = JSON.parse(files['web/package.json']);
    compiler = JSON.parse(files['web/tsconfig.app.json']).compilerOptions;
  } catch {
    return [...problems, 'missing or invalid package/TypeScript configuration'];
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const [name, expected] of Object.entries({ react: 19, vite: 8, tailwindcss: 4 }))
    if (major(deps[name]) !== expected)
      problems.push(`${name} no longer matches major ${expected}`);
  if (!pkg.dependencies?.['@freegamestore/games'])
    problems.push('the game SDK dependency is missing');
  if (entry.dependency && major(deps[entry.dependency.name]) !== entry.dependency.major)
    problems.push(`${entry.dependency.name} no longer matches the documented engine major`);
  if (!/\bvite\s+build\b/.test(pkg.scripts?.build ?? ''))
    problems.push('production build no longer invokes Vite');
  if (!/\btsc\b/.test(`${pkg.scripts?.typecheck ?? ''} ${pkg.scripts?.build ?? ''}`))
    problems.push('the TypeScript invocation is missing from build/check scripts');
  for (const option of [
    'strict',
    'noUnusedLocals',
    'noUnusedParameters',
    'noUncheckedIndexedAccess',
  ])
    if (compiler?.[option] !== true)
      problems.push(`TypeScript ${option} no longer matches the guidance`);
  const vite = files['web/vite.config.ts'] ?? '';
  const pwa = !!deps['vite-plugin-pwa'] && configuredPwa(vite);
  if (pwa !== entry.pwa) problems.push('configured PWA support no longer matches the guidance');
  return problems;
}

async function gh(path) {
  const { stdout } = await run('gh', ['api', path], { maxBuffer: 2 * 1024 * 1024 });
  return JSON.parse(stdout);
}

/** Pin all blob reads to one immutable tree, even if template main changes during the audit. */
async function remoteSnapshot(entry) {
  const repo = `freegamestore-online/${entry.repository}`;
  const tree = await gh(`repos/${repo}/git/trees/main?recursive=1`);
  if (tree.truncated) throw new Error(`${repo}: truncated source tree`);
  const paths = tree.tree.filter((row) => row.type === 'blob').map((row) => row.path);
  const files = Object.fromEntries(
    await Promise.all(
      toolingFiles.map(async (path) => {
        const blob = tree.tree.find((row) => row.path === path && row.type === 'blob');
        if (!blob) return [path, ''];
        const value = await gh(`repos/${repo}/git/blobs/${blob.sha}`);
        if (value.encoding !== 'base64') throw new Error(`${repo}: unsupported source encoding`);
        return [path, Buffer.from(value.content, 'base64').toString('utf8')];
      }),
    ),
  );
  return { repository: repo, revision: tree.sha, paths, files };
}

export async function auditGuidance(fixtures) {
  const reports = await Promise.all(
    Object.entries(catalog).map(async ([key, entry]) => {
      const snapshot = fixtures
        ? JSON.parse(await readFile(resolve(fixtures, `${key}.json`), 'utf8'))
        : await remoteSnapshot(entry);
      const problems = guidanceDrift(entry, snapshot.files, snapshot.paths);
      if (
        snapshot.repository !== `freegamestore-online/${entry.repository}` ||
        !/^[a-f0-9]{40}$/.test(snapshot.revision)
      )
        problems.push('starter provenance is missing or does not match the owned template');
      return {
        engine: key,
        repository: snapshot.repository,
        revision: snapshot.revision,
        problems,
      };
    }),
  );
  return reports;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const option = process.argv.indexOf('--fixtures');
  const fixtures = option < 0 ? null : resolve(root, process.argv[option + 1] ?? '');
  const reports = await auditGuidance(fixtures);
  for (const report of reports) {
    console.log(
      `${report.engine}: ${report.repository}@${report.revision} ${report.problems.length ? 'DRIFT' : 'matches guidance'}`,
    );
    for (const problem of report.problems) console.error(`  ${problem}`);
  }
  if (reports.some((report) => report.problems.length)) process.exitCode = 1;
}
