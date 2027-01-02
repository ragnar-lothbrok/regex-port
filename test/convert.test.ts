/** Exact output for common cases. No other engine is needed to run these. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Flavour, NotSimulated, RegexSyntaxError, convert, parse, simulate } from '../src/index.ts';

const table: [from: Flavour, pattern: string, flags: string, to: Flavour, code: string | null, ...codes: string[]][] = [
  ['python', 'cat$', '', 'js', '/cat(?=\\n?$)/u', 'dollar-newline'],
  ['js', '^cat$', 'u', 'python', 're.compile(r"^cat\\Z")', 'dollar-newline'],
  ['js', '^cat$', 'u', 'pcre2', '/^cat\\z/u', 'dollar-newline'],
  ['pcre2', 'cat$', 'uD', 'js', '/cat$/u'],
  ['js', '\\d+', 'u', 'python', 're.compile(r"\\d+", re.ASCII)'],
  ['js', '\\b\\w+', 'u', 'pcre2', '/(*UTF)\\b\\w+/'],
  ['python', '\\d', '', 'js', '/\\p{Nd}/u'],
  ['python', '\\w', '', 'pcre2', '/[\\p{L}\\p{N}_]/u', 'word'],
  ['python', '(?P<y>\\d+)-(?P=y)', 'a', 'js', '/(?<y>\\d+)-\\k<y>/u'],
  ['js', '(a)?\\1b', 'u', 'python', 're.compile(r"(a)?(?(1)\\1)b")', 'unset-backreference'],
  ['python', '(a)?\\1b', '', 'js', '/(a)?\\1b/u', 'unset-backreference'],
  ['python', '(a)?(?(1)\\1)b', '', 'js', '/(a)?\\1b/u'],
  ['js', '(?<=a|bc)d', 'u', 'python', 're.compile(r"(?:(?<=a)|(?<=bc))d")', 'lookbehind-split'],
  ['js', '(?<!a|bc)d', 'u', 'python', 're.compile(r"(?<!a)(?<!bc)d")', 'lookbehind-split'],
  ['js', '(?<=a+)b', 'u', 'python', null, 'lookbehind-width'],
  ['js', '(?<=a+)b', 'u', 'pcre2', null, 'lookbehind-width'],
  ['pcre2', 'a(?i)b|c', 'u', 'python', 're.compile(r"(?-i:a)b|c", re.IGNORECASE)'],
  ['pcre2', 'a(?i)b', 'u', 'js', '/a[Bb]/u', 'spelled-out-case'],
  ['python', 'a++b', '', 'js', '/(?=(a+))\\1b/u', 'extra-groups'],
  ['python', 'a++b', '', 'pcre2', '/a++b/u'],
  ['js', 'a.b', 'u', 'python', 're.compile(r"a[^\\n\\r\\u2028\\u2029]b")', 'dot-newline'],
  ['js', 'a.b', 'su', 'python', 're.compile(r"a.b", re.DOTALL)'],
  ['js', 'a[^]b', 'u', 'pcre2', '/a.b/su'],
  ['js', 'foo', 'uy', 'pcre2', '/foo/uA'],
  ['js', 'foo', 'uy', 'python', 're.compile(r"foo")', 'sticky'],
  ['pcre2', '\\Afoo\\z', 'u', 'js', '/^foo$/u'],
  ['pcre2', '\\Gfoo', 'u', 'js', '/foo/uy'],
  ['pcre2', '(?R)a', 'u', 'js', null, 'recursion-loop'],
  ['pcre2', 'a(?R)?b', 'u', 'js', null, 'recursion'],
  ['pcre2', '(\\d+)-(?1)', 'u', 'js', '/(\\p{Nd}+)-\\p{Nd}+/u', 'call-written-out'],
  ['pcre2', '(a)\\Kb', 'u', 'python', null, 'reset-start'],
  ['js', '\\p{Script=Devanagari}', 'u', 'python', 're.compile(r"[\\u0900-\u0950\\u0955-\\u0963\u0966-\u097F\\uA8E0-\\uA8FF\u{11B00}-\u{11B09}]")', 'property-expanded'],
  ['js', '[\\p{ASCII}]', 'iu', 'pcre2', '/[\\x00-\\x7F]/iu'],
  ['python', ' a b # c', 'x', 'js', '/ab/u', 'verbose'],
  ['python', '^a', 'm', 'js', '/(?<=^|\\n)a/u', 'line-anchors'],
];

for (const [from, pattern, flags, to, code, ...codes] of table)
  test(`${from} /${pattern}/${flags} to ${to}`, () => {
    const r = convert(pattern, { from, to, flags });
    assert.equal(r.code, code);
    assert.deepEqual(r.notes.map((n) => n.code), codes);
    assert.equal(r.pattern === null, r.notes.some((n) => n.kind === 'cannot'));
  });

test('invalid source patterns are reported, not converted', () => {
  for (const [from, p] of [['js', '(a'], ['python', 'a**'], ['python', '\\h'], ['python', 'a(?i)b'], ['pcre2', '[a-\\d]'], ['pcre2', '\\u0041'], ['pcre2', '(a']] as const)
    assert.throws(() => convert(p, { from, to: from === 'js' ? 'python' : 'js' }), RegexSyntaxError, p);
});

test('group numbers are mapped when helper groups are added', () => {
  const r = convert('(?>a+)(b)', { from: 'python', to: 'js', replacement: '[\\1]' });
  assert.deepEqual(r.groups, [0, 2]);
  assert.equal(r.replacement, '[$2]');
});

test('PCRE2 rejects a class that looks like POSIX syntax', () => {
  for (const p of ['[.a.]', '[.\\S.]', '[.a\\].]', '[:a:]', '[=a=]', '[.[a.]', '[x[.\\S.]]', '[x[:\\S:]]']) assert.throws(() => convert(p, { from: 'pcre2', to: 'js' }), RegexSyntaxError, p);
  for (const p of ['[.a]b.]', '[:a]:]', '[^.a.]', '[.a]']) assert.doesNotThrow(() => convert(p, { from: 'pcre2', to: 'js' }), p);
});

test('the simulator refuses patterns it does not understand', () => {
  for (const p of ['a(?C1)', 'a(*SKIP)b', '(?1)(a\\K)']) assert.throws(() => simulate(parse(p, 'u', 'pcre2'), 'ab'), NotSimulated, p);
});

test('a whole-pattern example is given for a difference', () => {
  const r = convert('^(a)?\\1b$', { from: 'python', to: 'js' });
  assert.equal(r.witness?.input, 'b');
  assert.deepEqual(r.witness?.source, []);
});
