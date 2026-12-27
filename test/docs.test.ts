/** Keeps the pages under docs/ in step with the code. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import * as backtracking from '../src/backtracking.ts';
import * as library from '../src/index.ts';

const root = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const cli = (...args: string[]) => spawnSync(process.execPath, ['src/cli.ts', ...args], { cwd: root, encoding: 'utf8' });
const unescape = (html: string) => html.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const block = (html: string, id: string) => unescape(new RegExp(`<pre id="${id}"><code>([\\s\\S]*?)</code></pre>`).exec(html)![1]!);
const pages = readdirSync(new URL('docs/', root)).filter((f) => f.endsWith('.html'));

test('docs: every command line option is described', () => {
  const options = new Set(cli('--help').stdout.match(/--[a-z][a-z-]*/g));
  assert.ok(options.size >= 8);
  for (const file of ['docs/cli.html', 'README.md']) for (const o of options) assert.ok(read(file).includes(`\`${o}\``) || read(file).includes(`<code>${o}</code>`), `${file} does not describe ${o}`);
});

test('docs: every export of the library is described', () => {
  const page = read('docs/api.html');
  for (const name of [...Object.keys(library), ...Object.keys(backtracking)]) assert.ok(page.includes(name), `docs/api.html does not mention ${name}`);
});

test('docs: the printed examples are what the tool prints', () => {
  const page = read('docs/cli.html');
  const pattern = '(")?\\w+\\1';
  const text = '"one" two';
  assert.equal(block(page, 'json-example'), cli('-f', 'python', '-t', 'js', pattern, '--text', text, '--json').stdout.trimEnd());
  assert.equal(block(page, 'text-example'), cli('--from', 'python', '--to', 'js', pattern, '--text', text).stdout.trimEnd());
  const cannot = cli('-f', 'pcre2', '-t', 'python', 'a\\Kb');
  assert.equal(block(page, 'cannot-example'), cannot.stdout.trimEnd());
  assert.equal(cannot.status, 2);
});

test('docs: the library examples give the documented values', async () => {
  const page = read('docs/api.html');
  const r = library.convert('(a)?\\1b', { from: 'python', to: 'js' });
  assert.deepEqual([r.pattern, r.code, r.notes[0]!.kind, r.witness!.input], ['(a)?\\1b', '/(a)?\\1b/u', 'differs', 'b']);
  assert.ok(block(page, 'convert-example').includes("r.code;             // '/(a)?\\\\1b/u'"));
  assert.deepEqual(library.simulate(library.parse('cat$', '', 'python'), 'cat\n'), [[[0, 3]]]);
  assert.ok(block(page, 'simulate-example').includes('// [ [ [ 0, 3 ] ] ]'));
  const b = await backtracking.checkBacktracking('^(a+)+$', 'u', 'js');
  assert.deepEqual([b.status, b.status === 'warning' && b.growth], ['warning', 'exponential']);
});

test('docs: pages load nothing from outside and their links resolve', () => {
  assert.ok(pages.includes('index.html'));
  for (const file of pages) {
    const html = read(`docs/${file}`);
    assert.doesNotMatch(html, /<script|<iframe|<img[^>]+src="https?:|<link[^>]+href="https?:|@import|url\(/, `${file} loads something from outside`);
    for (const [, href] of html.matchAll(/href="([^"#]+)(?:#[^"]*)?"/g)) {
      if (/^https:\/\//.test(href!)) continue;
      assert.ok(existsSync(new URL(`docs/${href}`, root)), `${file} links to ${href}, which does not exist`);
    }
  }
  assert.doesNotMatch(read('docs/docs.css'), /@import|url\(/);
});
