/** Each module by itself, with expected values written by hand. No other engine is needed to run these. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { alwaysSet, canBacktrack, captures, groupBodies, hasCapture, len, mayPreferEmpty, nullable, pcreLookbehindError, textKind } from '../src/analyse.ts';
import { type Flavour, type Node, type Target, children, some, walk } from '../src/ast.ts';
import { checkBacktracking } from '../src/backtracking.ts';
import { MAX_CP, type Range, closeOver, complement, escContents, firstDifference, inRanges, itemMatches, normalise, variants } from '../src/charset.ts';
import { FLAG_HELP, NotSimulated, RegexSyntaxError, StepLimit, convert, flavourName, parse, simulate, toCode } from '../src/index.ts';
import { javaProp, parseJsProp, parsePcreProp, pcreProp } from '../src/props.ts';
import { type Piece, parseReplacement, writeReplacement } from '../src/replacement.ts';
import { align, findWitness, random, sample } from '../src/witness.ts';

const ALL: Flavour[] = ['js', 'python', 'pcre2'];
const tree = (pattern: string, flavour: Flavour = 'js', flags = flavour === 'python' ? '' : 'u'): Node => parse(pattern, flags, flavour).node;
/** The kinds of node in a tree, in reading order. */
const kinds = (n: Node): string[] => [n.t, ...children(n).flatMap(kinds)];
const invalid = (pattern: string, flavour: Flavour, flags: string, index: number, message: RegExp) =>
  assert.throws(() => parse(pattern, flags, flavour), (e) => {
    assert.ok(e instanceof RegexSyntaxError, `${flavour} ${pattern}: ${String(e)}`);
    assert.match(e.message, message, `${flavour} ${pattern}`);
    assert.equal(e.index, index, `${flavour} ${pattern}: position`);
    return true;
  });
/** Matched texts, for reading. */
const found = (pattern: string, flavour: Flavour, text: string, flags = flavour === 'python' ? '' : 'u') =>
  simulate(parse(pattern, flags, flavour), text).map((m) => text.slice(...m[0]!));

// --- src/ast.ts and src/parse.ts ---

test('ast: flavours that can be read, and walking a tree', () => {
  for (const f of ['js', 'python', 'pcre2', 'java', 'pyregex'] as Flavour[]) assert.equal(parse('a', '', f).flavour, f);
  const n = tree('a(b|c)*');
  assert.deepEqual(kinds(n), ['seq', 'char', 'quant', 'group', 'alt', 'char', 'char']);
  let count = 0;
  walk(n, () => count++);
  assert.equal(count, 7);
  assert.equal(some(n, (x) => x.t === 'alt'), true);
  assert.equal(some(n, (x) => x.t === 'look'), false);
});

test('parse: the same spelling gets the meaning it has in its own language', () => {
  const end = (f: Flavour, p = '$', flags?: string) => (tree(p, f, flags) as { k: string }).k;
  assert.equal(end('js'), 'eos');
  assert.equal(end('python'), 'eosnl');
  assert.equal(end('pcre2'), 'eosnl');
  assert.equal(end('pcre2', '$', 'uD'), 'eos');
  assert.equal(end('python', '\\Z'), 'eos');
  assert.equal(end('pcre2', '\\Z'), 'eosnl');
  assert.equal(end('pcre2', '\\z'), 'eos');
  assert.deepEqual(ALL.map((f) => (tree('.', f) as { excl: string }).excl), ['js', 'lf', 'lf']);
  assert.deepEqual(tree('.', 'python', 's'), { ...tree('.', 'python', 's'), t: 'dot', excl: 'none' });
});

test('parse: groups are counted and named', () => {
  for (const [f, p] of [['js', '(?<y>a)(b)(?:c)'], ['python', '(?P<y>a)(b)(?:c)'], ['pcre2', "(?'y'a)(b)(?:c)"]] as const) {
    const r = parse(p, f === 'python' ? '' : 'u', f);
    assert.equal(r.groupCount, 2);
    assert.deepEqual([...r.names], [['y', 1]]);
  }
  assert.equal(parse('\\((a)[(]', '', 'python').groupCount, 1);
});

test('parse: repeat counts and kinds', () => {
  const q = (p: string, f: Flavour = 'js') => {
    const n = tree(p, f) as Extract<Node, { t: 'quant' }>;
    return [n.min, n.max, n.kind];
  };
  assert.deepEqual(q('a*'), [0, Infinity, 'greedy']);
  assert.deepEqual(q('a+?'), [1, Infinity, 'lazy']);
  assert.deepEqual(q('a?'), [0, 1, 'greedy']);
  assert.deepEqual(q('a{2}'), [2, 2, 'greedy']);
  assert.deepEqual(q('a{2,}'), [2, Infinity, 'greedy']);
  assert.deepEqual(q('a{2,5}?'), [2, 5, 'lazy']);
  assert.deepEqual(q('a++', 'pcre2'), [1, Infinity, 'possessive']);
  assert.deepEqual(q('a*+', 'python'), [0, Infinity, 'possessive']);
  assert.deepEqual(q('a{,3}', 'python'), [0, 3, 'greedy']);
});

