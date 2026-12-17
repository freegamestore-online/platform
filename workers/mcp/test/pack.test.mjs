import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// #516: the Gemini and OpenAI archives have the layout the directories expect.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { buildArchives, createZip, readZip } = await import(
  pathToFileURL(resolve(root, 'scripts/pack.mjs')).href
);
const archives = buildArchives();
const entries = (file) => Object.fromEntries(readZip(archives[file]).map((e) => [e.name, e.data]));
const MCP_URL = 'https://mcp.freegamestore.online/mcp';

test('createZip/readZip round-trip, detect corruption, and are reproducible', () => {
  const zip = createZip([{ name: 'a/b.txt', data: Buffer.from('héllo') }]);
  assert.deepEqual(readZip(zip).map((e) => [e.name, e.data.toString()]), [['a/b.txt', 'héllo']]);
  assert.ok(zip.equals(createZip([{ name: 'a/b.txt', data: Buffer.from('héllo') }])));
  const bad = Buffer.from(zip);
  bad[bad.indexOf('héllo')] ^= 0xff;
  assert.throws(() => readZip(bad), /CRC mismatch/);
  assert.throws(() => readZip(Buffer.from('nope')), /not a zip/);
});

test('Gemini archive: manifest and GEMINI.md at the root, pointing at production', () => {
  const files = entries('freegamestore-gemini-extension.zip');
  assert.deepEqual(Object.keys(files).sort(), ['GEMINI.md', 'gemini-extension.json']);
  const manifest = JSON.parse(files['gemini-extension.json'].toString());
  assert.equal(manifest.mcpServers.freegamestore.httpUrl, MCP_URL);
  assert.equal(manifest.contextFileName, 'GEMINI.md');
  assert.ok(files['GEMINI.md'].length > 0);
  const server = JSON.parse(readFileSync(resolve(root, 'server.json'), 'utf8'));
  assert.equal(manifest.version, server.version, 'the archive carries the published version');
});

test('OpenAI archive: plugin.json, mcp.json and the icon at the root with the listing fields', () => {
  const files = entries('freegamestore-openai-plugin.zip');
  assert.deepEqual(Object.keys(files).sort(), ['icons/icon-512.png', 'mcp.json', 'plugin.json']);
  const plugin = JSON.parse(files['plugin.json'].toString());
  // The Agent Plugins manifest this repo ships: not the retired ai-plugin.json shape
  // (name_for_human / description_for_model / api.url), which it does not use.
  for (const key of ['name', 'displayName', 'shortDescription', 'longDescription', 'mcp', 'icon']) {
    assert.ok(plugin[key], `plugin.json.${key}`);
  }
  assert.equal(JSON.parse(files['mcp.json'].toString()).mcpServers.freegamestore.url, MCP_URL);
  assert.deepEqual([...files['icons/icon-512.png'].subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});

test('the deploy workflow attaches both archives to releases with only the job token', () => {
  const wf = readFileSync(resolve(root, '../../.github/workflows/deploy-mcp.yml'), 'utf8');
  const job = wf.slice(wf.indexOf('\n  release:'));
  assert.match(job, /needs: deploy/);
  assert.match(job, /continue-on-error: true/);
  assert.match(job, /contents: write/);
  assert.match(job, /scripts\/pack\.mjs/);
  assert.match(job, /gemini-extension-v1/);
  assert.match(job, /freegamestore-gemini-extension\.zip/);
  assert.match(job, /freegamestore-openai-plugin\.zip/);
  assert.match(job, /--clobber/);
  assert.doesNotMatch(job, /secrets\./, 'no secret beyond the job token');
});
