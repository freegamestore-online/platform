import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import * as compliance from '../packages/compliance/dist/index.js';
import { scanGames } from './scan-game-permissions.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'fgs-permissions-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const registryPath = join(root, 'registry.json');
  const outputPath = join(root, 'game-permissions.json');
  const clones = join(root, 'clones');
  mkdirSync(clones);
  const previous = {
    generatedAt: '2020-01-01T00:00:00.000Z',
    games: { chess: { declared: {}, detected: [] } },
  };
  writeFileSync(outputPath, `${JSON.stringify(previous, null, 2)}\n`);
  writeFileSync(registryPath, JSON.stringify({ games: [{ id: 'chess' }] }));
  const putGame = (id, source = '') => {
    const dir = join(clones, id);
    mkdirSync(join(dir, '.git'), { recursive: true });
    mkdirSync(join(dir, 'web/src'), { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ freegamestore: { permissions: {} } }),
    );
    writeFileSync(join(dir, 'web/src/main.js'), source);
  };
  putGame('chess');
  return { root, registryPath, outputPath, clones, putGame, compliance };
}

test('unchanged permissions preserve the exact file and generatedAt', async (t) => {
  const options = fixture(t);
  const before = readFileSync(options.outputPath, 'utf8');
  const result = await scanGames({ ...options, runGit: () => {} });
  assert.equal(result.changed, false);
  assert.deepEqual(result.failed, []);
  assert.equal(readFileSync(options.outputPath, 'utf8'), before);
});

test('changed permissions are written after refreshing a cached clone', async (t) => {
  const options = fixture(t);
  const calls = [];
  const result = await scanGames({
    ...options,
    runGit: (command, args) => {
      calls.push([command, ...args]);
      if (args.includes('reset'))
        options.putGame('chess', 'navigator.mediaDevices.getUserMedia({audio:true});');
    },
  });
  const dir = join(options.clones, 'chess');
  assert.deepEqual(calls, [
    ['git', '-C', dir, 'fetch', '--depth=1', 'origin', 'HEAD'],
    ['git', '-C', dir, 'reset', '--hard', 'FETCH_HEAD'],
  ]);
  assert.equal(result.changed, true);
  const data = JSON.parse(readFileSync(options.outputPath, 'utf8'));
  assert.deepEqual(data.games.chess.detected, ['microphone']);
  assert.notEqual(data.generatedAt, '2020-01-01T00:00:00.000Z');
});

test('failed refresh retains previous permissions and still scans later games', async (t) => {
  const options = fixture(t);
  writeFileSync(
    options.registryPath,
    JSON.stringify({ games: [{ id: 'chess' }, { id: 'new-game' }] }),
  );
  const result = await scanGames({
    ...options,
    runGit: (_command, args) => {
      if (args.join(' ').includes('chess')) throw new Error('offline');
      options.putGame('new-game', 'navigator.geolocation.getCurrentPosition(showPosition);');
    },
  });
  assert.deepEqual(result.skipped, ['chess']);
  assert.deepEqual(result.failed, []);
  const data = JSON.parse(readFileSync(options.outputPath, 'utf8'));
  assert.deepEqual(data.games.chess, { declared: {}, detected: [] });
  assert.deepEqual(data.games['new-game'].detected, ['location']);
});

test('a cached directory without .git is replaced by a fresh clone (#560)', async (t) => {
  const options = fixture(t);
  const dir = join(options.clones, 'chess');
  rmSync(join(dir, '.git'), { recursive: true });
  const calls = [];
  const result = await scanGames({
    ...options,
    runGit: (command, args) => {
      calls.push([command, ...args]);
      // A clone into the leftover directory would fail; the script must have removed it.
      assert.equal(existsSync(dir), false);
      options.putGame('chess', 'navigator.geolocation.getCurrentPosition(showPosition);');
    },
  });
  assert.deepEqual(result.failed, []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], 'clone');
  const data = JSON.parse(readFileSync(options.outputPath, 'utf8'));
  assert.deepEqual(data.games.chess.detected, ['location']);
});

test('a cached clone that cannot be refreshed is re-cloned once (#560)', async (t) => {
  const options = fixture(t);
  const calls = [];
  const result = await scanGames({
    ...options,
    runGit: (_command, args) => {
      calls.push(args[0] === '-C' ? args[2] : args[0]);
      if (args.includes('fetch')) throw new Error('fatal: bad object');
      if (args.includes('clone')) options.putGame('chess', '');
    },
  });
  assert.deepEqual(calls, ['fetch', 'clone']);
  assert.deepEqual(result.failed, []);
});

test('an uncloneable game is a warning with its reason, not a failure (#560)', async (t) => {
  const options = fixture(t);
  const messages = [];
  const original = console.warn;
  console.warn = (m) => messages.push(String(m));
  t.after(() => {
    console.warn = original;
  });
  const result = await scanGames({
    ...options,
    runGit: () => {
      throw new Error('fatal: repository not found');
    },
  });
  assert.deepEqual(result.skipped, ['chess']);
  assert.deepEqual(result.failed, []);
  assert.match(
    messages.join('\n'),
    /WARNING: could not scan chess \(fatal: repository not found\), skipping/,
  );
});

test('a game that was cloned but cannot be analysed is still a failure (#560)', async (t) => {
  const options = fixture(t);
  const result = await scanGames({
    ...options,
    runGit: () => {},
    compliance: {
      ...compliance,
      detectPermissions: async () => {
        throw new Error('unreadable source');
      },
    },
  });
  assert.deepEqual(result.failed, ['chess']);
  assert.deepEqual(result.skipped, []);
});