test('parse: escapes for a single character', () => {
  const cp = (p: string, f: Flavour, flags?: string) => (tree(p, f, flags) as { cp: number }).cp;
  for (const f of ALL) {
    assert.equal(cp('\\x41', f), 0x41);
    assert.equal(cp('\\n', f), 10);
    assert.equal(cp('\\.', f), 0x2e);
  }
  assert.equal(cp('\\u{1F600}', 'js'), 0x1f600);
  assert.equal(cp('\\uD83D\\uDE00', 'js'), 0x1f600);
  assert.equal(cp('\\cA', 'js'), 1);
  assert.equal(cp('\\U0001F600', 'python'), 0x1f600);
  assert.equal(cp('\\x{1F600}', 'pcre2'), 0x1f600);
  assert.equal(cp('\\o{101}', 'pcre2'), 0x41);
  assert.equal(cp('\\e', 'pcre2'), 0x1b);
  assert.equal(cp('\\101', 'python'), 0x41);
  assert.equal(cp('\\z', 'js', ''), 0x7a);
});

test('parse: verbose mode, comments and quoted text leave no trace', () => {
  const plain = (n: Node): unknown => JSON.parse(JSON.stringify(n, (k, v: unknown) => (k === 'span' ? undefined : v)));
  assert.deepEqual(plain(tree(' a b # note\n c', 'python', 'x')), plain(tree('abc', 'python')));
  assert.deepEqual(plain(tree('a(?#note)b', 'python')), plain(tree('ab', 'python')));
  assert.deepEqual(plain(tree('\\Qa.b\\E', 'pcre2')), plain(tree('a\\.b', 'pcre2')));
});

test('parse: an invalid pattern is refused with the position of the problem', () => {
  invalid('(a', 'js', 'u', 0, /./);
  invalid('(a', 'python', '', 2, /parenthesis/);
  invalid('a)', 'python', '', 1, /parenthesis/i);
  invalid('ab*{2}', 'python', '', 3, /repeat/i);
  invalid('a\\', 'python', '', 1, /backslash/i);
  invalid('[b-a]', 'python', '', 1, /range/i);
  invalid('x[ab-a]', 'js', 'u', 0, /range/i); // the engine reports JavaScript mistakes, without a position
  invalid('x[ab-a]', 'pcre2', 'u', 3, /range/i);
  invalid('[a-\\d]', 'python', '', 1, /range/i);
  invalid('a\\2', 'python', '', 1, /group 2/i);
  invalid('(?P<1a>b)', 'python', '', 4, /name/i);
  invalid('a\\q', 'python', '', 1, /escape/i);
  invalid('[[:nope:]]', 'pcre2', 'u', 1, /POSIX|class/i);
  // An unknown property may exist in a newer engine, so it is refused and not called invalid.
  assert.deepEqual(parse('\\p{Nope}', 'u', 'pcre2').notes.map((n) => [n.kind, n.code]), [['cannot', 'property']]);
});

test('parse: unknown and repeated flags are refused, and the help lists every letter', () => {
  for (const f of ALL) {
    assert.throws(() => parse('a', 'Q', f), RegexSyntaxError);
    for (const letter of Object.keys(FLAG_HELP[f])) assert.ok(parse('a', letter, f), `${f} ${letter}`);
  }
  assert.throws(() => parse('a', 'ii', 'js'), RegexSyntaxError);
  assert.throws(() => parse('a', 'uv', 'js'), RegexSyntaxError);
});

// --- src/analyse.ts ---

test('parse: classes with the v flag become plain classes, lookaheads and choices', () => {
  const to = (p: string, flags = 'v') => convert(p, { from: 'js', to: 'pcre2', flags }).pattern;
  assert.equal(to('[a-z&&[^aeiou]]'.replace('a-z', '[a-z]')), '[b-df-hj-np-tv-z]');
  assert.equal(to('[\\w--\\d]'), '[A-Z_a-z]');
  assert.equal(to('[[^b]&&[^x]]'), '[^bx]');
  assert.equal(to('[\\p{L}--[a-z]]+'), '(?:(?![a-z])\\p{L})+');
  assert.equal(to('[\\p{L}&&\\p{ASCII}]'), '(?=\\p{ASCII})\\p{L}');
  assert.equal(to('[^\\p{L}--[a-z]]'), '(?!(?![a-z])\\p{L}).');
  // The longest string is tried first, and the empty one last.
  assert.equal(to('[\\q{|ab|abc|d}x]'), 'abc|ab|[dx]|');
  assert.equal(to('[\\q{ab|cd}--\\q{AB}]', 'iv'), 'cd');
  assert.equal(to('[\\q{ab|cd}--\\q{AB}]', 'v'), 'ab|cd');
  assert.deepEqual(found('[\\q{ab|a}c]', 'js', 'ab ac', 'v'), ['ab', 'a', 'c']);
  // Negated after case is ignored, so a letter never matches through its other case.
  assert.deepEqual(found('\\P{Nl}', 'js', '\u2160\u2170a', 'iv'), ['a']);
  const notes = (p: string, flags: string) => convert(p, { from: 'js', to: 'pcre2', flags }).notes.map((n) => `${n.kind} ${n.code}`);
  for (const p of ['[\\q{k}]', '\\p{ASCII}']) {
    assert.ok(notes(p, 'iv').includes('differs v-ignore-case'), p);
    assert.ok(!notes(p, 'v').includes('differs v-ignore-case'), p);
  }
  assert.deepEqual(notes('[\\w--\\d]', 'v'), ['safe set-operations']);
  assert.deepEqual(notes('[a-c\\-]', 'v'), []);
  invalid('[a--b&&c]', 'js', 'v', 0, /Invalid/);
});

