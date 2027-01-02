/** Compares conversions with the real engines: Node, Python re, PCRE2 and, when they are installed, Java and Python's regex module. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Conversion, type Flavour, type Target, convert, parse } from '../src/index.ts';
import type { EscKind, EscMode, Fold, Node, SetItem } from '../src/ast.ts';
import { itemMatches, variants } from '../src/charset.ts';
import { align } from '../src/witness.ts';
import { corpus, replacements } from './corpus.ts';
import { type Failure, TARGETS, check, randomCases } from './fuzz.ts';
import { type Job, hasJava, hasPyRegex, needsPlainPcre, run, versions } from './harness.ts';

const report = (failures: Failure[]) => failures.slice(0, 10).map((f) => JSON.stringify(f)).join('\n');

test('engines', (t) => {
  t.diagnostic(JSON.stringify(versions()));
  if (!hasJava()) t.diagnostic('No JDK found: conversions to Java are not checked in this run.');
  if (!hasPyRegex()) t.diagnostic('The regex module is not installed for this Python: conversions to and from pyregex are not checked in this run.');
});

test('character lists and case folding match the engines for every code point', (t) => {
  const v = versions();
  const every: string[] = [];
  for (let c = 0; c <= 0x10ffff; c++) if ((c < 0xd800 || c > 0xdfff) && !/\p{Cn}/u.test(String.fromCodePoint(c))) every.push(String.fromCodePoint(c));
  const input = every.join('');
  const offsets: number[] = [];
  every.reduce((at, c, i) => ((offsets[i] = at), at + c.length), 0);
  const expect: [Target, string, string, SetItem][] = [];
  const item = (k: EscKind, mode: EscMode): SetItem => ({ t: 'esc', k, mode, neg: false });
  const newEnough = (engine: string) => Number(v[engine]!.split('.')[0]) >= Number(v.nodeUnicode!.split('.')[0]);
  for (const k of ['d', 'w', 's'] as const) {
    expect.push(['js', `\\${k}`, 'u', item(k, k === 's' ? 'js' : 'ascii')], ['python', `\\${k}`, 'a', item(k, 'ascii')], ['pcre2', `(*UTF)\\${k}`, '', item(k, 'ascii')]);
    if (newEnough('pythonUnicode')) expect.push(['python', `\\${k}`, '', item(k, k === 'd' ? 'uni' : 'py')]);
    if (newEnough('pcre2Unicode')) expect.push(['pcre2', `\\${k}`, 'u', item(k, k === 'd' ? 'uni' : 'pcre')]);
  }
  expect.push(['js', '\\w', 'iu', item('w', 'jsiu')], ['pcre2', '\\h', 'u', item('h', 'uni')], ['pcre2', '\\v', 'u', item('v', 'uni')]);
  if (hasJava()) expect.push(['java', '\\d', '', item('d', 'ascii')], ['java', '\\w', '', item('w', 'ascii')], ['java', '\\s', '', item('s', 'ascii')], ['java', '\\h', '', item('h', 'uni')], ['java', '\\v', '', item('v', 'uni')]);
  if (hasPyRegex()) {
    for (const k of ['d', 'w', 's'] as const) {
      expect.push(['pyregex', `\\${k}`, 'a', item(k, 'ascii')]);
      if (newEnough('pyregexUnicode')) expect.push(['pyregex', `\\${k}`, '', item(k, k === 'd' ? 'uni' : 'pyregex')]);
    }
  }
  const res = run(expect.map(([flavour, p, flags]) => ({ flavour, pattern: `${p}+`, flags, input })));
  expect.forEach(([flavour, p, flags, it], i) => {
    const hit = new Uint8Array(input.length);
    for (const m of res[i]!.matches!) hit.fill(1, ...m[0]!);
    const wrong = every.filter((c, k) => (hit[offsets[k]!] === 1) !== itemMatches(it, c.codePointAt(0)!));
    assert.deepEqual(wrong.slice(0, 5), [], `${flavour} ${p} ${flags}: ${wrong.length} wrong`);
  });

  // Case folding: ask each engine which cased characters match each other.
  const cased = every.filter((c) => c.toLowerCase() !== c || c.toUpperCase() !== c || /\p{Changes_When_Casefolded}/u.test(c));
  const all = cased.join('');
  const folds: [Target, string, Fold, RegExp | null][] = [['js', 'i', 'js', null], ['js', 'iu', 'uni', null]];
  if (hasJava()) folds.push(['java', 'i', 'ascii', null]);
  if (hasPyRegex()) folds.push(['pyregex', 'ia', 'ascii', null]);
  if (hasPyRegex() && newEnough('pyregexUnicode')) folds.push(['pyregex', 'i', 'pyregex', null]);
  if (newEnough('pythonUnicode')) folds.push(['python', 'i', 'py', null]);
  if (newEnough('pcre2Unicode')) folds.push(['pcre2', 'iu', 'uni', null]);
  for (const [flavour, flags, fold] of folds) {
    const list = cased.filter((c) => flags !== 'i' || flavour !== 'js' || c.length === 1);
    const out = run(list.map((c) => ({ flavour, pattern: c, flags, input: all })));
    const wrong = list.filter((c, i) => {
      const got = out[i]!.matches!.map((m) => all.slice(...m[0]!)).sort().join('');
      return got !== variants(c.codePointAt(0)!, fold).map((x) => String.fromCodePoint(x)).filter((x) => cased.includes(x)).sort().join('');
    });
    assert.deepEqual(wrong.slice(0, 5), [], `${flavour} /${flags}: ${wrong.length} wrong`);
  }
  t.diagnostic(`${every.length} code points, ${cased.length} cased characters`);
});

test('java: class names and case rules match the engine for every code point', { skip: !hasJava() }, (t) => {
  const every: string[] = [];
  for (let c = 0; c <= 0x10ffff; c++) if (c < 0xd800 || c > 0xdfff) every.push(String.fromCodePoint(c));
  const input = every.join('');
  const offsets: number[] = [];
  every.reduce((at, c, i) => ((offsets[i] = at), at + c.length), 0);
  const posix = ['Lower', 'Upper', 'ASCII', 'Alpha', 'Digit', 'Alnum', 'Punct', 'Graph', 'Print', 'Blank', 'Cntrl', 'XDigit', 'Space'].map((n) => `\\p{${n}}`);
  const named = ['IsAlphabetic', 'IsLetter', 'IsIdeographic', 'IsLowercase', 'IsUppercase', 'IsTitlecase', 'IsWhite_Space', 'IsControl', 'IsPunctuation', 'IsHex_Digit', 'IsAssigned', 'IsNoncharacter_Code_Point', 'IsDigit', 'IsAlnum', 'IsBlank', 'IsGraph', 'IsPrint', 'IsWord', 'IsJoin_Control', 'javaLowerCase', 'javaUpperCase', 'javaAlphabetic', 'javaIdeographic', 'javaTitleCase', 'javaDigit', 'javaDefined', 'javaLetter', 'javaLetterOrDigit', 'javaSpaceChar', 'javaISOControl', 'javaWhitespace', 'LD', 'L1', 'all', 'LC', 'C', 'L', 'gc=M'].map((n) => `\\p{${n}}`);
  const list = [...[...posix, ...named, '\\h', '\\V', '.'].map((p) => [p, ''] as const), ...[...posix, '\\w', '\\d', '\\s', '\\W'].map((p) => [p, 'U'] as const), ['.', 'd'] as const];
  const res = run([['\\p{Cn}', ''] as const, ...list].map(([p, flags]) => ({ flavour: 'java' as const, pattern: `(?:${p})+`, flags, input })));
  const hits = res.map((r) => {
    const h = new Uint8Array(input.length);
    for (const m of r.matches!) h.fill(1, ...m[0]!);
    return h;
  });
  list.forEach(([p, flags], i) => {
    const n = parse(p, flags, 'java').node;
    const wrong = every.filter((c, k) => {
      if (hits[0]![offsets[k]!]) return false; // not assigned in this Java's Unicode version
      const cp = c.codePointAt(0)!;
      return (n.t === 'set' ? n.items.some((it) => itemMatches(it, cp)) !== n.neg : cp !== 10) !== (hits[i + 1]![offsets[k]!] === 1);
    });
    // Unicode changes a few existing characters from version to version. U+0295 moved between "lowercase letter" and "other letter".
    assert.ok(wrong.length <= 60 && wrong.every((c) => c > '\u02ff' || c === '\u0295'), `${p} ${flags}: ${wrong.length} wrong, such as ${wrong.slice(0, 5)}`);
  });

  const known = every.filter((_, k) => !hits[0]![offsets[k]!]);
  const cased = known.filter((c) => c.toLowerCase() !== c || c.toUpperCase() !== c);
  const all = cased.join('');
  const out = run(cased.map((c) => ({ flavour: 'java' as const, pattern: c, flags: 'iu', input: all })));
  const wrong = cased.filter((c, i) => {
    const got = out[i]!.matches!.map((m) => all.slice(...m[0]!)).sort().join('');
    const want = c === 'ß' ? ['ß'] : variants(c.codePointAt(0)!, 'java').map((x) => String.fromCodePoint(x)).filter((x) => cased.includes(x));
    return got !== want.sort().join('');
  });
  assert.deepEqual(wrong, [], 'case rules with iu');
  t.diagnostic(`${list.length} classes and ${cased.length} cased characters`);
});

test('regex module: class names match the engine for every code point', { skip: !hasPyRegex() }, (t) => {
  const every: string[] = [];
  for (let c = 0; c <= 0x10ffff; c++) if (c < 0xd800 || c > 0xdfff) every.push(String.fromCodePoint(c));
  const input = every.join('');
  const offsets: number[] = [];
  every.reduce((at, c, i) => ((offsets[i] = at), at + c.length), 0);
  const posix = ['alnum', 'alpha', 'ascii', 'blank', 'cntrl', 'digit', 'graph', 'lower', 'print', 'punct', 'space', 'upper', 'word', 'xdigit'].map((n) => `[[:${n}:]]`);
  const named = ['L', 'Lu', 'LC', 'Nd', 'Alphabetic', 'White_Space', 'Lowercase', 'Greek', 'IsGreek', 'sc=Latin', 'scx=Grek', 'gc=P', 'Any', 'ASCII', 'Alnum', 'Word', 'XDigit'].map((n) => `\\p{${n}}`);
  const list = [...[...posix, ...named, '\\h', '\\W', '[^\\d\\s]', '.'].map((p) => [p, ''] as const), ...['\\p{Lu}', '[[:lower:]]', '\\w'].map((p) => [p, 'i'] as const), ...['[\\w--\\d]', '[\\p{L}&&[a-zé]]', '[\\p{L}~~[a-z0-9]]', '[^[a-z]||\\s]'].map((p) => [p, 'V'] as const)];
  const res = run([['\\p{Cn}', ''] as const, ...list].map(([p, flags]) => ({ flavour: 'pyregex' as const, pattern: `(?:${p})+`, flags, input })));
  const hits = res.map((r) => {
    const h = new Uint8Array(input.length);
    for (const m of r.matches!) h.fill(1, ...m[0]!);
    return h;
  });
  /** Whether this tree of one class matches the character. */
  const hit = (n: Node, cp: number): boolean => {
    if (n.t === 'set') return n.items.some((it) => itemMatches(it, cp)) !== n.neg;
    if (n.t === 'never') return false;
    if (n.t === 'dot') return cp !== 10;
    if (n.t === 'alt') return n.items.some((x) => hit(x, cp));
    if (n.t === 'seq') return n.items.every((x) => hit(x, cp));
    if (n.t === 'look') return hit(n.body, cp) !== n.neg;
    throw new Error(`unexpected ${n.t}`);
  };
  list.forEach(([p, flags], i) => {
    const n = parse(p, flags, 'pyregex').node;
    const wrong = every.filter((c, k) => !hits[0]![offsets[k]!] && !/\p{Cn}/u.test(c) && hit(n, c.codePointAt(0)!) !== (hits[i + 1]![offsets[k]!] === 1));
    // As above: Unicode changes a few existing characters from version to version.
    assert.ok(wrong.length <= 60 && wrong.every((c) => c > '\u02ff' || c === '\u0295'), `${p} ${flags}: ${wrong.length} wrong, such as ${wrong.slice(0, 5)}`);
  });
  t.diagnostic(`${list.length} classes`);
});

