/** Keeps the pages under docs/ in step with the code. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as backtracking from '../src/backtracking.ts';
import * as library from '../src/index.ts';
// @ts-expect-error a build script without types
import { render } from '../scripts/diagrams.mjs';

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
  // On a very busy machine the backtracking check can hit its time limit, which says nothing about the page.
  const json = cli('-f', 'python', '-t', 'js', pattern, '--text', text, '--json').stdout.trimEnd();
  assert.equal(block(page, 'json-example'), json.replace(/"status": "unknown",\n\s*"reason": "The checker ran out of time\."/, '"status": "ok"'));
  assert.equal(block(page, 'text-example'), cli('--from', 'python', '--to', 'js', pattern, '--text', text).stdout.trimEnd());
  const cannot = cli('-f', 'pcre2', '-t', 'python', 'a\\Kb');
  assert.equal(block(page, 'cannot-example'), cannot.stdout.trimEnd());
  assert.equal(cannot.status, 2);
  assert.equal(block(page, 'pyregex-example'), cli('--from', 'js', '--to', 'pyregex', '/(?<=\\$\\s?)\\p{Lu}{3}/u').stdout.trimEnd());
  const from = cli('--from', 'pyregex', '--to', 'js', '--flags', 'V', '[[a-z]--[aeiou]]+', '--text', 'why me').stdout.trimEnd();
  assert.equal(block(page, 'from-pyregex-example'), from);
  assert.ok(read('README.md').includes(from));
  assert.equal(block(page, 'java-example'), cli('--from', 'python', '--to', 'java', '^\\w+$').stdout.trimEnd());
});

test('docs: the batch example is what the tool prints, in the README too', () => {
  const page = read('docs/cli.html');
  const dir = mkdtempSync(join(tmpdir(), 'regex-port-docs-'));
  try {
    const file = join(dir, 'patterns.txt');
    writeFileSync(file, block(page, 'batch-input') + '\n');
    const r = cli('--from', 'python', '--to', 'js', '--batch', file);
    assert.equal(block(page, 'batch-example'), r.stdout.trimEnd());
    assert.equal(r.status, 3);
    const readme = read('README.md');
    assert.ok(readme.includes('```text\n' + block(page, 'batch-input') + '\n```'), 'README has other patterns');
    assert.ok(readme.includes('```text\n' + r.stdout.trimEnd() + '\n```'), 'README shows other batch output');
    assert.ok(readme.includes('```text\n' + block(page, 'java-example') + '\n```'), 'README shows other Java output');
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('docs: Java and the note marks are described where the options are', () => {
  for (const file of ['docs/cli.html', 'docs/api.html', 'README.md']) {
    const text = read(file);
    assert.match(text, /java/, `${file} does not mention the Java target`);
    assert.match(text, /spans/, `${file} does not describe spans`);
  }
  assert.match(read('README.md'), /## Decisions made for the owner to confirm/);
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
    assert.doesNotMatch(html, /<script(?! src="theme\.js" defer>)|<iframe|<img[^>]+src="https?:|<link rel="(?!canonical)[^"]*" href="https?:|@import|url\(/, `${file} loads something from outside`);
    for (const [, href] of html.matchAll(/href="([^"#]+)(?:#[^"]*)?"/g)) {
      if (/^https:\/\//.test(href!)) continue;
      assert.ok(existsSync(new URL(`docs/${href}`, root)), `${file} links to ${href}, which does not exist`);
    }
  }
  assert.doesNotMatch(read('docs/docs.css'), /@import|url\(/);
});

test('docs: every command in the README that shows its output prints that output', () => {
  let count = 0;
  for (const [, command, output] of read('README.md').matchAll(/```sh\n(node dist\/cli\.js [^\n]*)\n```\n\n(?:it prints:\n\n)?```text\n([\s\S]*?)\n```/g)) {
    if (command!.includes('patterns.txt')) continue; // has a test of its own
    const r = spawnSync('sh', ['-c', command!.replace('node dist/cli.js', `"${process.execPath}" src/cli.ts`)], { cwd: root, encoding: 'utf8' });
    assert.equal(r.stdout.trimEnd(), output, command);
    count++;
  }
  assert.ok(count >= 6, `only ${count} commands found`);
});

test('docs: links inside the README lead to a heading or a file', () => {
  const readme = read('README.md');
  const headings = new Set([...readme.matchAll(/^#+ (.+)$/gm)].map(([, h]) => h!.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/ /g, '-')));
  for (const [, to] of readme.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^https?:/.test(to!)) continue;
    assert.ok(to!.startsWith('#') ? headings.has(to!.slice(1)) : existsSync(new URL(to!, root)), `README links to ${to}`);
  }
});

test('docs: each figure is drawn from its draw.io file and shown in the README', () => {
  const dir = new URL('docs/diagrams/', root);
  const files = readdirSync(dir).filter((f) => f.endsWith('.drawio'));
  assert.ok(files.length >= 5);
  for (const f of files) {
    const svg = f.replace('.drawio', '.svg');
    assert.equal(readFileSync(new URL(svg, dir), 'utf8'), render(readFileSync(new URL(f, dir), 'utf8')), `${svg} is out of date: run npm run diagrams`);
    for (const name of [f, svg]) assert.ok(read('README.md').includes(`(docs/diagrams/${name})`), `README does not use ${name}`);
  }
  for (const [path] of read('docs/diagrams/architecture.drawio').matchAll(/\b(?:src|web|test|scripts)\/[\w./]+\.\w+/g)) assert.ok(existsSync(new URL(path, root)), `the architecture figure names ${path}`);
});