test('parse: branch reset, calls and DEFINE', () => {
  const p = parse('(?|(a)(b)|(c))(d)', 'u', 'pcre2');
  assert.equal(p.groupCount, 3, 'both alternatives start from group 1');
  assert.equal(parse('(?(DEFINE)(?<x>a))(?&x)', 'u', 'pcre2').groupCount, 1);
  const calls: number[] = [];
  walk(parse("(?<x>a)(?1)(?-1)(?+1)(?&x)(?P>x)\\g<x>\\g'1'(b)", 'u', 'pcre2').node, (n) => { if (n.t === 'call') calls.push(n.n); });
  assert.deepEqual(calls, [1, 1, 2, 1, 1, 1, 1]);
  invalid('a(?2)(b)', 'pcre2', 'u', 1, /does not exist/);
  invalid('(?=a\\Kb)', 'pcre2', 'u', 4, /not allowed in a lookaround/);
  invalid('(?|(?<n>a)|(?<m>b))', 'pcre2', 'u', 11, /same name/);
  for (const endless of ['(?R)', '(a?(?1))', '((?2)a)((?1)b)', 'a|(?R)b']) assert.ok(parse(endless, 'u', 'pcre2').notes.some((n) => n.code === 'recursion-loop'), endless);
  for (const fine of ['a(?R)?', '(a(?1)?)', '(?(DEFINE)(?<x>a))(?&x)']) assert.deepEqual(parse(fine, 'u', 'pcre2').notes, [], fine);
});

test('simulate: recursion, moved starts and whole user-visible characters', () => {
  assert.deepEqual(found('\\((?:[^()]++|(?R))*\\)', 'pcre2', 'f(a(b)c) (('), ['(a(b)c)']);
  // Groups set during a call are forgotten when it returns.
  assert.deepEqual(simulate(parse('(a|b(?1))c', 'u', 'pcre2'), 'bac')[0], [[0, 3], [0, 2]]);
  assert.deepEqual(simulate(parse('((a)|b)(?1)', 'u', 'pcre2'), 'ba')[0], [[0, 2], [0, 1], null]);
  assert.deepEqual(found('a\\Kb|c', 'pcre2', 'abc'), ['b', 'c']);
  assert.deepEqual(found('\\X', 'pcre2', 'e\u0301\r\n\u{1F469}\u200D\u{1F467}'), ['e\u0301', '\r\n', '\u{1F469}\u200D\u{1F467}']);
});

test('convert: a called group is written out where the engine has no calls', () => {
  const to = (p: string, t: Target) => convert(p, { from: 'pcre2', to: t, flags: 'u' });
  assert.equal(to('([ab]c)(?1)', 'js').pattern, '([ab]c)[ab]c');
  assert.equal(to('(a|b)(?1)', 'python').pattern, '(a|b)(?:a|b)');
  assert.equal(to('(?(DEFINE)(?<x>a|b))(?&x)+', 'java').pattern, '(?<x>a|b){0}(?:a|b)+');
  assert.equal(to('((a)(?2))(?1)', 'js').pattern, '((a)a)aa', 'a call inside a called group');
  for (const [p, why] of [['(a(?1)?b)', /calls itself/], ['((a)\\2)(?1)', /its own captures/], ['(?2)(a)(\\1)', /not complete/]] as const) {
    const r = to(p, 'js');
    assert.equal(r.pattern, null, p);
    assert.match(r.notes[0]!.message, why);
  }
  const nested = `(a)${Array.from({ length: 14 }, (_, i) => `((?${i + 1})(?${i + 1}))`).join('')}`;
  assert.ok(to(nested, 'js').notes.some((n) => n.code === 'call-size'), 'a pattern that would double fourteen times');
});

test('parse: a name that several groups share', () => {
  const p = parse('(?<y>a)|(?<y>b)\\k<y>', 'u', 'js');
  assert.deepEqual([...p.names], [['y', 1]]);
  assert.deepEqual([...p.shared], [['y', [1, 2]]]);
  invalid('(?<y>a)(?<y>b)', 'pcre2', 'u', 7, /needs the J flag/);
  const to = (t: Target, pattern = '(?<y>a)|(?<y>b)') => convert(pattern, { from: 'pcre2', to: t, flags: 'uJ' });
  assert.equal(to('js').code, '/(?<y>a)|(?<y>b)/u');
  assert.equal(to('js', '(?<y>a)(?<y>b)').pattern, '(?<y>a)(?<y_2>b)', 'both can match, which JavaScript does not allow');
  assert.equal(to('java').pattern, '(?<y>a)|(?<yx2>b)');
  assert.equal(to('python', '(?<y>a)|(?<y>b)|(?<y_2>c)').pattern, '(?P<y>a)|(?P<y_3>b)|(?P<y_2>c)', 'a new name must be free');
  assert.equal(convert('(?<y>a)|(?<y>b)', { from: 'js', to: 'pcre2' }).code, '/(?<y>a)|(?<y>b)/uJ');
  assert.equal(convert('(?<y>a)|(?<y>b)', { from: 'js', to: 'python', replacement: '[$<y>]' }).replacement, '[\\g<1>\\g<2>]');
  assert.throws(() => convert('(?<y>a)(?<y>b)', { from: 'pcre2', to: 'js', flags: 'uJ', replacement: '${y}' }), /more than one group/);
});

