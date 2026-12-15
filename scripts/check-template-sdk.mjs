// Template chrome check (#210): every template-game-* must depend on a current
// @freegamestore/games and use the SDK start and result screens.
//
//   node scripts/check-template-sdk.mjs     # reads the public template repos; exit 1 on a gap

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TEMPLATES } from './sync-game-templates.mjs';

const ORG = 'freegamestore-online';
export const MIN_SDK = [0, 20, 0];

/** The [major, minor, patch] a range like "^0.20.3" starts at, or null. */
export function rangeFloor(range) {
  const m = /^[\^~>=\s]*(\d+)\.(\d+)\.(\d+)/.exec(range ?? '');
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function atLeast(version, min = MIN_SDK) {
  if (!version) return false;
  for (let i = 0; i < 3; i++) {
    if (version[i] !== min[i]) return version[i] > min[i];
  }
  return true;
}

/**
 * What is missing from one template, given its web/package.json text and the
 * text of every web/src file {path: text}. Empty when it is up to date.
 */
export function chromeGaps(packageJson, sources) {
  const gaps = [];
  let range;
  try {
    range = JSON.parse(packageJson).dependencies?.['@freegamestore/games'];
  } catch {
    return ['web/package.json is not valid JSON'];
  }
  if (!atLeast(rangeFloor(range)))
    gaps.push(`@freegamestore/games is ${range ?? 'missing'}, needs >=${MIN_SDK.join('.')}`);
  const all = Object.values(sources).join('\n');
  for (const name of ['StartScreen', 'GameResultScreen'])
    if (!all.includes(name)) gaps.push(`${name} is not used`);
  return gaps;
}

function gh(path) {
  return JSON.parse(
    execFileSync('gh', ['api', path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
  );
}
const text = (file) => Buffer.from(file.content, 'base64').toString('utf8');

function remoteTemplate(repo) {
  const tree = gh(`repos/${ORG}/${repo}/git/trees/HEAD?recursive=1`).tree;
  const pkg = text(gh(`repos/${ORG}/${repo}/contents/web/package.json`));
  const sources = {};
  for (const { path, type } of tree) {
    if (type === 'blob' && /^web\/src\/.*\.tsx?$/.test(path) && !/\.test\./.test(path))
      sources[path] = text(gh(`repos/${ORG}/${repo}/contents/${path}`));
  }
  return { pkg, sources };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let bad = 0;
  for (const repo of TEMPLATES) {
    const { pkg, sources } = remoteTemplate(repo);
    const gaps = chromeGaps(pkg, sources);
    if (gaps.length) {
      bad++;
      console.log(`${repo}: ${gaps.join('; ')}`);
    } else console.log(`${repo}: ok`);
  }
  process.exit(bad ? 1 : 0);
}
