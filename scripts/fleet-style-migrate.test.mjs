import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALIAS_TOKENS,
  COMMIT_MESSAGE,
  isElementRule,
  migrateCss,
  parseCounts,
  replaceAliases,
  topLevelChunks,
} from './fleet-style-migrate.mjs';

const TEMPLATE = `@import "tailwindcss";
@theme inline {
  --color-danger: var(--danger, var(--error));
}
:root {
  --paper: #fff;
  --glass: rgba(255,255,255,.5);
  --dock: var(--paper);
}
@media (prefers-color-scheme: dark) {
  :root {
    --paper: #000;
  }
}
html { height: 100%; }
body { margin: 0; background: var(--glass); }
#root { height: 100%; }
`;

test('banned aliases are replaced by their tokens and their declarations dropped', () => {
  const out = replaceAliases(TEMPLATE);
  assert.doesNotMatch(out, /--glass|--dock|--error/);
  assert.match(out, /--color-danger: var\(--danger\);/);
  assert.match(out, /background: var\(--panel\)/);
  assert.equal(ALIAS_TOKENS['--error'], '--danger');
});

test('element-level rules move into @layer base; token blocks and at-rules stay', () => {
  const { css, changed, wrapped } = migrateCss(TEMPLATE);
  assert.equal(changed, true);
  assert.equal(wrapped, 3); // html, body and #root: html is a token block only when it defines tokens
  assert.match(css, /@layer base \{/);
  assert.match(css, /@import "tailwindcss";/);
  assert.match(css, /@media \(prefers-color-scheme: dark\)/);
  const layer = css.slice(css.indexOf('@layer base'));
  assert.match(layer, /html \{/);
  assert.match(layer, /body \{/);
  assert.match(layer, /#root \{/);
  assert.doesNotMatch(css.slice(0, css.indexOf('@layer base')), /#root|body \{/);
});

test('class-selector rules are left alone for hand migration', () => {
  const css = '.score-badge { color: red; }\nbody { margin: 0; }\n';
  const out = migrateCss(css);
  assert.match(out.css, /^\.score-badge \{ color: red; \}/);
  assert.match(out.css, /@layer base \{\s+body/);
  assert.equal(out.wrapped, 1);
});

test('an already migrated stylesheet is unchanged (idempotent)', () => {
  const once = migrateCss(TEMPLATE).css;
  const twice = migrateCss(once);
  assert.equal(twice.changed, false);
  assert.equal(twice.css, once);
});

test('a stylesheet with nothing to do is untouched', () => {
  const css = ':root { --paper: #fff; }\n@layer base { body { margin: 0; } }\n';
  assert.deepEqual(migrateCss(css), { css, changed: false, wrapped: 0 });
});

test('topLevelChunks splits blocks and statements and ignores comments and strings', () => {
  const SAMPLE = ['@import "a;b";', '/* x { */', 'body { content: "}"; }', ''].join('\n');
  const chunks = topLevelChunks(SAMPLE);
  assert.equal(chunks.length, 3); // the import, the body rule and the trailing newline
  assert.equal(chunks[1].selector, 'body');
  assert.equal(chunks.map((c) => c.text).join(''), SAMPLE);
});

test('isElementRule accepts tags, ids and universal, rejects classes and at-rules', () => {
  for (const s of ['body', 'html, body', '#root', '*', 'a:hover', 'input[type="text"]'])
    assert.equal(isElementRule(s), true, s);
  for (const s of ['.card', 'div.card', '@media print', ''])
    assert.equal(isElementRule(s), false, s);
});

test('parseCounts reads the css-discipline summary', () => {
  assert.deepEqual(
    parseCounts(
      '15 issue(s) (banned-alias 5, hex-outside-tokens 1, unlayered-rule 5, feature-classes 4). e.g. x',
    ),
    {
      'banned-alias': 5,
      'hex-outside-tokens': 1,
      'unlayered-rule': 5,
      'feature-classes': 4,
    },
  );
});

test('the commit message uses the specified subject and refs the issues', () => {
  assert.match(
    COMMIT_MESSAGE,
    /^style: Tailwind on FGS tokens \(refs freegamestore-online\/platform#390\)/,
  );
  assert.match(COMMIT_MESSAGE, /platform#398/);
  assert.match(COMMIT_MESSAGE, /Co-Authored-By: Claude Sonnet 5\.5/);
});