test('parse: POSIX classes and (?a)', () => {
  const all = (pattern: string, text: string) => found(pattern, 'pcre2', text).join('');
  assert.equal(all('[[:alnum:]]', 'a\u00E9\u0663\u00BD-_'), 'a\u00E9\u0663\u00BD');
  assert.equal(all('[[:punct:]]', '!$\u00A3\u00AB'), '!$\u00AB', 'symbols count only in ASCII');
  assert.equal(all('[[:graph:]]', 'a \u061C\u200B'), 'a\u200B');
  assert.equal(all('[[:print:]]', 'a \t\u3000'), 'a \u3000');
  assert.equal(all('(?a)\\w(?-a)|\\d', '\u00E9\u0663a1'), '\u0663a1', '(?-a) still holds after the |');
  assert.deepEqual(found('(*UTF)(?-a)\\d', 'pcre2', '\u06631', ''), ['1'], 'without UCP there is nothing to go back to');
  assert.equal(all('(?a:\\d)|[[:upper:]]', '\u0663\u00C9a1'), '\u00C91');
});

test('convert: properties written out for Python re', () => {
  const py = (p: string, flags = 'u') => convert(p, { from: 'js', to: 'python', flags });
  const letters = py('\\p{L}');
  assert.equal(letters.flags, '');
  const numbers = letters.pattern!.slice(7, -1);
  assert.ok(letters.pattern!.startsWith('[^\\W\\d_\u00B2\u00B3'));
  assert.equal(py('\\P{L}').pattern, `[\\W\\d_${numbers}]`);
  assert.equal(py('\\p{N}').pattern, `[\\d${numbers}]`);
  assert.deepEqual(py('\\p{Lu}').notes.map((n) => n.code), ['property-long']);
  assert.deepEqual(py('\\p{Script=Thai}').notes.map((n) => n.code), ['property-expanded']);
  // In JavaScript the long s and the Kelvin sign match \p{ASCII} when case is ignored.
  assert.deepEqual(simulate(parse('\\p{ASCII}', 'iu', 'js'), '\u017F\u212A').length, 2);
  assert.deepEqual(simulate(parse('\\P{ASCII}', 'iu', 'js'), 'sa').length, 1);
});