test('corpus: no silent difference in any direction', (t) => {
  const v = versions();
  // Script lists change between Unicode versions, so compare them only on engines as new as Node.
  const current = [v.pcre2Unicode!, ...(v.javaUnicode ? [v.javaUnicode] : []), ...(v.pyregexUnicode ? [v.pyregexUnicode] : [])].every((u) => Number(u.split('.')[0]) >= Number(v.nodeUnicode!.split('.')[0]));
  const { failures, stats } = check(corpus.filter((c) => (c.from !== 'java' || hasJava()) && (c.from !== 'pyregex' || hasPyRegex())).filter((c) => current || !/Greek/.test(c.pattern)), 12, 1);
  t.diagnostic(`${corpus.length} corpus patterns: ${JSON.stringify(stats)}`);
  assert.equal(failures.length, 0, report(failures));
});

test('random patterns: no silent difference in any direction', (t) => {
  const { failures, stats } = check(randomCases(1000, 42), 8, 42);
  t.diagnostic(JSON.stringify(stats));
  assert.equal(failures.length, 0, report(failures));
});

test('every example shown to the user really shows a difference', (t) => {
  const seen = new Map<string, { from: Flavour; to: Target; r: Conversion }>();
  const jobs: Job[] = [];
  const checks: { label: string; groups: number[] }[] = [];
  const pair = (label: string, from: Flavour, to: Target, a: { pattern: string; flags: string }, b: { pattern: string; flags: string }, input: string, groups: number[]) => {
    jobs.push({ flavour: from, ...a, input, noAutoPossess: needsPlainPcre(from, a.pattern) }, { flavour: to, ...b, input });
    checks.push({ label, groups });
  };
  /** These notes are about mistakes of the regex module. Newer versions no longer make the first two, and may have mended the others. */
  const mended = Number(versions().pyregex?.split('.')[0] ?? 0) >= 2027 ? ['loop-backreference', 'optional-conditional', 'property-case', 'scoped-case'] : [];
  let witnesses = 0;
  let needed = 0;
  for (const c of corpus)
    for (const to of TARGETS) {
      if ((c.from === 'java' && !hasJava()) || (c.from === 'pyregex' && !hasPyRegex())) continue;
      if (to === c.from) continue;
      let r: Conversion;
      try {
        r = convert(c.pattern, { from: c.from, to, flags: c.flags });
      } catch {
        continue; // invalid in this flavour; covered by the corpus test
      }
      if (r.pattern !== null && r.notes.some((n) => n.kind === 'differs')) needed++;
      if (r.witness && !r.notes.every((n) => n.kind !== 'differs' || mended.includes(n.code))) {
        witnesses++;
        pair(`witness for ${c.from} /${c.pattern}/${c.flags} > ${to}`, c.from, to, c, { pattern: r.pattern!, flags: r.flags }, r.witness.input, r.groups);
      }
      for (const n of r.notes) {
        const key = `${c.from}>${to} ${n.code} ${n.example?.pattern} ${n.example?.input}`;
        if (n.kind === 'differs' && !['renamed-group', 'duplicate-name'].includes(n.code)) assert.ok(n.example, `${key} has no example`);
        if (!n.example || seen.has(key) || mended.includes(n.code)) continue;
        seen.set(key, { from: c.from, to, r });
        const e = n.example;
        // Extra groups shift the numbers, which only shows when the raw numbering is compared.
        pair(`example ${key}`, c.from, to, e, { pattern: e.toPattern, flags: e.toFlags }, e.input, []);
      }
    }
  const res = run(jobs);
  const wrong: string[] = [];
  checks.forEach(({ label, groups }, i) => {
    const a = res[2 * i]!;
    const b = res[2 * i + 1]!;
    if (!a.matches || !b.matches) return void wrong.push(`${label}: ${a.error ?? b.error}`);
    if (JSON.stringify(a.matches) === JSON.stringify(groups.length ? align(b.matches, groups) : b.matches)) wrong.push(label);
  });
  t.diagnostic(`${seen.size} distinct examples and ${witnesses} whole-pattern inputs checked (${needed} conversions carry a "differs" note)`);
  assert.deepEqual(wrong, []);
});

