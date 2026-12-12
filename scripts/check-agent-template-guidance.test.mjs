import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { auditGuidance, catalog, guidanceDrift } from './check-agent-template-guidance.mjs';

const fixtures = new URL('../apps/console/web/e2e/fixtures/', import.meta.url);

test('documented tooling, engine APIs and files match all ten immutable canonical starters', async () => {
  const reports = await auditGuidance(fixtures.pathname);
  assert.equal(reports.length, 10);
  for (const report of reports) assert.deepEqual(report.problems, [], JSON.stringify(report));
});

test('detects actual starter drift in PWA wiring, files, engine major and strict checks', async () => {
  const source = JSON.parse(await readFile(new URL('phaser.json', fixtures), 'utf8')).files;
  const changed = { ...source };
  const pkg = JSON.parse(changed['web/package.json']);
  pkg.dependencies.phaser = '^5.0.0';
  pkg.scripts.typecheck = 'echo skipped';
  changed['web/package.json'] = JSON.stringify(pkg);
  changed['web/vite.config.ts'] = 'export default { plugins: [] };';
  changed['web/tsconfig.app.json'] = JSON.stringify({ compilerOptions: { strict: false } });
  delete changed['web/src/game.ts'];
  const problems = guidanceDrift(catalog.phaser, changed);
  assert.ok(problems.includes('missing documented file web/src/game.ts'));
  assert.ok(problems.includes('phaser no longer matches the documented engine major'));
  assert.ok(problems.includes('configured PWA support no longer matches the guidance'));
  assert.ok(problems.includes('TypeScript strict no longer matches the guidance'));
  assert.ok(problems.includes('the TypeScript invocation is missing from build/check scripts'));
});

test('does not mistake a PWA dependency without plugin configuration for offline support', async () => {
  const source = JSON.parse(await readFile(new URL('canvas.json', fixtures), 'utf8')).files;
  assert.ok(
    guidanceDrift(catalog.canvas, { ...source, 'web/vite.config.ts': '' }).includes(
      'configured PWA support no longer matches the guidance',
    ),
  );
  const example = `/* import { VitePWA } from "vite-plugin-pwa"; VitePWA({}); */\nconst example = 'VitePWA({})';`;
  assert.ok(
    guidanceDrift(catalog.canvas, { ...source, 'web/vite.config.ts': example }).includes(
      'configured PWA support no longer matches the guidance',
    ),
  );
  const aliased =
    'import { VitePWA as offline } from "vite-plugin-pwa"; export default { plugins: [offline({})] };';
  assert.deepEqual(guidanceDrift(catalog.canvas, { ...source, 'web/vite.config.ts': aliased }), []);
});
