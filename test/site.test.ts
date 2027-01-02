/** The published pages: search details, the theme switch and the stamps on the pattern. Needs only Node. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { pieces, verdict } from '../web/marks.ts';

const root = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const SITE = 'https://ragnar-lothbrok.github.io/regex-port/';
const PAGES: Record<string, string> = { 'web/index.html': '', 'docs/index.html': 'docs/', 'docs/cli.html': 'docs/cli.html', 'docs/api.html': 'docs/api.html' };
const plain = (s: string) => s.replace(/&amp;/g, '&');
const title = (html: string) => plain(/<title>([^<]*)<\/title>/.exec(html)![1]!);
const meta = (html: string, name: string) => {
  const all = [...html.matchAll(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)">`, 'g'))];
  assert.equal(all.length, 1, `${name} appears ${all.length} times`);
  return plain(all[0]![1]!);
};

test('site: every page has its own title, description and share tags', () => {
  const titles = new Set<string>();
  const descriptions = new Set<string>();
  for (const [file, path] of Object.entries(PAGES)) {
    const html = read(file);
    const t = title(html);
    const d = meta(html, 'description');
    titles.add(t);
    descriptions.add(d);
    assert.ok(t.length <= 60 && /regex/i.test(t), `${file}: title "${t}"`);
    assert.ok(d.length >= 120 && d.length <= 155, `${file}: description has ${d.length} characters`);
    assert.match(html, /<html lang="en">/);
    assert.ok(html.includes(`<link rel="canonical" href="${SITE}${path}">`), `${file}: canonical link`);
    assert.equal(meta(html, 'og:url'), SITE + path);
    for (const k of ['og:title', 'twitter:title']) assert.equal(meta(html, k), t);
    for (const k of ['og:description', 'twitter:description']) assert.equal(meta(html, k), d);
    for (const k of ['og:image', 'twitter:image']) assert.equal(meta(html, k), `${SITE}preview.png`);
    assert.equal(meta(html, 'twitter:card'), 'summary_large_image');
    assert.ok(meta(html, 'og:image:alt').length > 40);
    assert.match(html, /<link rel="icon" href="icon\.svg"/);
  }
  assert.deepEqual([titles.size, descriptions.size], [4, 4]);
  assert.equal(read('docs/icon.svg'), read('web/icon.svg'));
});

test('site: one h1 on a page, and no heading level is skipped', () => {
  for (const file of Object.keys(PAGES)) {
    const levels = [...read(file).matchAll(/<h([1-6])[ >]/g)].map((m) => Number(m[1]));
    assert.equal(levels.filter((l) => l === 1).length, 1, file);
    assert.equal(levels[0], 1, file);
    levels.forEach((l, i) => assert.ok(i === 0 || l <= levels[i - 1]! + 1, `${file}: h${levels[i - 1]} is followed by h${l}`));
  }
});

test('site: preview picture, sitemap, robots file and structured data', () => {
  const png = readFileSync(new URL('web/preview.png', root));
  assert.deepEqual([png.toString('latin1', 1, 4), png.readUInt32BE(16), png.readUInt32BE(20)], ['PNG', 1200, 630]);
  assert.deepEqual([...read('web/sitemap.xml').matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]).sort(), Object.values(PAGES).map((p) => SITE + p).sort());
  assert.ok(read('web/robots.txt').includes(`Sitemap: ${SITE}sitemap.xml`));
  for (const f of ['preview.png', 'robots.txt', 'sitemap.xml']) assert.ok(read('scripts/build.mjs').includes(`'${f}'`), `${f} is not copied to the site`);
  const blocks = [...read('web/index.html').matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  assert.equal(blocks.length, 1);
  const data = JSON.parse(blocks[0]![1]!) as Record<string, unknown>;
  assert.equal(data['@type'], 'WebApplication');
  assert.equal(data.url, SITE);
  for (const k of ['aggregateRating', 'review', 'offers', 'interactionStatistic']) assert.ok(!(k in data), `${k} is not a fact we have`);
});

test('site: the converter loads nothing from outside, and colours are set in one place', () => {
  assert.doesNotMatch(read('web/index.html'), /<(?:script|img|iframe)[^>]+src="https?:|<link rel="(?!canonical)[^"]*" href="https?:/);
  for (const f of ['web/style.css', 'docs/docs.css']) assert.doesNotMatch(read(f).replace(/rgb\(0 0 0 \/ [\d.]+\)/g, ''), /#[0-9a-f]{3,8}\b(?=[;,) ])|rgba?\(|hsl|@import|url\(/i, f);
  assert.doesNotMatch(read('docs/theme.css'), /@import|url\(/);
  assert.match(read('docs/theme.css'), /prefers-reduced-motion/);
});

/** Runs the switch against a stand-in for the page. */
const openPage = (systemDark: boolean) => {
  const on: Record<string, () => void> = {};
  const button = { hidden: true, textContent: '', addEventListener: (_: string, f: () => void) => (on.click = f) };
  const system = { matches: systemDark, addEventListener: (_: string, f: () => void) => (on.change = f) };
  const documentElement = { dataset: {} as { theme?: string } };
  runInNewContext(read('docs/theme.js'), { document: { documentElement, querySelectorAll: () => [button] }, matchMedia: () => system });
  return { button, system, on, root: documentElement };
};
test('site: the theme switch follows the system until it is pressed', () => {
  const p = openPage(false);
  assert.deepEqual([p.button.hidden, p.button.textContent, p.root.dataset.theme], [false, 'Dark pages', undefined]);
  p.system.matches = true;
  p.on.change!();
  assert.deepEqual([p.button.textContent, p.root.dataset.theme], ['Light pages', undefined]);
  p.on.click!();
  assert.deepEqual([p.button.textContent, p.root.dataset.theme], ['Dark pages', 'light']);
  p.on.click!();
  assert.deepEqual([p.button.textContent, p.root.dataset.theme], ['Light pages', 'dark']);
  assert.equal(openPage(true).button.textContent, 'Light pages');
  assert.doesNotMatch(read('docs/theme.js') + read('web/app.ts'), /localStorage|sessionStorage|document\.cookie/, 'the README says that nothing is stored');
  for (const [file, src] of [['web/index.html', 'docs/theme.js'], ['docs/index.html', 'theme.js'], ['docs/cli.html', 'theme.js'], ['docs/api.html', 'theme.js']] as const) {
    assert.ok(read(file).includes(`<script src="${src}" defer></script>`), file);
    assert.equal(read(file).split('class="theme-switch"').length, 2, file);
  }
});