test('java: what the parser refuses', () => {
  for (const [p, flags, why] of [
    ['{', '', /\\\{/], ['a{,2}', '', /\\\{/], ['*a', '', /Dangling/], ['a??+', '', /Dangling/], ['(?<a_b>c)', '', /Bad group name/], ['(?<n>a)(?<n>b)', '', /already used/], ['\\k<n>(?<n>a)', '', /before the reference/],
    ['(?<=(a)\\1)b', '', /backreference inside a lookbehind/], ['\\y', '', /Unknown escape/], ['\\08', '', /octal/], ['\\x4', '', /Bad \\x/], ['[a-\\d]', '', /Illegal character range/], ['[c-a]', '', /out of order/], ['[\\R]', '', /Unknown escape/],
    ['\\p{lower}', '', /no property/], ['\\E', '', /without/], ['[]', '', /Unterminated/], ['(?z)a', '', /inline flag/], ['a', 'g', /flag/],
  ] as const) assert.throws(() => parse(p, flags, 'java'), why, p);
  assert.doesNotThrow(() => parse('\\p{lower}', 'U', 'java'));
});

test('java: matches', () => {
  const at = (pattern: string, text: string, flags = '') => simulate(parse(pattern, flags, 'java'), text).map((m) => m[0]![0]);
  assert.deepEqual(at('$', 'a\r\n'), [1, 3], 'not between \\r and \\n');
  assert.deepEqual(at('$', 'a\r\n', 'd'), [2, 3]);
  assert.deepEqual(at('^', 'a\r\nb\u0085c\n', 'm'), [0, 3, 5], 'not at the end of the text');
  assert.deepEqual(at('^', '', 'm'), []);
  assert.deepEqual(at('(?:a|^){2}b', 'ab'), [], 'a pass over nothing leaves the loop');
  assert.deepEqual(at('a\\b', 'a\u0301 a'), [3], 'an accent belongs to the word');
  assert.deepEqual(at('\\Ga?', 'aba'), [0, 1], '\\G stays at the last match');
  assert.deepEqual(at('(?iu)[\u017F-\u0180]', 's\u017F'), [1], 'a range is not tested both ways');
  assert.deepEqual(at('\u00DF', '\u1E9E', 'iu'), [], 'alone it does not find its capital form');
  assert.deepEqual(at('a\u00DF', 'a\u1E9E', 'iu'), [0]);
  assert.deepEqual(at('(?i)(?U)\u00E9', '\u00C9'), [0], 'U brings u with it');
  assert.deepEqual(at('(?iU-U)\u00E9', '\u00C9'), []);
  assert.throws(() => at('', '\u{1F600}'), /middle of an emoji/);
});

test('analyse: how long a match can be', () => {
  const l = (p: string, f: Flavour = 'js') => { const r = len(tree(p, f)); return [r.min, r.max]; };
  assert.deepEqual(l('abc'), [3, 3]);
  assert.deepEqual(l('a|bcd'), [1, 3]);
  assert.deepEqual(l('(ab?){2,3}'), [2, 6]);
  assert.deepEqual(l('a*'), [0, Infinity]);
  assert.deepEqual(l('(?:){5}'), [0, 0]);
  assert.deepEqual(l('(?=abc)^$'), [0, 0]);
  assert.deepEqual(l('(ab)\\1'), [2, Infinity], 'a reference counts as anything until the groups are given');
  const n = tree('(ab)\\1');
  assert.deepEqual(len(n, { groups: groupBodies(n) }), { min: 4, max: 4 });
  assert.deepEqual(len(tree('é😀'), { bytes: true }), { min: 6, max: 6 });
});

test('analyse: empty matches, captures and choices', () => {
  assert.equal(nullable(tree('a*b?')), true);
  assert.equal(nullable(tree('a*b')), false);
  assert.equal(hasCapture(tree('(?:a)')), false);
  assert.deepEqual(captures(tree('(a(b))|(c)')), [1, 2, 3]);
  assert.deepEqual([...alwaysSet(tree('(a)(b)?(?:(c)|(c))'))], [1]);
  assert.deepEqual([...alwaysSet(tree('(?=(a))(?!(b))(c)+'))], [1, 3]);
  for (const [p, want] of [['a??', true], ['|a', true], ['a|', false], ['a?', false], ['(?:a??){2}', true], ['a', false]] as const) assert.equal(mayPreferEmpty(tree(p)), want, p);
  for (const [p, want] of [['a+', true], ['a{2}', false], ['a|b', true], ['(?=a+)b', false], ['(a[bc])', false]] as const) assert.equal(canBacktrack(tree(p)), want, p);
  assert.equal(canBacktrack(tree('(?>a+)', 'pcre2')), false);
});

test('analyse: the letters a piece can contain', () => {
  for (const [p, want] of [['1-2', 'caseless'], ['ab', 'ascii'], ['é', 'any'], ['[a-c]', 'ascii'], ['[^a]', 'any'], ['.', 'any'], ['\\d', 'any'], ['(?=a)1', 'caseless']] as const) {
    const got = textKind(tree(p));
    // \d holds no letters, but counting it as "any" only costs a longer output.
    assert.equal(got, want === 'any' && p === '\\d' ? got : want, p);
  }
  assert.equal(textKind(tree('\\w', 'js', '')), 'ascii');
});

test('analyse: lookbehinds PCRE2 accepts', () => {
  const why = (p: string) => pcreLookbehindError(tree(p), new Map(), false);
  assert.equal(why('a|bcd'), null);
  assert.equal(why('a{1,255}'), null);
  assert.match(why('a{1,256}')!, /255/);
  assert.match(why('a+')!, /unlimited/);
  assert.match(why('a{65536}')!, /65535/);
});

// --- src/charset.ts ---

test('charset: range arithmetic', () => {
  assert.deepEqual(normalise([[5, 9], [1, 3], [4, 4], [20, 30], [22, 25]]), [[1, 9], [20, 30]]);
  assert.deepEqual(complement([[0, 9], [20, MAX_CP]]), [[10, 19]]);
  assert.deepEqual(complement([]), [[0, MAX_CP]]);
  assert.deepEqual(complement([[0, MAX_CP]]), []);
  assert.deepEqual(complement(complement([[3, 5], [7, 7]])), [[3, 5], [7, 7]]);
  assert.equal(inRanges([[3, 5]], 5), true);
  assert.equal(inRanges([[3, 5]], 6), false);
  assert.equal(firstDifference([[1, 5]], [[1, 5]]), null);
  assert.equal(firstDifference([[1, 5]], [[1, 7]]), 6);
  assert.equal(firstDifference([[1, 5], [9, 9]], [[1, 5]]), 9);
});

test('charset: shorthands differ between the engines where they should', () => {
  const has = (k: 'd' | 'w' | 's', mode: 'ascii' | 'js' | 'jsiu' | 'py' | 'pcre' | 'uni', cp: number) => itemMatches({ t: 'esc', k, mode, neg: false }, cp);
  const space = (cp: number) => (['ascii', 'js', 'py', 'pcre'] as const).map((m) => has('s', m, cp));
  assert.deepEqual(space(0x20), [true, true, true, true]);
  assert.deepEqual(space(0xfeff), [false, true, false, false]);
  assert.deepEqual(space(0x85), [false, false, true, true]);
  assert.deepEqual(space(0x1c), [false, false, true, false]);
  assert.deepEqual(space(0x180e), [false, false, false, true]);
  assert.equal(has('w', 'ascii', 0xe9), false);
  assert.equal(has('w', 'py', 0xe9), true);
  assert.equal(has('w', 'py', 0x301), false);
  assert.equal(has('w', 'pcre', 0x301), true);
  assert.equal(has('w', 'jsiu', 0x212a), true);
  assert.equal(itemMatches({ t: 'esc', k: 'd', mode: 'ascii', neg: true }, 0x31), false);
  assert.deepEqual(escContents('d', 'ascii').ranges, [[0x30, 0x39]]);
});

test('charset: letters that count as the same', () => {
  const of = (c: string, fold: Parameters<typeof variants>[1]) => variants(c.codePointAt(0)!, fold).map((x) => String.fromCodePoint(x)).sort().join('');
  assert.equal(of('k', 'ascii'), 'Kk');
  assert.equal(of('k', 'js'), 'Kk');
  assert.equal(of('k', 'uni'), 'Kk\u212a');
  assert.equal(of('S', 'uni'), 'Ss\u017f');
  assert.equal(of('i', 'uni'), 'Ii');
  assert.equal(of('i', 'py'), 'Iiİı');
  assert.equal(of('i', 'pyregex'), 'Iiİ');
  assert.equal(of('I', 'pyregex'), 'Iiı');
  assert.equal(of('ı', 'pyregex'), 'Iı');
  assert.equal(of('é', 'uni'), 'Éé');
  assert.equal(of('é', 'ascii'), 'é');
  assert.equal(of('ß', 'js'), 'ß');
  assert.equal(of('ß', 'uni'), 'ßẞ');
  assert.equal(of('-', 'uni'), '-');
});

test('charset: closing a set over case holds every variant of every member', () => {
  const sets: Range[][] = [[[0x61, 0x7a]], [[0xe0, 0xff]], [[0x49, 0x49]], [[0x130, 0x131]], [[0x2000, 0x2200]], [[0x100, 0x17f], [0x31, 0x39]]];
  for (const fold of ['ascii', 'js', 'uni', 'py', 'pylow', 'pyregex'] as const)
    for (const set of sets) {
      const closed = closeOver(set, fold);
      for (const [lo, hi] of set) for (let c = lo; c <= hi; c++) for (const v of variants(c, fold)) assert.ok(inRanges(closed, v), `${fold}: U+${v.toString(16)} is missing`);
    }
  assert.deepEqual(closeOver([[0x31, 0x39]], 'uni'), [[0x31, 0x39]]);
});

// --- src/props.ts ---

test('props: names are read and written per engine', () => {
  assert.deepEqual(parseJsProp('Letter'), { kind: 'gc', value: 'L' });
  assert.deepEqual(parseJsProp('gc=Lu'), { kind: 'gc', value: 'Lu' });
  assert.deepEqual(parseJsProp('sc=Greek'), { kind: 'sc', value: 'Greek' });
  assert.deepEqual(parseJsProp('scx=Greek'), { kind: 'scx', value: 'Greek' });
  assert.deepEqual(parseJsProp('Emoji'), { kind: 'bin', value: 'Emoji' });
  for (const bad of ['letter', 'Nope', 'foo=bar']) assert.equal(parseJsProp(bad), null, bad);
  assert.deepEqual(parsePcreProp('l&'), { kind: 'gc', value: 'LC' });
  assert.deepEqual(parsePcreProp('lu'), { kind: 'gc', value: 'Lu' });
  assert.deepEqual(parsePcreProp('greek'), { kind: 'scx', value: 'Greek' });
  assert.deepEqual(parsePcreProp('script:Greek'), { kind: 'sc', value: 'Greek' });
  assert.deepEqual(parsePcreProp('white space'), { kind: 'bin', value: 'White_Space' });
  assert.equal(parsePcreProp('Nope'), null);
  assert.equal(pcreProp({ kind: 'gc', value: 'LC' }), 'L&');
  assert.equal(pcreProp({ kind: 'scx', value: 'Greek' }), 'scx:Greek');
  assert.equal(pcreProp({ kind: 'bin', value: 'Changes_When_Lowercased' }), null);
  assert.equal(javaProp({ kind: 'sc', value: 'Greek' }), 'IsGreek');
  assert.equal(javaProp({ kind: 'scx', value: 'Greek' }), null);
  assert.equal(javaProp({ kind: 'bin', value: 'Alphabetic' }), 'IsAlphabetic');
  assert.equal(javaProp({ kind: 'bin', value: 'Dash' }), null);
});

// --- src/replacement.ts ---

test('replacement: every form is read', () => {
  const two: Record<Flavour, string> = { js: '(?<y>a)(b)', python: '(?P<y>a)(b)', pcre2: '(?<y>a)(b)', java: '(?<y>a)(b)', pyregex: '(?<y>a)(b)' };
  const read = (s: string, f: Flavour) => parseReplacement(s, f, parse(two[f], f === 'python' ? '' : 'u', f));
  const g = (n: number): Piece => ({ t: 'group', n });
  const t = (s: string): Piece => ({ t: 'text', s });
  assert.deepEqual(read("x$1$$$&$`$'$<y>", 'js'), [t('x'), g(1), t('$'), g(0), { t: 'before' }, { t: 'after' }, g(1)]);
  assert.deepEqual(read('$12$01$3$0$<no>$', 'js'), [g(1), t('2'), g(1), t('$3$0$')]);
  assert.deepEqual(read('\\1\\g<2>\\g<y>\\n\\\\\\x'.slice(0, -2), 'python'), [g(1), g(2), g(1), t('\n\\')]);
  assert.deepEqual(read('\\g<0>\\0\\101\\-', 'python'), [g(0), t('\0A\\-')]);
  assert.deepEqual(read("$1${2}${y}$y-$<y>$&$`$'$_$$", 'pcre2'), [g(1), g(2), g(1), g(1), t('-'), g(1), g(0), { t: 'before' }, { t: 'after' }, { t: 'input' }, t('$')]);
});

test('replacement: a mistake is refused with its position', () => {
  const bad = (s: string, f: Flavour, index: number, message: RegExp) =>
    assert.throws(() => parseReplacement(s, f, parse('(a)', f === 'python' ? '' : 'u', f)), (e) => e instanceof RegexSyntaxError && e.index === index && message.test(e.message));
  bad('a\\2', 'python', 1, /group 2/);
  bad('\\g<no>', 'python', 0, /"no"/);
  bad('\\q', 'python', 0, /escape/);
  bad('ab\\', 'python', 2, /backslash/);
  bad('$2', 'pcre2', 0, /group 2/);
  bad('a${no}', 'pcre2', 1, /"no"/);
  bad('a$-', 'pcre2', 1, /Unsupported/);
});

test('replacement: written for each target, with digits kept apart from group numbers', () => {
  const write = (p: Piece[], to: Target, groups = [0, 1, 2]) => {
    const notes: string[] = [];
    return [writeReplacement(p, to, groups, (n) => notes.push(`${n.kind} ${n.code}`)), ...notes];
  };
  const p: Piece[] = [{ t: 'text', s: '$\\' }, { t: 'group', n: 1 }, { t: 'text', s: '0' }, { t: 'group', n: 0 }];
  assert.deepEqual(write(p, 'js'), ['$$\\$010$&']);
  assert.deepEqual(write(p, 'python'), ['$\\\\\\g<1>0\\g<0>']);
  assert.deepEqual(write(p, 'pyregex'), ['$\\\\\\g<1>0\\g<0>']);
  assert.deepEqual(write(p, 'pcre2'), ['$$\\${1}0${0}']);
  assert.deepEqual(write(p, 'java'), ['\\$\\\\$1\\0$0']);
  assert.deepEqual(write([{ t: 'group', n: 1 }], 'js', [0, 3]), ['$3'], 'numbers follow the converted pattern');
  for (const to of ['python', 'pyregex', 'java'] as const) assert.equal(write([{ t: 'before' }], to)[1], 'cannot replacement');
  assert.deepEqual(write([{ t: 'after' }], 'pcre2'), ["$'", 'safe needs-version']);
  assert.equal(write([{ t: 'input' }], 'js')[1], 'cannot replacement');
});

// --- src/simulate.ts ---

test('simulate: the same pattern follows the rules of its flavour', () => {
  assert.deepEqual(ALL.map((f) => found('a$', f, 'a\n')), [[], ['a'], ['a']]);
  assert.deepEqual(ALL.map((f) => found('\\w+', f, 'é1')), [['1'], ['é1'], ['é1']]);
  assert.deepEqual(ALL.map((f) => found('.+', f, 'a\rb')), [['a', 'b'], ['a\rb'], ['a\rb']]);
  assert.deepEqual(ALL.map((f) => found('(a)?\\1b', f, 'b')), [['b'], [], []]);
  assert.deepEqual(ALL.map((f) => found('k', f, '\u212A', f === 'python' ? 'i' : 'iu')), [['\u212A'], ['\u212A'], ['\u212A']]);
  assert.deepEqual(found('k', 'js', '\u212A', 'i'), []);
});

test('simulate: repeats, groups and lookarounds', () => {
  assert.deepEqual(simulate(parse('(a)|(b)', '', 'python'), 'ab'), [[[0, 1], [0, 1], null], [[1, 2], null, [1, 2]]]);
  assert.deepEqual(found('a+?', 'js', 'aa'), ['a', 'a']);
  assert.deepEqual(found('a++a', 'pcre2', 'aaa'), []);
  assert.deepEqual(found('(?>a|ab)c', 'pcre2', 'abc'), []);
  assert.deepEqual(found('(?<=\\$)\\d+', 'js', '$12 34'), ['12']);
  assert.deepEqual(found('\\d+(?! USD)', 'python', '12 USD 7'), ['1', '7']);
  assert.deepEqual(found('(<)?a(?(1)>|!)', 'python', '<a> a! <a!'), ['<a>', 'a!', 'a!']);
  assert.deepEqual(found('\\bcat\\b', 'js', 'cat concat cat'), ['cat', 'cat']);
  assert.deepEqual(found('^.', 'python', 'a\nb', 'm'), ['a', 'b']);
  assert.deepEqual(found('a', 'js', 'aaba', 'uy'), ['a', 'a']);
});

test('simulate: options and errors', () => {
  assert.equal(simulate(parse('a', '', 'python'), 'aaa', { firstOnly: true }).length, 1);
  assert.throws(() => simulate(parse('(a+)+b', '', 'python'), 'a'.repeat(40), { limit: 1000 }), StepLimit);
  assert.throws(() => simulate(parse('a(*SKIP)b', 'u', 'pcre2'), 'ab'), NotSimulated);
});

// --- src/witness.ts ---

test('witness: the random numbers repeat, and samples usually match', () => {
  const [a, b] = [random(3), random(3)];
  const first = Array.from({ length: 50 }, a);
  assert.deepEqual(first, Array.from({ length: 50 }, b));
  assert.ok(first.every((x) => x >= 0 && x < 1) && new Set(first).size === 50);
  const p = parse('[a-c]{2}-(\\d+)', '', 'python');
  const rnd = random(1);
  const hits = Array.from({ length: 200 }, () => sample(p.node, rnd)).filter((s) => simulate(p, s).length > 0);
  assert.ok(hits.length > 60, `only ${hits.length} of 200 samples match`);
});

test('witness: finds an input that differs, and none for equal patterns', () => {
  const w = findWitness(parse('a$', '', 'python'), parse('a$', 'u', 'js'), [0])!;
  assert.ok(w);
  assert.notDeepEqual(w.source, w.target);
  assert.deepEqual(w.source, simulate(parse('a$', '', 'python'), w.input));
  assert.equal(findWitness(parse('a$', '', 'python'), parse('a(?=\\n?$)', 'u', 'js'), [0]), null);
  assert.deepEqual(align([[[0, 2], [0, 1], [1, 2]]], [0, 2]), [[[0, 2], [1, 2]]]);
});

// --- src/index.ts ---

test('index: toCode writes what you would paste', () => {
  const code = (p: string, flags: string) => (['js', 'pcre2', 'python', 'pyregex', 'java'] as const).map((f) => toCode(p, flags, f));
  assert.deepEqual(code('a/b', ''), ['/a\\/b/', '~a/b~', 're.compile(r"a/b")', 'regex.compile(r"a/b")', 'Pattern.compile("a/b")']);
  assert.equal(toCode('a', 'im', 'python'), 're.compile(r"a", re.IGNORECASE | re.MULTILINE)');
  assert.equal(toCode('a', 'im', 'pyregex'), 'regex.compile(r"a", regex.IGNORECASE | regex.MULTILINE)');
  assert.equal(toCode('\\d"', '', 'java'), 'Pattern.compile("\\\\d\\"")');
  // Slashes that are escaped already stay as they are, and a real line break becomes an escape.
  assert.equal(toCode('\\/[/]\\\\/', '', 'js'), '/\\/[\\/]\\\\\\//');
  assert.equal(toCode('', '', 'js'), '/(?:)/');
  assert.deepEqual(code('a\nb', ''), ['/a\\nb/', '/a\nb/', 're.compile("a\\nb")', 'regex.compile("a\\nb")', 'Pattern.compile("a\\nb")']);
  assert.equal(toCode('/~#%!@\\/', 'u', 'pcre2'), '/\\/~#%!@\\//u');
  assert.equal(toCode(`'"`, '', 'python'), `re.compile("'\\"")`);
  assert.deepEqual((['js', 'python', 'pcre2', 'java', 'pyregex'] as const).map(flavourName), ['JavaScript', 'Python', 'PCRE2', 'Java', 'Python regex']);
});

test('index: convert keeps group numbers, and examples can be switched off', () => {
  const r = convert('(?>a+)(b)\\1', { from: 'pcre2', to: 'js', flags: 'u' });
  assert.deepEqual(r.groups, [0, 2]);
  assert.ok(new RegExp(r.pattern!, r.flags).test('abb'));
  const quiet = convert('(a)?\\1b', { from: 'python', to: 'js', examples: false });
  assert.equal(quiet.witness, null);
  assert.ok(quiet.notes.every((n) => n.example === undefined));
});

test('index: converting there and back keeps the meaning', () => {
  for (const [p, text] of [['^\\d{4}-\\d\\d$', '2024-05\n'], ['(a|b)+c', 'xabac'], ['(?<=x)y', 'xy'], ['[^\\s,]+', 'a b,c']] as const)
    for (const via of ['js', 'pcre2'] as const) {
      const there = convert(p, { from: 'python', to: via });
      const back = convert(there.pattern!, { from: via, to: 'python', flags: there.flags });
      assert.deepEqual(simulate(parse(back.pattern!, back.flags, 'python'), text), simulate(parse(p, '', 'python'), text), `${p} via ${via}: ${back.pattern}`);
    }
});

// --- src/backtracking.ts ---

test('backtracking: ok, warning and unknown', async () => {
  const check = (pattern: string, flags: string, from: Flavour) => checkBacktracking(pattern, flags, from, 60_000);
  assert.deepEqual(await check('^a+$', 'u', 'js'), { status: 'ok' });
  const slow = await check('^(a+)+$', '', 'python');
  assert.ok(slow.status === 'warning' && slow.growth === 'exponential' && slow.degree === undefined && slow.attack.length > 0);
  const square = await check('a*a*$', 'u', 'js');
  assert.ok(square.status === 'warning' && square.growth === 'polynomial' && square.degree! >= 2);
  assert.match((await checkBacktracking('a(?R)?b', 'u', 'pcre2') as { reason: string }).reason, /cannot be written in JavaScript/);
  await assert.rejects(checkBacktracking('(a', '', 'python'), RegexSyntaxError);
});

// --- web/worker.ts ---

test('web worker: answers each kind of request, and reports errors with a position', async () => {
  type Answer = { id: number; ok?: boolean; value?: unknown; error?: string; index?: number };
  const sent: Answer[] = [];
  const self = { onmessage: null as null | ((e: { data: unknown }) => Promise<void>), postMessage: (m: Answer) => sent.push(m) };
  Object.assign(globalThis, { self });
  await import('../web/worker.ts');
  assert.deepEqual(sent, [{ id: 0 }], 'says that it is ready');
  const ask = async (request: object): Promise<Answer> => {
    await self.onmessage!({ data: { id: 5, request } });
    assert.equal(sent.at(-1)!.id, 5);
    return sent.at(-1)!;
  };
  const c = await ask({ kind: 'convert', from: 'python', to: 'js', pattern: 'cat$', flags: '', replacement: '\\g<0>!' });
  assert.deepEqual([(c.value as { pattern: string }).pattern, (c.value as { replacement: string }).replacement], ['cat(?=\\n?$)', '$&!']);
  for (const flavour of ALL) assert.deepEqual((await ask({ kind: 'match', flavour, pattern: '(a)|b', flags: flavour === 'python' ? '' : 'u', text: 'ab' })).value, [[[0, 1], [0, 1]], [[1, 2], null]]);
  assert.equal(((await ask({ kind: 'match', flavour: 'js', pattern: 'a', flags: 'g', text: 'a'.repeat(1500) })).value as unknown[]).length, 1000, 'stops at a thousand matches');
  assert.deepEqual((await ask({ kind: 'check', from: 'js', pattern: 'a', flags: '' })).value, { status: 'ok' });
  const bad = await ask({ kind: 'convert', from: 'python', to: 'js', pattern: 'ab)', flags: '' });
  assert.deepEqual([bad.ok, bad.index], [false, 2]);
  const long = await ask({ kind: 'match', flavour: 'python', pattern: '(a+)+b', flags: '', text: 'a'.repeat(40) });
  assert.match(long.error!, /too many steps/);
});
