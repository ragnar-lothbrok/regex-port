/** Batch mode, the places notes point at, and output for Java and for Python's regex module. No other engine is needed to run these. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { type Flavour, RegexSyntaxError, type Target, convert, parse, simulate, underline } from '../src/index.ts';

const root = new URL('../', import.meta.url);
const cli = (args: string[], input?: string) => spawnSync(process.execPath, ['src/cli.ts', ...args], { cwd: root, encoding: 'utf8', ...(input === undefined ? {} : { input }) });
const dir = mkdtempSync(join(tmpdir(), 'regex-port-test-'));
after(() => rmSync(dir, { recursive: true }));
const file = (name: string, text: string) => {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
};

// --- where a note applies ---

const marked = (pattern: string, from: Flavour, to: Flavour | 'java', flags = '') => {
  const r = convert(pattern, { from, to, flags });
  return Object.fromEntries(r.notes.map((n) => [n.code, n.spans?.map(([a, b]) => pattern.slice(a, b)) ?? null]));
};

test('notes say which part of the source pattern they are about', () => {
  assert.deepEqual(marked('^(\\w+)\\s\\d+$', 'python', 'js'), { word: ['\\w'], space: ['\\s'], 'dollar-newline': ['$'] });
  // Every place is listed, in reading order, and a piece inside another marked piece is left out.
  assert.deepEqual(marked('\\w-\\b-[\\w.]', 'python', 'js'), { word: ['\\w', '\\b', '[\\w.]'] });
  assert.deepEqual(marked('a(?<=b+)c', 'js', 'python', 'u'), { 'lookbehind-width': ['(?<=b+)'] });
  assert.deepEqual(marked('x(?>a+|b)y', 'pcre2', 'js', 'u')['extra-groups'], null, 'a note about the whole pattern has no place');
});

test('notes made while reading the pattern have a place too', () => {
  assert.deepEqual(marked('ab(?|(c)|d)e', 'pcre2', 'js', 'u'), { 'branch-reset': ['(?|(c)|d)'] });
  assert.deepEqual(marked('a(?R)?b', 'pcre2', 'python', 'u'), { recursion: ['(?R)'] });
  assert.deepEqual(marked('é+', 'pcre2', 'js')['split-char'], ['é+']);
});

test('a pattern that needs no notes has none, and the same flavour gives no spans', () => {
  assert.deepEqual(convert('abc', { from: 'js', to: 'python', flags: 'u' }).notes, []);
  assert.deepEqual(convert('\\w$', { from: 'python', to: 'python' }).notes, []);
});

test('underline puts marks under the right characters', () => {
  assert.deepEqual(underline('^(\\w+)\\s\\d+$', [[2, 4], [11, 12]]), ['^(\\w+)\\s\\d+$', '  ^^       ^']);
  // One mark for a character that takes two string positions.
  assert.deepEqual(underline('😀.x', [[2, 3]]), ['😀.x', ' ^']);
  assert.deepEqual(underline('a\nb', [[0, 1]]), ['In the pattern: "a" at position 0']);
  const long = 'a'.repeat(120) + '$';
  assert.deepEqual(underline(long, [[120, 121]]), ['In the pattern: "$" at position 120']);
});

test('the command line shows the marks under each note', () => {
  const r = cli(['-f', 'python', '-t', 'js', '--no-check', 'cat$']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /REWRITTEN SAFELY .*\n {2}cat\$\n {5}\^\n?$/);
  const j = JSON.parse(cli(['-f', 'python', '-t', 'js', '--no-check', '--json', 'cat$']).stdout) as { notes: { spans?: number[][] }[] };
  assert.deepEqual(j.notes[0]!.spans, [[3, 4]]);
});

// --- batch mode ---

const lines = ['^\\d+$', '', '(")?\\w+\\1', '(?(1)a|b)(x)', '(a', '/k/i'].join('\n') + '\n';

test('batch: one row for each pattern, the exit code of the worst one, and bad lines do not stop the run', () => {
  const r = cli(['-f', 'python', '-t', 'js', '--no-check', '--batch', file('p.txt', lines)]);
  assert.equal(r.status, 3);
  const rows = r.stdout.split('\n').filter((l) => /^\d+ {2}/.test(l)).map((l) => l.split(/\s{2,}/));
  assert.deepEqual(rows.map((x) => [x[0], x[1]]), [['1', 'converted'], ['3', 'differs'], ['4', 'cannot'], ['5', 'invalid'], ['6', 'converted']]);
  assert.equal(rows[0]![2], '/^\\p{Nd}+(?=\\n?$)/u');
  assert.equal(rows[2]![2], 'conditional');
  assert.match(rows[3]![2]!, /Missing closing parenthesis/);
  assert.equal(rows[4]![2], '/\\/k\\/i/u', 'Python has no /pattern/flags form, so the slashes are part of the pattern');
  assert.match(r.stdout, /differs: unset-backreference/);
  assert.match(r.stdout, /\n5 patterns: 2 converted, 1 converted but behaves differently somewhere, 1 cannot be converted, 1 invalid\.\n/);
});

test('batch: exit code follows the worst row', () => {
  const run = (text: string) => cli(['-f', 'python', '-t', 'js', '--no-check', '-b', file('q.txt', text)]).status;
  assert.equal(run('abc\n\\d\n'), 0);
  assert.equal(run('abc\n(a)?\\1b\n'), 1);
  assert.equal(run('(a)?\\1b\n(?(1)a|b)(x)\nabc\n'), 2);
  assert.equal(run(''), 0);
});

test('batch: /pattern/flags lines, --flags for every line, and standard input', () => {
  const js = cli(['-f', 'js', '-t', 'python', '--no-check', '-b', file('j.txt', '/^cat$/u\n/K/iu\n')]);
  assert.match(js.stdout, /1 +converted +re\.compile\(r"\^cat\\Z"\)/);
  assert.match(js.stdout, /2 +converted +re\.compile\(r"K", re\.IGNORECASE\)/);
  const flagged = cli(['-f', 'js', '-t', 'python', '--no-check', '-F', 'u', '-b', '-'], '^cat$\n');
  assert.match(flagged.stdout, /1 +converted +re\.compile\(r"\^cat\\Z"\)/);
  assert.equal(flagged.status, 0);
});

test('batch: a JSON file can name patterns and give flags and replacements', () => {
  const items = ['^\\w+$', { pattern: '(\\d+)-(\\d+)', replacement: '\\2-\\1', name: 'swap' }, { pattern: 'k', flags: 'i', name: 'kelvin' }, { pattern: '(', name: 'broken' }];
  const path = file('p.json', JSON.stringify(items));
  const text = cli(['-f', 'python', '-t', 'js', '--no-check', '-b', path]);
  assert.match(text.stdout, /^name +result +JavaScript\n1 +converted/);
  assert.match(text.stdout, /swap +converted +\/\(\\p\{Nd\}\+\)-\(\\p\{Nd\}\+\)\/u\n +replacement: \$2-\$1\n/);
  assert.match(text.stdout, /kelvin +converted +\/k\/iu\n/);
  const r = cli(['-f', 'python', '-t', 'js', '--no-check', '-b', path, '--json']);
  assert.equal(r.status, 3);
  const out = JSON.parse(r.stdout) as { from: string; to: string; summary: Record<string, number>; results: Record<string, unknown>[] };
  assert.deepEqual([out.from, out.to], ['python', 'js']);
  assert.deepEqual(out.summary, { total: 4, converted: 3, differs: 0, cannot: 0, invalid: 1, slow: 0 });
  assert.deepEqual(out.results.map((x) => [x.name, x.status]), [[undefined, 'converted'], ['swap', 'converted'], ['kelvin', 'converted'], ['broken', 'invalid']]);
  assert.equal(out.results[1]!.replacement, '$2-$1');
  assert.deepEqual(out.results[2]!.source, { pattern: 'k', flags: 'i' });
  assert.deepEqual(out.results[1]!.source, { pattern: '(\\d+)-(\\d+)', flags: '', replacement: '\\2-\\1' });
  assert.equal(out.results[2]!.flags, 'iu');
  assert.match(out.results[3]!.error as string, /parenthesis/);
  assert.equal(out.results[3]!.code, undefined);
});

test('batch: slow patterns are counted unless the check is switched off', () => {
  const path = file('s.txt', '^(a+)+$\nabc\n');
  const on = cli(['-f', 'js', '-t', 'python', '-F', 'u', '-b', path]);
  assert.match(on.stdout, /warning: can be very slow on some inputs/);
  assert.match(on.stdout, /2 patterns: .* 1 can be very slow on some inputs\./);
  assert.doesNotMatch(cli(['-f', 'js', '-t', 'python', '-F', 'u', '--no-check', '-b', path]).stdout, /slow/);
});

test('batch: wrong use is refused with exit code 3', () => {
  const path = file('ok.txt', 'a\n');
  const refused = (args: string[], message: RegExp) => {
    const r = cli(['-f', 'python', '-t', 'js', ...args]);
    assert.equal(r.status, 3, args.join(' '));
    assert.equal(r.stdout, '');
    assert.match(r.stderr, message);
  };
  refused(['-b', path, 'a'], /do not give a pattern as well/);
  refused(['-b', path, '--text', 'x'], /cannot be used with --batch/);
  refused(['-b', path, '--replace', 'x'], /cannot be used with --batch/);
  refused(['-b', join(dir, 'missing.txt')], /cannot read/);
  refused(['-b', file('bad.json', '{"pattern": "a"}')], /must hold a JSON list/);
  refused(['-b', file('bad2.json', '[{"flags": "i"}]')], /item 1 must be a string or an object/);
  refused(['-b', file('bad3.json', '[')], /is not valid JSON/);
});

// --- Java ---

const java: [from: Flavour, pattern: string, flags: string, code: string | null, ...codes: string[]][] = [
  ['python', '^\\w+$', '', 'Pattern.compile("^[\\\\p{L}\\\\p{N}_]+$", Pattern.UNIX_LINES)', 'word', 'unix-lines'],
  ['js', '^\\w+$', 'u', 'Pattern.compile("^\\\\w+\\\\z")', 'dollar-newline'],
  ['python', '^a.c$', 'm', 'Pattern.compile("^a.c$", Pattern.MULTILINE | Pattern.UNIX_LINES)', 'unix-lines'],
  ['js', 'a.c', 'u', 'Pattern.compile("a[^\\\\n\\\\r\\\\x{2028}\\\\x{2029}]c")', 'dot-newline'],
  ['js', '.', 'su', 'Pattern.compile(".\\uD800\\uDC00{0}", Pattern.DOTALL)', 'astral-marker'],
  ['python', '\\bcat\\b', 'a', 'Pattern.compile("(?<!\\\\w)cat(?!\\\\w)")', 'word-boundary'],
  ['python', '\\s\\b', 'a', 'Pattern.compile("\\\\s(?:(?<=\\\\w)(?!\\\\w)|(?<!\\\\w)(?=\\\\w))")', 'word-boundary'],
  ['python', 'k', 'i', 'Pattern.compile("[Kk\u212A]")', 'spelled-out-case'],
  ['js', 'cat', 'iu', 'Pattern.compile("cat", Pattern.CASE_INSENSITIVE)'],
  ['js', '(?<first_name>\\w+) \\k<first_name>', 'u', 'Pattern.compile("(?<firstname>\\\\w+) \\\\k<firstname>")', 'renamed-group'],
  ['pcre2', '(?:a|ab)*+c', 'u', 'Pattern.compile("(?>(?:a|ab)*)c")'],
  ['python', '"a\\\\b"', '', 'Pattern.compile("\\"a\\\\\\\\b\\"")'],
  ['js', '[&\\[\\]^-]', 'u', 'Pattern.compile("[\\\\&\\\\[\\\\]\\\\^\\\\-]")'],
  ['js', '\\p{Script=Greek}\\p{Lu}', 'u', 'Pattern.compile("\\\\p{IsGreek}\\\\p{Lu}")'],
  ['js', '\\p{Emoji}', 'u', 'Pattern.compile("\\\\p{IsEmoji}")', 'needs-version'],
  ['python', '(?<=^.)x', 's', 'Pattern.compile("(?<=^.)x\\uD800\\uDC00{0}", Pattern.DOTALL)', 'astral-marker'],
  // Differences that Java cannot avoid are announced.
  ['pcre2', '(?=(b))c|K', 'u', 'Pattern.compile("(?=(b))c|K")', 'stale-groups'],
  ['pcre2', '(?:(a)b)+', 'u', 'Pattern.compile("(?:(a)b)+")', 'stale-groups'],
  ['python', '(?:a|^){2}b', '', 'Pattern.compile("(?:a|^){2}b")', 'empty-loops'],
  ['python', 'a*', '', 'Pattern.compile("a*")', 'empty-in-pair'],
  ['js', '(a)?\\1b', 'u', 'Pattern.compile("(a)?\\\\1b")', 'unset-backreference'],
  ['js', 'a', 'uy', 'Pattern.compile("a")', 'sticky'],
  ['python', '(k)\\1', 'i', 'Pattern.compile("(?-i:([Kk\u212A]))\\\\1", Pattern.CASE_INSENSITIVE)', 'case-folding', 'spelled-out-case', 'case-backreference'],
  // What Java cannot express is refused.
  ['pcre2', '(a)?(?(1)b|c)', 'u', null, 'conditional'],
  ['js', '(?<=a+)b', 'u', null, 'lookbehind-width'],
  ['python', '(a)(?<=\\1)b', '', null, 'lookbehind-width'],
  ['js', '(?<=(?:a+){0})c', 'u', null, 'lookbehind-width'],
  ['js', '(?<=a{1,3})c', 'u', 'Pattern.compile("(?<=a{1,3})c")'],
  ['pcre2', '\\p{scx=Greek}', 'u', null, 'property'],
  ['js', '\\p{ID_Start}', 'u', null, 'property'],
];

for (const [from, pattern, flags, code, ...codes] of java)
  test(`${from} /${pattern}/${flags} to java`, () => {
    const r = convert(pattern, { from, to: 'java', flags });
    assert.equal(r.code, code);
    assert.deepEqual(r.notes.map((n) => n.code), codes);
    assert.equal(r.pattern === null, r.notes.some((n) => n.kind === 'cannot'));
    for (const n of r.notes) if (n.kind === 'differs' && n.code !== 'renamed-group') assert.ok(n.example, `${n.code} has no example`);
  });

test('java: the marker is the raw character in the pattern and an escape in the code', () => {
  const r = convert('.', { from: 'js', to: 'java', flags: 'su' });
  assert.equal(r.pattern, '.\u{10000}{0}');
  assert.ok(r.code!.includes('\\uD800\\uDC00{0}') && !r.code!.includes('\u{10000}'));
});

test('java: replacement strings', () => {
  const r = convert('(\\d+)-(\\w+)', { from: 'python', to: 'java', replacement: '\\2 $ \\\\ \\g<1>0' });
  assert.equal(r.replacement, '$2 \\$ \\\\ $1\\0');
  const before = convert('a', { from: 'js', to: 'java', flags: 'u', replacement: '[$`]' });
  assert.deepEqual([before.replacement, before.notes.map((n) => n.code)], [null, ['replacement']]);
});

test('java: matches are simulated on both sides', () => {
  const text = cli(['-f', 'java', '-t', 'js', '--no-check', 'a+$', '--text', 'caat aa\r\n']);
  assert.equal(text.status, 0);
  assert.match(text.stdout, /Java matches \(simulated\): "aa"@5\nJavaScript matches \(simulated\): "aa"@5\n/);
  const json = JSON.parse(cli(['-f', 'js', '-t', 'java', '--no-check', '--json', 'a+', '--text', 'caat']).stdout) as { to: string; matches: { source: unknown; target: unknown } };
  assert.deepEqual([json.to, json.matches.target], ['java', [[[1, 3]]]]);
  const batch = cli(['-f', 'python', '-t', 'java', '--no-check', '-b', '-'], '\\bcat\\b\n(?(1)a|b)(x)\n');
  assert.match(batch.stdout, /^line +result +Java\n1 +converted +Pattern\.compile\(/);
  assert.equal(batch.status, 2);
});

const fromJava: [pattern: string, flags: string, to: Target, code: string | null, ...notes: string[]][] = [
  ['[a-z&&[^aeiou]]+', '', 'python', 're.compile(r"[b-df-hj-np-tv-z]+")', 'set-operations'],
  ['(?<year>\\d{4})', '', 'js', '/(?<year>\\d{4})/u'],
  ['a$', '', 'js', '/a(?=(?:\\r\\n|(?<!\\r)\\n|[\\r\\u0085\\u2028\\u2029])?$)/u', 'java-line-ends'],
  ['a$', 'd', 'js', '/a(?=\\n?$)/u', 'dollar-newline'],
  ['.*;$', 'dm', 'js', '/[^\\n]*;(?=\\n|$)/u', 'dot-newline', 'line-anchors'],
  ['(?i)k', '', 'js', '/k/i'],
  ['\\p{Alpha}\\p{IsGreek}', '', 'pcre2', '/[A-Za-z]\\p{sc:Greek}/u'],
  ['\\bcat', '', 'pcre2', '/(*UTF)\\bcat/', 'java-word-boundary'],
  ['\\ca', '', 'js', '/!/u'],
  ['\\1(a)', '', 'js', '/(?!)(a)/u', 'forward-reference'],
  ['(?:\\1b|(a))+', '', 'js', null, 'forward-reference', 'loop-captures', 'stale-groups', 'forward-reference'],
  ['a{2}{3}', '', 'js', '/a{2}/u', 'stacked-repeat'],
  ['a\\p{InGreek}', '', 'pcre2', null, 'property'],
  ['[a&&]', '', 'js', null, 'class-operand', 'set-operations'],
  ['(?<=a+)b', '', 'js', null, 'lookbehind-width'],
  ['a\\b{g}', '', 'js', null, 'grapheme-boundary'],
];

for (const [pattern, flags, to, code, ...codes] of fromJava)
  test(`java /${pattern}/${flags} to ${to}`, () => {
    const r = convert(pattern, { from: 'java', to, flags });
    assert.equal(r.code, code);
    assert.deepEqual(r.notes.map((n) => n.code), codes);
    for (const n of r.notes) if (n.kind === 'differs') assert.ok(n.example, `${n.code} has no example`);
  });

test('java: replacement strings are read', () => {
  const to = (replacement: string, pattern = '(a)(?<n>b)') => convert(pattern, { from: 'java', to: 'python', replacement }).replacement;
  assert.equal(to('$1${n}\\$\\\\$12'), '\\g<1>\\g<2>$\\\\\\g<1>2');
  assert.throws(() => to('$3'), /does not exist/);
  assert.throws(() => to('$x'), /must be followed by a group number/);
  assert.throws(() => to('a\\'), /ends with a backslash/);
});

// --- Python's regex module ---

const pyregex: [from: Flavour, pattern: string, flags: string, code: string | null, ...codes: string[]][] = [
  ['python', '^\\w+$', '', 'regex.compile(r"^[\\p{L}\\p{N}_]+$")', 'word'],
  ['js', '^\\w+$', 'u', 'regex.compile(r"^\\w+\\Z", regex.ASCII)', 'dollar-newline'],
  ['js', '\\p{Emoji}\\p{scx=Greek}', 'u', 'regex.compile(r"\\p{Emoji}\\p{scx=Greek}")'],
  ['js', '(?<=\\$\\d*)x', 'u', 'regex.compile(r"(?<=\\$\\d*)x", regex.ASCII)'],
  ['js', '\\bcat\\b', 'u', 'regex.compile(r"\\bcat\\b", regex.ASCII)'],
  ['python', '\\bcat\\b', '', 'regex.compile(r"(?<![\\p{L}\\p{N}_])cat(?![\\p{L}\\p{N}_])")', 'word-boundary', 'word'],
  ['python', 'i', 'i', 'regex.compile(r"[Ii\u0130\u0131]")', 'spelled-out-case'],
  ['python', '(?i:s)|t', '', 'regex.compile(r"[Ss\u017F]|t")', 'spelled-out-case'],
  ['pcre2', '(?<y>a)++\\z', 'u', 'regex.compile(r"(?P<y>a)++\\Z")', 'dollar-newline'],
  ['js', '(a)?\\1b', 'u', 'regex.compile(r"(a)?(?(1)\\1)b")', 'unset-backreference'],
  // A negated set with an item and its opposite is misread by version 2026.9 of the module.
  ['python', '[^\\D\\d]', 'i', 'regex.compile(r"(?:(?![\\D\\d])[\\x00-\\U0010FFFF])")'],
  ['js', '[^\\p{L}\\P{L}]|\\[^\\d', 'u', 'regex.compile(r"(?:(?![\\p{L}\\P{L}])[\\x00-\\U0010FFFF])|\\[^[0-9]")', 'digit'],
  ['js', 'a|b', 'uy', 'regex.compile(r"\\G(?:a|b)")', 'sticky'],
  ['python', 'a{e}', '', 'regex.compile(r"a\\{e\\}")'], // {e} would allow one typing error in the regex module
  ['python', '(|1){0,2}-', '', 'regex.compile(r"(|1){0,2}-")'],
  ['python', '(a)*\\1', '', 'regex.compile(r"(a)*\\1")'],
  // Differences that cannot be avoided are announced.
  ['js', 'a*', 'uy', 'regex.compile(r"\\Ga*")', 'sticky-empty', 'sticky'],
  ['python', '(\\w+)*\\1', 'a', 'regex.compile(r"(\\w+)*\\1", regex.ASCII)', 'loop-backreference'],
  // What has no equivalent is refused.
  ['js', '(?<=(a)\\1)b', 'u', null, 'lookbehind-direction'],
  ['js', '\\p{Lu}', 'iu', null, 'cased-property'],
  ['pcre2', 'a(?R)?b', 'u', 'regex.compile(r"a(?R)?b")'],
  ['pcre2', '(?|(a)|(b))\\1', 'u', 'regex.compile(r"(?|(a)|(b))\\1")'],
  ['pcre2', 'a\\Kb', 'u', 'regex.compile(r"a\\Kb")'],
  ['pcre2', '"[^"]*"(*SKIP)(*F)|,', 'u', 'regex.compile(r\'"[^"]*"(*SKIP)(?!)|,\')'],
  ['pcre2', '(?:a(*SKIP)b)', 'u', 'regex.compile(r"a(*SKIP)b")'],
  ['pcre2', '(a(*SKIP)b)', 'u', null, 'verb'],
  ['pcre2', 'a*?(*PRUNE)', 'u', 'regex.compile(r"a*?(*PRUNE)")', 'verb-empty'],
  ['pcre2', '\\Xa', 'u', 'regex.compile(r"\\Xa")', 'grapheme-start'],
  ['pcre2', '(?>a\\K)?b', 'u', null, 'reset-start'],
];

for (const [from, pattern, flags, code, ...codes] of pyregex)
  test(`${from} /${pattern}/${flags} to pyregex`, () => {
    const r = convert(pattern, { from, to: 'pyregex', flags });
    assert.equal(r.code, code);
    assert.deepEqual(r.notes.map((n) => n.code), codes);
    assert.equal(r.pattern === null, r.notes.some((n) => n.kind === 'cannot'));
    for (const n of r.notes) if (n.kind === 'differs') assert.ok(n.example, `${n.code} has no example`);
  });

test('pyregex: a property that makes a long list for re points to this target', () => {
  const r = convert('\\p{Lu}', { from: 'js', to: 'python', flags: 'u' });
  assert.deepEqual(r.notes.map((n) => n.code), ['property-long']);
  assert.match(r.notes[0]!.message, /convert to pyregex for a short pattern/);
  assert.match(convert('\\p{L}', { from: 'js', to: 'python', flags: 'u' }).pattern!, /^\[\^\\W\\d_\u00B2\u00B3/);
  assert.match(convert('[^\\p{N}]', { from: 'js', to: 'python', flags: 'u' }).pattern!, /^\[\^\\d\u00B2\u00B3/);
  assert.equal(convert('\\p{L}', { from: 'js', to: 'pyregex', flags: 'u' }).pattern, '\\p{L}');
});

const fromModule: [pattern: string, flags: string, to: Target, code: string | null, ...notes: string[]][] = [
  ['[[a-z]--[aeiou]]+', 'V', 'python', 're.compile(r"[b-df-hj-np-tv-z]+")', 'set-operations'],
  ['(?<d>\\d+)/(?<d>\\d+)', 'a', 'js', '/(?<d>\\d+)\\/(?<d_2>\\d+)/u', 'one-group', 'duplicate-name'],
  ['(?<q>\')a(?P=q)|(?<q>")b(?P=q)', '', 'pcre2', '/(?<q>\')a\\1|(?<q>")b\\2/uJ', 'one-group', 'duplicate-name'],
  ['(?:(?<a>x)|(?<a>y)(?P=a))+', '', 'js', null, 'shared-group', 'one-group', 'loop-backreference', 'optional-conditional', 'loop-captures', 'unset-backreference', 'duplicate-name'],
  ['strasse', 'if', 'js', '/strasse/iu', 'full-case'],
  ['(?:foo){e<=1}', '', 'js', null, 'fuzzy'],
  ['\\L<w>', '', 'js', null, 'named-list'],
  ['a', 'r', 'js', null, 'regex-flag'],
  ['a', 'p', 'pcre2', null, 'regex-flag'],
  ['a(?a)\\w', '', 'js', null, 'leaking-flags'],
  ['(?|(?<a>x)|(?<b>y))', '', 'pcre2', null, 'branch-reset'],
  ['(?|(a)(b)|(c))(d)', '', 'pcre2', '/(?|(a)(b)|(c))(d)/u'],
  ['(?(DEFINE)(?<b>\\d+))(?&b)-(?&b)', 'a', 'js', '/(?<b>\\d+){0}\\d+-\\d+/u', 'call-written-out'],
  ['\\((?:[^()]++|(?R))*\\)', '', 'pcre2', '/(*NO_AUTO_POSSESS)\\((?:[^()]++|(?R))*\\)/u', 'empty-loops', 'auto-possess'],
  ['\\mcat\\M', 'a', 'js', '/(?<!\\w)(?=\\w)cat(?<=\\w)(?!\\w)/u'],
  ['(?<=a+)b', '', 'js', '/(?<=a+)b/u'],
  ['\\N{DIGIT ONE}', '', 'js', null, 'named-character'],
  ['a\\Kb', '', 'pcre2', '/a\\Kb/u'],
  ['\\Ga', '', 'js', '/a/uy'],
  ['(a\\1)', 'V', 'js', '/(a(?!))/u', 'forward-reference'],
  ['a{,3}', '', 'js', '/a{0,3}/u'],
  ['a b {2} # c', 'x', 'js', '/ab{2}/u', 'verbose'],
  ['(?&a)(?<a>x)', '', 'js', '/x(?<a>x)/u', 'call-written-out'],
  ['x*+x', '', 'js', '/(?=(x*))\\1x/u', 'extra-groups'],
  ['[^\\d\\D]', '', 'js', null, 'opposite-items'],
  ['[a-z&&[^aeiou]]', 'iV', 'js', '/[B-DF-HJ-NP-TV-Zb-df-hj-np-tv-z\u017F\u212A]/u', 'set-operations'],
  ['[[:alpha:]--[a-z]]', 'iV', 'js', null, 'set-case', 'full-case', 'set-operations'],
  ['x|\\p{Greek}', 'i', 'js', '/[Xx]|\\p{Script=Greek}/u', 'property-case', 'spelled-out-case'],
  ['[x\\p{Greek}]', 'i', 'pcre2', '/[x\u00B5\\x{345}\\p{sc:Greek}]/iu'],
  ['(?i:x)|[^ab]', '', 'js', '/[Xx]|[^ab]/u', 'scoped-case', 'spelled-out-case'],
  ['(?<=\\1(b))c', '', 'js', '/(?<=\\1(b))c/u'],
  ['(?<=(b)\\1)c', '', 'js', '/(?<=(b)\\1)c/u', 'unset-backreference'],
  ['(?<=(?=\\1)(b))c', '', 'js', null, 'forward-reference', 'forward-reference'],
  ['(?(DEFINE)a|b)', '', 'js', null, 'define'],
  ['(?<=(a)(?1))b', '', 'pcre2', null, 'recursion', 'recursion'],
  ['(?:a\\K)+b', '', 'pcre2', null, 'reset-start'],
  ['(?a:\\h)', '', 'js', null, 'scoped-ascii'],
];

for (const [pattern, flags, to, code, ...codes] of fromModule)
  test(`pyregex /${pattern}/${flags} to ${to}`, () => {
    const r = convert(pattern, { from: 'pyregex', to, flags });
    assert.equal(r.code, code);
    assert.deepEqual(r.notes.map((n) => n.code), codes);
    assert.equal(r.pattern === null, r.notes.some((n) => n.kind === 'cannot'));
    for (const n of r.notes) if (n.kind === 'differs' && n.code !== 'duplicate-name') assert.ok(n.example, `${n.code} has no example`);
  });

test('pyregex: groups with one name keep the number of the module in replacement strings', () => {
  const to = (replacement: string) => convert('(?|(a)|(b))(?<n>c)', { from: 'pyregex', to: 'pcre2', replacement }).replacement;
  assert.equal(to('\\2\\g<n>\\1$'), '${2}${2}${1}$$');
  assert.throws(() => to('\\3'), RegexSyntaxError);
});

test('pyregex: flags that undo each other are an error, and reading always ends', () => {
  for (const p of ['(?a)(?u)a', '(?u)(?a)a', '(?V1)(?V0)a']) assert.throws(() => parse(p, '', 'pyregex'), RegexSyntaxError, p);
  assert.throws(() => parse('(?u)a', 'a', 'pyregex'), RegexSyntaxError);
  assert.throws(() => parse('(?|(a)|(b))(?1)', '', 'pyregex'), /more than once/);
  assert.throws(() => parse('foo{id}', '', 'pyregex'), /fuzzy limit/);
});

test('pyregex: on the command line, in both directions', () => {
  for (const name of ['pyregex', 'regex', 'python-regex']) {
    const r = cli(['-f', 'js', '-t', name, '--no-check', 'a+', '--text', 'caat', '--replace', '<$&>']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^regex\.compile\(r"a\+"\)\nReplacement: <\\g<0>>\n/);
    assert.match(r.stdout, /JavaScript matches \(simulated\): "aa"@1\nPython regex matches \(simulated\): "aa"@1\n/);
    const back = cli(['-f', name, '-t', 'js', '--no-check', '[[a-z]--[aeiou]]+', '--flags', 'V', '--text', 'why me']);
    assert.equal(back.status, 0);
    assert.match(back.stdout, /^\/\[b-df-hj-np-tv-z\]\+\/u\n/);
    assert.match(back.stdout, /Python regex matches \(simulated\): "why"@0 "m"@4\n/);
  }
  const batch = cli(['-f', 'js', '-t', 'pyregex', '--no-check', '-b', '-'], '/\\p{L}+/u\n');
  assert.match(batch.stdout, /^line +result +Python regex\n1 +converted +regex\.compile\(r"\\p\{L\}\+"\)/);
  assert.equal(batch.status, 0);
  // Full case folding is the one thing the simulator leaves out. It says so and does not show a guess.
  assert.match(cli(['-f', 'pyregex', '-t', 'js', '--no-check', 'ß', '--flags', 'if', '--text', 'ss']).stdout, /Python regex matches: not known\./);
});

// --- Rules that random tests brought to light ---

test('a property and the i flag: each engine has its own idea of the other cases', () => {
  const to = (pattern: string, from: Flavour, target: Target) => convert(pattern, { from, to: target, flags: 'iu' }).pattern;
  // In JavaScript the micro sign matches \p{sc=Greek}, because its other case is a Greek letter. In PCRE2 and Java it does not.
  assert.equal(to('\\p{sc=Greek}', 'js', 'pcre2'), '[\\p{sc:Greek}\u00B5\\x{345}]');
  assert.equal(to('[x\\p{IsGreek}]', 'java', 'js'), '[Xx\\p{Script=Greek}]');
  assert.equal(to('\\p{sc=Cyrillic}', 'js', 'pcre2'), '\\p{sc:Cyrillic}');
});

test('java: a repeated group that matches nothing', () => {
  const notes = (p: string) => convert(p, { from: 'java', to: 'python' }).notes.filter((n) => n.code === 'empty-loops').length;
  assert.deepEqual(['()*a', '(\\b)*a', '()?a', '(a)*b', '(?:(^))*a'].map(notes), [1, 1, 0, 0, 0]);
  const groups = (p: string, s: string) => simulate(parse(p, '', 'java'), s);
  assert.deepEqual(groups('()*a', 'a'), [[[0, 1], null]]);
  assert.deepEqual(groups('(a\\R)+\\n', 'a\r\n'), []);
  assert.deepEqual(groups('(a\\R)?\\n', 'a\r\n'), [[[0, 3], [0, 2]]]);
});

test('java: an emoji only helps the lookbehinds in front of it', () => {
  const half = (p: string) => convert(p, { from: 'java', to: 'js' }).notes.some((n) => n.code === 'half-characters');
  assert.deepEqual(['(?<=x.)b', '\u{1F600}?(?<=x.)b', '(?<=x.)b|\u{1F600}'].map(half), [true, true, false]);
});

test('python: no pattern starts with (?u:\\d), which Python would not find', () => {
  const r = convert('[\\p{Nd}]\\D\\u2028k+', { from: 'js', to: 'python', flags: 'v' });
  assert.match(r.pattern!, /^\\d\[/);
  assert.equal(r.flags, '');
});