test('site: stamps sit on the parts the notes are about', () => {
  assert.deepEqual(pieces('a\\w$', [{ kind: 'safe', spans: [[1, 3]] }, { kind: 'differs', spans: [[3, 4]] }]), [
    { text: 'a', kind: null, starts: [] },
    { text: '\\w', kind: 'safe', starts: [1] },
    { text: '$', kind: 'differs', starts: [2] },
  ]);
  // Nested parts take the worst kind, a note is numbered once, and the pattern is never changed.
  const notes = [{ kind: 'differs' as const, spans: [[2, 4], [5, 6]] as [number, number][] }, { kind: 'safe' as const, spans: [[0, 6]] as [number, number][] }, { kind: 'cannot' as const }];
  const cut = pieces('(a\\1)b', notes);
  assert.equal(cut.map((p) => p.text).join(''), '(a\\1)b');
  assert.deepEqual(cut.map((p) => p.kind), ['safe', 'differs', 'safe', 'differs']);
  assert.deepEqual(cut.flatMap((p) => p.starts), [2, 1]);
  assert.deepEqual(pieces('', []), []);
});

test('site: the large stamp says what the notes say', () => {
  assert.deepEqual(verdict([], true), { kind: 'safe', text: 'Same meaning' });
  assert.deepEqual(verdict([{ kind: 'safe' }], true), { kind: 'safe', text: 'Reworded, same meaning' });
  assert.deepEqual(verdict([{ kind: 'safe' }, { kind: 'differs' }], true), { kind: 'differs', text: 'Meaning changes' });
  assert.deepEqual(verdict([{ kind: 'cannot' }], false), { kind: 'cannot', text: 'No equivalent' });
});
