import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// #514: every tool carries a title and explicit readOnly/destructive/openWorld
// hints (directory-review requirement); admin_* tools are hidden from non-admins.

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { TOOL_META, MAX_TOOL_NAME_LENGTH } = await import(
  pathToFileURL(resolve(root, 'src/tools/tool-meta.ts')).href
);
const { isAdminTool, probePlatformAdmin } = await import(
  pathToFileURL(resolve(root, 'src/tools/admin-visibility.ts')).href
);

const MODULES = ['catalog', 'game-files', 'build-session', 'admin'];
const registered = [
  ...(
    await Promise.all(MODULES.map((m) => readFile(resolve(root, `src/tools/${m}.ts`), 'utf8')))
  )
    .join('\n')
    .matchAll(/ctx\.safeTool\(\s*["']([a-z_]+)["']/g),
].map((m) => m[1]);

test('22 tools are registered and each has metadata (and no stale entries)', () => {
  assert.equal(registered.length, 22);
  assert.deepEqual([...registered].sort(), Object.keys(TOOL_META).sort());
});

test('every tool has a title, three explicit boolean hints and a name <= 64 chars', () => {
  for (const name of registered) {
    const m = TOOL_META[name];
    assert.ok(name.length <= MAX_TOOL_NAME_LENGTH, `${name} name too long`);
    assert.ok(typeof m.title === 'string' && m.title.trim().length > 0, `${name} needs a title`);
    for (const hint of ['readOnlyHint', 'destructiveHint', 'openWorldHint']) {
      assert.equal(typeof m.annotations[hint], 'boolean', `${name}.${hint} must be a boolean`);
    }
    assert.equal(m.annotations.openWorldHint, false, `${name} is a bounded FGS surface`);
    if (m.annotations.readOnlyHint) assert.equal(m.annotations.destructiveHint, false, name);
  }
});

test('hints follow the issue: reads, writes and destructive tools', () => {
  const reads = ['list_games', 'deploy_status', 'game_info', 'game_quality', 'platform_guide',
    'sdk_reference', 'list_files', 'read_file', 'agent_status', 'whoami', 'list_sessions',
    'session_history', 'mcp_audit_log'];
  for (const n of reads) assert.equal(TOOL_META[n].annotations.readOnlyHint, true, n);
  for (const n of ['create_game', 'agent_build', 'edit_game']) {
    assert.deepEqual(
      [TOOL_META[n].annotations.readOnlyHint, TOOL_META[n].annotations.destructiveHint],
      [false, false],
      n,
    );
  }
  for (const n of ['update_files', 'delete_game', 'discard_session']) {
    assert.deepEqual(
      [TOOL_META[n].annotations.readOnlyHint, TOOL_META[n].annotations.destructiveHint],
      [false, true],
      n,
    );
  }
});

test('safeTool uses registerTool with TOOL_META and starts admin tools disabled', async () => {
  const src = await readFile(resolve(root, 'src/index.ts'), 'utf8');
  assert.match(src, /this\.server\.registerTool\(/);
  assert.doesNotMatch(src, /this\.server\.tool\(/);
  assert.match(src, /TOOL_META\[name\]/);
  assert.match(src, /isAdminTool\(name\)[\s\S]{0,40}handle\.disable\(\)/);
});

test('server.json no longer mentions the pre-OAuth session-token wording', async () => {
  assert.doesNotMatch(await readFile(resolve(root, 'server.json'), 'utf8'), /requires FGS session token/);
});

test('isAdminTool matches only admin_* names', () => {
  assert.deepEqual(registered.filter(isAdminTool).sort(), [
    'admin_list_sessions',
    'admin_send_prompt',
    'admin_session_history',
  ]);
});

test('probePlatformAdmin: only a 200 from the org-gated route is admin', async () => {
  const calls = [];
  const f = (status) => async (url, init) => {
    calls.push([String(url), init.headers['X-FGS-Token']]);
    return new Response('{}', { status });
  };
  assert.equal(await probePlatformAdmin('https://agent.test', 'tok', f(200)), true);
  assert.deepEqual(calls[0], ['https://agent.test/admin/sessions?limit=1', 'tok']);
  assert.equal(await probePlatformAdmin('https://agent.test', 'tok', f(403)), false);
  assert.equal(await probePlatformAdmin('https://agent.test', 'tok', f(500)), false);
  assert.equal(await probePlatformAdmin('https://agent.test', undefined, f(200)), false);
  assert.equal(
    await probePlatformAdmin('https://agent.test', 'tok', async () => {
      throw new Error('boom');
    }),
    false,
  );
});

// #514 description hygiene: factual descriptions, no behavioural instructions, no pricing or
// "free" claims and no stale pre-OAuth wording in anything a model or a directory reviewer reads.
test('tool descriptions carry no pricing claims, directives or stale token wording', async () => {
  const sources = [
    ...(await Promise.all(MODULES.map((m) => readFile(resolve(root, `src/tools/${m}.ts`), 'utf8')))),
    await readFile(resolve(root, 'server.json'), 'utf8'),
  ].join('\n');
  assert.doesNotMatch(sources, /requires FGS session token/i);
  assert.doesNotMatch(sources, /\bfree tier\b|\bfor free\b|\bpricing\b|\bsubscription\b/i);
  assert.doesNotMatch(sources, /ignore (all |any )?(previous|prior) instructions/i);
  assert.doesNotMatch(sources, /\bALWAYS\b|\bNEVER\b/);
});