test('replacement strings give the same output', () => {
  const jobs: Job[] = [];
  const labels: string[] = [];
  const blocked: string[] = [];
  for (const c of replacements)
    for (const to of TARGETS) {
      if (c.from === 'java' && !hasJava()) continue;
      if (to === c.from) continue;
      const r = convert(c.pattern, { ...c, to });
      if (r.replacement === null || r.pattern === null) {
        blocked.push(`${c.from}>${to} ${c.replacement}`);
        continue;
      }
      if (/\$[`'&]/.test(c.from === 'pcre2' ? c.replacement : to === 'pcre2' ? r.replacement : '') && Number(versions().pcre2!.split(/[. ]/)[1]) < 45) continue; // newer syntax
      jobs.push({ flavour: c.from, ...c }, { flavour: to, pattern: r.pattern, flags: r.flags, input: c.input, replacement: r.replacement });
      labels.push(`${c.from}>${to} ${c.replacement} => ${r.replacement}`);
    }
  const res = run(jobs);
  labels.forEach((label, i) => {
    assert.equal(res[2 * i]!.error, undefined, label);
    assert.deepEqual(res[2 * i + 1], res[2 * i], label);
  });
  assert.deepEqual(blocked, ["js>python [$`|$']", ...(hasJava() ? ["js>java [$`|$']"] : []), ...(hasPyRegex() ? ["js>pyregex [$`|$']"] : [])]);
});