test('CLI warns and exits 0 when one game cannot be cloned, and exits 1 when every clone fails', (t) => {
  const options = fixture(t);
  const script = join(options.root, 'scripts/scan-game-permissions.mjs');
  mkdirSync(join(options.root, 'scripts'));
  copyFileSync(new URL('./scan-game-permissions.mjs', import.meta.url), script);
  const site = join(options.root, 'sites/freegamestore');
  mkdirSync(site, { recursive: true });
  writeFileSync(
    join(site, 'registry.json'),
    JSON.stringify({ games: [{ id: 'broken' }, { id: 'chess' }] }),
  );
  const moduleDir = join(options.root, 'packages/compliance/dist');
  mkdirSync(moduleDir, { recursive: true });
  writeFileSync(join(options.root, 'package.json'), '{"type":"module"}');
  writeFileSync(
    join(moduleDir, 'index.js'),
    `export * from ${JSON.stringify(new URL('../packages/compliance/dist/index.js', import.meta.url).href)};`,
  );
  const bootstrap = `
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    childProcess.execFileSync = (_command, args) => {
      if (args.includes('clone')) throw new Error('offline clone failure');
    };
    syncBuiltinESMExports();
    process.argv = [process.execPath, ${JSON.stringify(script)}, '--clones', ${JSON.stringify(options.clones)}];
    await import(${JSON.stringify(pathToFileURL(script).href)});
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', bootstrap], {
    encoding: 'utf8',
  });
  // One uncloneable game is a warning: the run still succeeds (#560).
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stderr,
    /WARNING: could not scan broken \(.*offline clone failure.*\), skipping/,
  );
  const data = JSON.parse(readFileSync(join(site, 'game-permissions.json'), 'utf8'));
  assert.deepEqual(data.games.chess, { declared: {}, detected: [] });
  assert.equal(data.games.broken, undefined);

  // Every selected clone failing is an outage, not a skip: that run must fail.
  const outage = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      bootstrap.replace(`'--clones'`, `'--only', 'broken', '--clones'`),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(outage.status, 1, outage.stderr);
  assert.match(outage.stderr, /WARNING: could not scan broken/);
});

// An offline copy of the scanner with an empty registry, rooted in a real
// directory. The scanner derives its ROOT from its own (canonical) location, so
// the copy reads and writes only inside this fixture.
function scannerCopy(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fgs-permissions-real-')));
  const linkParent = mkdtempSync(join(tmpdir(), 'fgs-permissions-link-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(linkParent, { recursive: true, force: true });
  });
  mkdirSync(join(root, 'scripts'));
  copyFileSync(
    new URL('./scan-game-permissions.mjs', import.meta.url),
    join(root, 'scripts/scan-game-permissions.mjs'),
  );
  mkdirSync(join(root, 'sites/freegamestore'), { recursive: true });
  writeFileSync(join(root, 'sites/freegamestore/registry.json'), JSON.stringify({ games: [] }));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  mkdirSync(join(root, 'packages/compliance/dist'), { recursive: true });
  writeFileSync(
    join(root, 'packages/compliance/dist/index.js'),
    `export * from ${JSON.stringify(new URL('../packages/compliance/dist/index.js', import.meta.url).href)};`,
  );
  const link = join(linkParent, 'link');
  symlinkSync(root, link, 'dir');
  return { root, link, output: join(root, 'sites/freegamestore/game-permissions.json') };
}

test('CLI runs when launched through a symlinked parent directory (#565)', (t) => {
  const { root, link, output } = scannerCopy(t);
  const clones = join(root, 'clones');
  // argv[1] keeps the symlink; import.meta.url is canonical. A plain
  // resolve() comparison between them silently skips the CLI with exit 0.
  const result = spawnSync(
    process.execPath,
    [join(link, 'scripts/scan-game-permissions.mjs'), '--clones', clones],
    { encoding: 'utf8', cwd: root },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /scanned 0 games, 0 with permissions/);
  assert.ok(existsSync(output), 'the CLI must have run and written its output');
});

test('importing the scanner runs nothing (#565)', (t) => {
  const { root, output } = scannerCopy(t);
  const script = pathToFileURL(join(root, 'scripts/scan-game-permissions.mjs')).href;
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `await import(${JSON.stringify(script)});`],
    { encoding: 'utf8', cwd: root },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.equal(existsSync(output), false, 'import must not scan or write output');
});

test('scheduled workflow publishes only changes and explicitly dispatches the existing deploy workflow', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/scan-game-permissions.yml', import.meta.url),
    'utf8',
  );
  assert.match(workflow, /cron: '0 2 \* \* 1'/); // weekly, Mondays (#547)
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /contents: write/);
  assert.match(workflow, /actions: write/);
  assert.match(workflow, /GH_TOKEN: \$\{\{ secrets.GITHUB_TOKEN \}\}/);
  assert.match(workflow, /actions\/cache@[0-9a-f]{40} # v4\./);
  assert.match(workflow, /git diff --quiet -- sites\/freegamestore\/game-permissions.json/);
  const steps = [
    'pnpm --filter @freegamestore/compliance build',
    'node scripts/scan-game-permissions.mjs --clones .game-clones',
    'git diff --quiet',
    'git commit',
    'git push origin HEAD:main',
    'gh workflow run deploy-storefront.yml --ref main',
  ];
  let previous = -1;
  for (const step of steps) {
    const index = workflow.indexOf(step);
    assert.ok(index > previous, `${step} must run in order`);
    previous = index;
  }
  assert.doesNotMatch(workflow, /continue-on-error:|\|\| true/);
});
