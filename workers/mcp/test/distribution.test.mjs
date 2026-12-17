import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// #516: registry, ChatGPT, Gemini and Claude distribution files stay consistent with each other
// and with the tools the server registers.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(resolve(root, p), 'utf8');
const json = (p) => JSON.parse(read(p));
const { TOOL_META } = await import(pathToFileURL(resolve(root, 'src/tools/tool-meta.ts')).href);
const { openaiAppsChallenge } = await import(pathToFileURL(resolve(root, 'src/well-known.ts')).href);

const server = json('server.json');
const openai = json('distribution/openai/plugin.json');
const gemini = json('distribution/gemini/gemini-extension.json');
const MCP_URL = 'https://mcp.freegamestore.online/mcp';

test('server.json points at the monorepo subfolder and lists exactly the public tools', () => {
  assert.equal(server.name, 'io.github.freegamestore-online/mcp');
  assert.deepEqual(server.repository, {
    url: 'https://github.com/freegamestore-online/platform',
    source: 'github',
    subfolder: 'workers/mcp',
  });
  assert.equal(server.remotes[0].url, MCP_URL);
  const publicTools = Object.keys(TOOL_META).filter((n) => !n.startsWith('admin_'));
  assert.deepEqual(server.tools.map((t) => t.name).sort(), publicTools.sort());
  assert.ok(server.tools.every((t) => t.description && !/requires FGS session token/i.test(t.description)));
});

test('one version across server.json, the ChatGPT plugin and the Gemini extension', () => {
  assert.match(server.version, /^\d+\.\d+\.\d+$/);
  assert.notEqual(server.version, '0.1.0', 'bumped for the registry publish');
  assert.equal(openai.version, server.version);
  assert.equal(gemini.version, server.version);
});

test('ChatGPT plugin: listing limits, URLs and test cases', () => {
  assert.ok(openai.displayName.length <= 30 && openai.shortDescription.length <= 30);
  for (const text of [openai.displayName, openai.shortDescription]) assert.doesNotMatch(text, /\b(MCP|Plugin)\b/i);
  assert.doesNotMatch(openai.longDescription, /\b(price|pricing|discount|% off|limited time|subscribe)\b/i);
  assert.match(openai.longDescription, /13/);
  assert.equal(openai.defaultPrompt.length, 3);
  assert.equal(openai.review.test_cases.positive.length, 5);
  assert.equal(openai.review.test_cases.negative.length, 3);
  for (const key of ['websiteURL', 'supportURL', 'privacyPolicyURL', 'termsOfServiceURL']) {
    assert.match(openai[key], /^https:\/\/freegamestore\.online(\/|$)/, key);
  }
  assert.equal(json('distribution/openai/mcp.json').mcpServers.freegamestore.url, MCP_URL);
  assert.ok(existsSync(resolve(root, 'distribution/openai', openai.icon)));
  assert.doesNotMatch(JSON.stringify(openai), /password\s*[:=]\s*\S/i, 'no credentials in the repo');
});

test('Gemini extension manifest connects to the same endpoint and ships its context file', () => {
  assert.equal(gemini.mcpServers.freegamestore.httpUrl, MCP_URL);
  assert.ok(existsSync(resolve(root, 'distribution/gemini', gemini.contextFileName)));
});

test('Claude listing copy fits the form limits', () => {
  const md = read('distribution/claude.md');
  const field = (label) => new RegExp(`\\*\\*${label}\\*\\*[^:]*:\\s*([\\s\\S]*?)(?=\\n- \\*\\*|$)`).exec(md)?.[1].replace(/\s+/g, ' ').trim();
  assert.ok(field('Name').length <= 100);
  assert.ok(field('One-liner').length <= 200);
  assert.ok(field('Description').length <= 2000);
  assert.match(md, /slug/i);
});

test('/.well-known/openai-apps-challenge serves the token, 404s without one, and ignores other paths', async () => {
  const req = (path, method = 'GET') => new Request(`https://mcp.freegamestore.online${path}`, { method });
  assert.equal(openaiAppsChallenge(req('/mcp'), { OPENAI_APPS_CHALLENGE: 't' }), null);
  const ok = openaiAppsChallenge(req('/.well-known/openai-apps-challenge'), { OPENAI_APPS_CHALLENGE: ' abc123 ' });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), 'abc123');
  assert.match(ok.headers.get('content-type'), /^text\/plain/);
  assert.equal(openaiAppsChallenge(req('/.well-known/openai-apps-challenge'), {}).status, 404);
  assert.equal(openaiAppsChallenge(req('/.well-known/openai-apps-challenge', 'POST'), { OPENAI_APPS_CHALLENGE: 'x' }).status, 405);
});

test('the deploy workflow republishes to the MCP Registry on a version change, keyless and optional', () => {
  const wf = readFileSync(resolve(root, '../../.github/workflows/deploy-mcp.yml'), 'utf8');
  const job = wf.slice(wf.indexOf('\n  registry:'));
  assert.match(job, /needs: deploy/);
  assert.match(job, /continue-on-error: true/);
  assert.match(job, /id-token: write/);
  assert.match(job, /mcp-publisher login github-oidc/);
  assert.match(job, /mcp-publisher publish/);
  assert.match(job, /HEAD\^:workers\/mcp\/server\.json/);
  assert.doesNotMatch(job, /secrets\./, 'no long-lived secret');
});

test('server.json description fits the registry limit (it rejected 100+ chars with a 422)', () => {
  assert.ok(server.description.length <= 100, `${server.description.length} chars`);
  assert.match(server.name, /^io\.github\.[\w-]+\/[\w-]+$/);
});
