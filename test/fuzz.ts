/**
 * Random patterns, converted in every direction and run on the real engines.
 *   node test/fuzz.ts [patterns per flavour] [seed]
 * Fails when a conversion without a "differs" note gives a different result,
 * when a converted pattern does not compile, or when the simulator disagrees
 * with the real engine.
 */
import { type Conversion, type Flavour, type Match, NotSimulated, type Parsed, RegexSyntaxError, StepLimit, type Target, convert, parse, simulate } from '../src/index.ts';
import { staleGroups } from '../src/generate.ts';
import { align, random, sample } from '../src/witness.ts';
import { type Job, type Result, hasJava, hasPyRegex, needsPlainPcre, round, run, versions } from './harness.ts';

/** Java is checked when a JDK is installed. */
const ALL: Flavour[] = ['js', 'python', 'pcre2', ...(hasJava() ? (['java'] as const) : []), ...(hasPyRegex() ? (['pyregex'] as const) : [])];
export const TARGETS: Target[] = ALL;

const generator = (flavour: Flavour, rnd: () => number) => {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const js = flavour === 'js';
  const pcre = flavour === 'pcre2';
  const java = flavour === 'java';
  const rx = flavour === 'pyregex';
  let groups = 0;
  let closed: number[] = [];
  let names: string[] = [];
  const chars = ['a', 'b', 'c', 'k', 's', 'i', '1', '_', ' ', '-', '\\n', '\\t', '\\.', '\\r', 'é', 'K', '\\x41', 'ß', ',', '\\-', '#', '/', '"', js || !pcre ? '\\u2028' : '\\x{2028}', '😀', ...(java ? ['\\cA', '\\0101', '\\e', '\\x{e9}'] : [])];
  const esc = ['\\d', '\\w', '\\s', '\\D', '\\W', '\\S', ...(pcre || java ? ['\\h', '\\v', '\\H', '\\V'] : [])];
  let sets = false; // this pattern has the v flag
  /** A class with the v flag: a union, or operands joined by && or --. */
  const vSet = (d: number): string => {
    const single = [() => pick(['a', 'k', 's', 'b', '1', '_', 'é', '\\n', '\\]', '\\-', '\\&', '\\u{1F600}']), () => pick(esc), () => pick(['\\p{L}', '\\p{Nd}', '\\P{L}', '\\p{Script=Greek}']), () => pick(['\\q{ab|a}', '\\q{1}', '\\q{ss|a|}', '\\q{abc|b_}']), ...(d > 0 ? [() => vSet(d - 1), () => vSet(d - 1)] : [])];
    const n = 1 + Math.floor(rnd() * 3);
    const op = pick(['', '', '--', '&&']);
    const parts = Array.from({ length: n }, () => pick(op ? single : [...single, () => pick(['a-c', 'a-z', 'A-Z', '0-9', 'à-ý'])])());
    const s = parts.join(op);
    return `[${rnd() < 0.25 && !s.includes('\\q') ? '^' : ''}${s}]`;
  };
  /** A Java class: members side by side, nested classes, and && between groups of them. */
  const javaSet = (d: number): string => {
    const member = (): string => pick([() => pick(['a', 'k', 's', 'b', '1', '_', 'é', '\\n', '\\]', '-', '^', 'a-c', 'a-z', 'A-Z', '0-9', 'à-ý', 'ß', 'ſ-ƀ']), () => pick(esc), () => pick(['\\p{L}', '\\P{L}', '\\p{Alpha}', '\\p{Punct}', '\\p{IsGreek}', '\\p{Alnum}', '\\p{Space}']), ...(d > 0 ? [() => javaSet(d - 1), () => javaSet(d - 1)] : [])])();
    const union = () => 'x' + Array.from({ length: 1 + Math.floor(rnd() * 2.5) }, member).join('');
    return `[${rnd() < 0.25 ? '^' : ''}${union()}${rnd() < 0.3 ? `&&${union()}` : ''}${rnd() < 0.1 ? `&&${union()}` : ''}]`;
  };
  /** A class of the regex module in version 1: members side by side, then operators between them. */
  const rxSet = (d: number): string => {
    const member = (): string => pick([() => pick(['a', 'k', 's', 'b', '1', '_', 'é', '\\n', '\\]', 'a-c', 'a-z', 'A-Z', '0-9', 'à-ý']), () => pick(esc), () => pick(['\\p{L}', '\\P{L}', '[:alpha:]', '[:^digit:]', '\\p{Greek}', '\\h']), ...(d > 0 ? [() => rxSet(d - 1), () => rxSet(d - 1)] : [])])();
    const union = () => Array.from({ length: 1 + Math.floor(rnd() * 2) }, member).join('');
    let s = union();
    while (rnd() < 0.3) s += pick(['&&', '--', '||', '~~']) + union();
    return `[${rnd() < 0.25 ? '^' : ''}${s}]`;
  };
  const cls = (): string => {
    if (sets) return rx ? rxSet(2) : vSet(2);
    if (java && rnd() < 0.5) return javaSet(2);
    const n = 1 + Math.floor(rnd() * 3);
    let s = '';
    for (let i = 0; i < n; i++) s += pick([() => pick(['a-c', 'a-z', 'A-Z', '0-9', 'k', 's', 'b', '1', '_', '.', 'é', '\\n', '\\]', '\\\\', 'à-ý', '^', '&', '[' , ' ']), () => pick(esc), ...(pcre ? [() => pick(['[:alpha:]', '[:digit:]', '[:^space:]', '[:word:]', '[:lower:]', '[:punct:]', '[:alnum:]', '[:xdigit:]', '[:print:]', '[:upper:]'])] : rx ? [() => pick(['[:alpha:]', '[:^digit:]', '[:punct:]', '[:alnum:]', '[:xdigit:]', '\\p{Greek}', '\\h', '\\p{L}'])] : [])])();
    return `[${rnd() < 0.3 ? '^' : s.startsWith('^') ? 'x' : ''}${s}]`;
  };
  const atom = (d: number): string => {
    const r = rnd();
    if (r < 0.38 || d <= 0) return pick(chars);
    if (r < 0.46) return '.';
    if (r < 0.56) return pick(esc);
    if (r < 0.58 && flavour !== 'python') return pick(java ? ['\\p{IsGreek}', '\\P{IsGreek}', '\\p{L}'] : js ? ['\\p{sc=Greek}', '\\P{sc=Greek}', '\\p{L}'] : ['\\p{Greek}', '\\P{Greek}', '\\p{L}']);
    if (r < 0.66) return cls();
    if (r < 0.8) {
      const n = ++groups;
      const named = rnd() < 0.15;
      const name = `n${n}`;
      const body = alt(d - 1);
      closed.push(n);
      if (named) names.push(name);
      return `(${named ? (flavour === 'python' || rx ? `?P<${name}>` : `?<${name}>`) : ''}${body})`;
    }
    if (r < 0.86) return `(?:${alt(d - 1)})`;
    if (r < 0.9 && !js) return `(?>${alt(d - 1)})`;
    if (r < 0.94 && closed.length) {
      if (names.length && rnd() < 0.3) return flavour === 'python' || rx ? `(?P=${pick(names)})` : `\\k<${pick(names)}>`;
      return `(?:\\${pick(closed)})`;
    }
    if (r < 0.96 && !js) return `(?${pick(['i', 's', 'm', 'i', 'im'])}${rnd() < 0.3 ? '-' + pick(['s', 'i']) : ''}:${alt(d - 1)})`.replace(/\?(i|s|m|im)-\1/, '?$1');
    if (r < 0.975 && !js && !java && closed.length) return `(?(${pick(closed)})${pick(chars)}|${pick(chars)})`;
    if (pcre && rnd() < 0.3) return pick([() => `(?${1 + Math.floor(rnd() * (groups + 1))})`, () => `(?${1 + Math.floor(rnd() * Math.max(groups, 1))})`, () => '(?R)?', () => '\\X', () => '\\K', () => (groups++, closed.push(groups), '(?|(a)|(b))'), () => pick(['(*F)', '(*SKIP)', '(*PRUNE)'])])();
    if (pcre && rnd() < 0.5) return pick(['\\R', '\\N', '\\p{L}', '\\p{Lu}', '\\P{Nd}', '\\Qa.b\\E', '(?i)', '(?s)', '(?a)']);
    if (rx && rnd() < 0.6) return pick([() => `(?${1 + Math.floor(rnd() * Math.max(groups, 1))})`, () => '(?R)?', () => '\\X', () => '\\K', () => (groups++, closed.push(groups), '(?|(a)|(b))'), () => pick(['(*F)', '(*SKIP)', '(*PRUNE)']), () => '(?<d>a|1)', () => pick(['(?i)', '(?s)', '(?a)', '(?-i)']), () => pick(['\\R', '\\h', '\\p{L}', '\\p{Lu}', '\\P{Nd}', '\\p{Greek}', '\\p{^L}', '\\N']), () => pick(['\\g<1>', '\\1'])])();
    if (java && rnd() < 0.5) return pick(['\\R', '\\p{L}', '\\P{Nd}', '\\Qa.b\\E', '(?i)', '(?s)', '(?iu)', '(?U)', '(?d)', '\\p{Lower}', '\\p{Alnum}', '\\p{IsAlphabetic}', '\\p{Print}', '\\p{Punct}', '\\p{javaLetter}', '\\p{Graph}', '\\X']);
    return pick(chars);
  };
  const zero = (d: number): string =>
    pick([() => '^', () => '$', () => '\\b', () => '\\B', () => `(?=${alt(d - 1)})`, () => `(?!${alt(d - 1)})`, () => `(?<=${pick(['a', 'ab', '\\w', '^', '[ab]c', 'a|bc', '\\b.', '(a)'])})`, () => `(?<!${pick(['a', 'ab', '\\s', '^', 'k|1'])})`, ...(js ? [] : [() => '\\A', () => '\\Z']), ...(pcre || java || rx ? [() => '\\z'] : []), ...(rx ? [() => '\\m', () => '\\M', () => `(?<=${alt(1)})`] : [])])().replace('((a))', () => (groups++, closed.push(groups), '((a))'));
  const quant = (): string => pick(['*', '+', '?', '{2}', '{1,2}', '{0,2}', '{1,}', '*', '+', '?']) + pick(['', '', '', '?', js ? '' : '+']);
  const seq = (d: number): string => {
    const n = 1 + Math.floor(rnd() * 3.5);
    let s = '';
    for (let i = 0; i < n; i++) {
      if (rnd() < 0.14) {
        s += zero(d);
        continue;
      }
      const before = groups;
      let a = atom(d);
      if (rnd() < 0.35 && !/^\(\?[a-zU]+\)$/.test(a) && before >= 0) a += quant();
      s += a;
    }
    return s;
  };
  const alt = (d: number): string => {
    let s = rnd() < 0.05 ? '' : seq(d);
    while (rnd() < 0.18) s += `|${rnd() < 0.1 ? '' : seq(d)}`;
    return s;
  };
  return (): { pattern: string; flags: string } => {
    groups = 0;
    closed = [];
    names = [];
    sets = (js || rx) && rnd() < 0.2;
    const pattern = alt(3);
    const letters = js ? ['i', 'm', 's', 'u', 'u', 'y'] : flavour === 'python' ? ['i', 'm', 's', 'a', 'x'] : java ? ['i', 'm', 's', 'd', 'u', 'x', 'U'] : rx ? ['i', 'm', 's', 'a', 'x'] : ['i', 'm', 's', 'u', 'u', 'u', 'D', 'U', 'A', 'x'];
    let flags = '';
    for (const f of letters) if (!flags.includes(f) && rnd() < (f === 'u' ? 0.5 : f === 'i' ? 0.35 : f === 'x' || f === 'U' || f === 'A' || f === 'y' ? 0.06 : 0.2)) flags += f;
    return { pattern, flags: !sets ? flags : rx ? `${flags}V` : `${flags.replace('u', '')}v` };
  };
};

/** Before Python 3.14, \B did not match in an empty string. The tool follows 3.14. */
/** PCRE2 10.43 knows fewer accent marks as Greek, and its \X joins two emoji that stand side by side. */
const oldPcre = Number(versions().pcre2!.split(/[. ]/)[1]) < 45;
const olderData = (pattern: string, s: string): boolean => oldPcre && ((/Greek/.test(pattern) && /\p{M}/u.test(s)) || (/\\X/.test(pattern) && /\p{ExtPict}{2}/u.test(s)));
const oldPython = Number(versions().python!.split('.')[1]) < 14;

/** Java 17 and older throw on a case-insensitive backreference to text outside the BMP. The tool says so in a note. */
const oldJava = hasJava() && Number(versions().java!.split('.')[0]) < 21;

const text = (m: Match[]) => JSON.stringify(m.map((x) => x.map((s) => s && s.map(round))));

export type Failure = { kind: string; from: Flavour; pattern: string; flags: string; to?: Target; toPattern?: string; toFlags?: string; input?: string; expected?: string; got?: string };
export type Stats = Record<string, number>;

/** Checks a list of patterns against the engines. Shared by the fuzzer and the corpus test. */
export const check = (cases: { from: Flavour; pattern: string; flags: string; inputs?: string[] }[], inputsEach: number, seed: number): { failures: Failure[]; stats: Stats } => {
  const rnd = random(seed);
  const failures: Failure[] = [];
  const stats: Stats = {};
  const bump = (k: string, by = 1) => (stats[k] = (stats[k] ?? 0) + by);
  const probe = run(cases.map((c) => ({ flavour: c.from, pattern: c.pattern, flags: c.flags, input: '' })));
  const jobs: Job[] = [];
  const after: ((r: Result[]) => void)[] = [];
  const add = (...js: Job[]): number => jobs.push(...js) - js.length;

  cases.forEach((c, idx) => {
    const base = { from: c.from, pattern: c.pattern, flags: c.flags };
    const sourceError = probe[idx]!.error;
    let src;
    try {
      src = parse(c.pattern, c.flags, c.from);
    } catch (e) {
      if (!(e instanceof RegexSyntaxError)) failures.push({ kind: 'crash', ...base, got: (e as Error).stack });
      else if (!sourceError) failures.push({ kind: 'parser rejected a valid pattern', ...base, got: e.message });
      bump('invalid source');
      return;
    }
    if (sourceError && !src.notes.some((n) => n.kind === 'cannot')) {
      if (!/match limit|internal error/.test(sourceError)) failures.push({ kind: 'parser accepted an invalid pattern', ...base, got: sourceError });
      return;
    }
    if (sourceError) return;
    bump(`patterns ${c.from}`);
    const known = src.notes.every((n) => n.kind !== 'cannot');
    const inputs = new Set(c.inputs ?? []);
    for (let i = 0; i < inputsEach; i++) inputs.add(sample(src.node, rnd).slice(0, 24));
    // Skip inputs that need a lot of backtracking: the real engines have no time limit here.
    const quick = (p: Parameters<typeof simulate>[0], s: string) => {
      try {
        simulate(p, s, { limit: 20_000 });
        return true;
      } catch (e) {
        if (e instanceof NotSimulated) return true;
        if (e instanceof StepLimit) return false;
        throw e;
      }
    };
    // PCRE2 (10.49) does not add a combining mark to a flag emoji, and goes back over \\X* in whole characters even when the match began inside one.
    const markedFlag = (s: string) => ['pcre2', 'pyregex'].includes(src.flavour) && /\\X/.test(c.pattern) && /\p{RI}[\p{M}\u200d]|\u200d/u.test(s) && !c.inputs?.includes(s);
    const quirk = src.notes.some((n) => n.code === 'v-ignore-case'); // V8 differs from the specification here, and the simulator follows the latter
    // Two mistakes in older versions of the regex module, which notes name.
    const oldNotes = ['loop-backreference', 'optional-conditional'];
    const older = (pattern: string, flags: string) => convert(pattern, { from: 'pyregex', to: 'pcre2', flags, examples: false }).notes.some((n) => oldNotes.includes(n.code));
    const oldRx = c.from === 'pyregex' && older(c.pattern, c.flags);
    const list = [...inputs].filter((s) => !markedFlag(s) && !olderData(c.pattern, s) && !(oldPython && s === '' && c.from === 'python' && c.pattern.includes('\\B')) && (!known || quick(src, s)) && !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s));
    const sourceAt = list.map((input) => add({ flavour: c.from, pattern: c.pattern, flags: c.flags, input, noAutoPossess: needsPlainPcre(c.from, c.pattern) }));

    // Java can leave text in a group that did not match, and it can look at half an emoji. Notes say both.
    const javaQuirk = (p: Parsed, s: string) => p.flavour === 'java' && (staleGroups(p.node, true).length > 0 || (/[\u{10000}-\u{10ffff}]/u.test(s) && p.lastAstral === -1));
    if (known && !quirk && !oldRx)
      list.forEach((input, i) => {
        if (javaQuirk(src, input)) return;
        let sim: string;
        try {
          sim = text(simulate(src, input));
        } catch (e) {
          if (e instanceof StepLimit || e instanceof NotSimulated) return;
          throw e;
        }
        after.push((r) => {
          const real = r[sourceAt[i]!]!;
          bump('simulator checks');
          if (real.error) return;
          if (JSON.stringify(real.matches) !== sim) failures.push({ kind: 'simulator', ...base, input, expected: JSON.stringify(real.matches), got: sim });
        });
      });

    for (const to of TARGETS) {
      if (to === c.from) continue;
      let r: Conversion;
      try {
        r = convert(c.pattern, { from: c.from, to, flags: c.flags, examples: false });
      } catch (e) {
        failures.push({ kind: 'crash', ...base, to, got: (e as Error).stack });
        continue;
      }
      const way = `${c.from}>${to}`;
      if (r.pattern === null) {
        bump(`${way} cannot`);
        continue;
      }
      const differs = r.notes.some((n) => n.kind === 'differs');
      bump(`${way} ${differs ? 'differs' : 'safe'}`);
      const target = { toPattern: r.pattern, toFlags: r.flags };
      let parsedTarget: Parsed | null = null;
      try {
        parsedTarget = parse(r.pattern, r.flags, to);
      } catch (e) {
        failures.push({ kind: 'converted pattern is not valid', ...base, to, ...target, got: (e as Error).message });
        continue;
      }
      list.forEach((input, i) => {
        if (parsedTarget && !quick(parsedTarget, input)) return void bump('skipped slow inputs');
        const at = add({ flavour: to, pattern: r.pattern!, flags: r.flags, input });
        let sim: string | null = null;
        try {
          if (parsedTarget && !javaQuirk(parsedTarget, input) && !(to === 'pyregex' && r.notes.some((n) => oldNotes.includes(n.code))) && !(to === 'pcre2' && /\\X/.test(r.pattern!) && /\p{RI}/u.test(input))) sim = text(simulate(parsedTarget, input));
        } catch {
          // too slow
        }
        after.push((res) => {
          const a = res[sourceAt[i]!]!;
          const b = res[at]!;
          if (b.error) {
            if (!/limit|out of memory|timed out/.test(b.error) && !(to === 'java' && oldJava && /index \d+, ?length \d+/.test(b.error))) failures.push({ kind: 'converted pattern does not compile', ...base, to, ...target, input, got: b.error });
            return;
          }
          if (sim !== null && sim !== JSON.stringify(b.matches) && !(to === 'pyregex' && older(r.pattern!, r.flags))) failures.push({ kind: 'simulator', from: to as Flavour, pattern: r.pattern!, flags: r.flags, input, expected: JSON.stringify(b.matches), got: sim });
          if (a.error) return;
          bump(`${way} comparisons`);
          const want = JSON.stringify(a.matches);
          const got = JSON.stringify(align(b.matches!, r.groups));
          if (want !== got) {
            if (differs) bump(`${way} differences that were announced`);
            else failures.push({ kind: 'silent difference', ...base, to, ...target, input, expected: want, got });
          }
        });
      });
    }
  });
  const results: Result[] = [];
  for (let i = 0; i < jobs.length; i += 60000) results.push(...run(jobs.slice(i, i + 60000)));
  for (const f of after) f(results);
  return { failures, stats };
};

/** `count` random patterns for each source flavour. */
export const randomCases = (count: number, seed: number): { from: Flavour; pattern: string; flags: string }[] => {
  const rnd = random(seed);
  return ALL.flatMap((from) => {
    const next = generator(from, rnd);
    return Array.from({ length: count }, () => ({ from, ...next() }));
  });
};

if (process.argv[1] === import.meta.filename) {
  const seed = Number(process.argv[3] ?? 1);
  const { failures, stats } = check(randomCases(Number(process.argv[2] ?? 2000), seed), 8, seed);
  console.log(stats);
  const kinds = new Map<string, Failure[]>();
  for (const f of failures) kinds.set(`${f.kind} ${f.from}${f.to ? '>' + f.to : ''}`, [...(kinds.get(`${f.kind} ${f.from}${f.to ? '>' + f.to : ''}`) ?? []), f]);
  for (const [k, fs] of kinds) {
    console.log(`\n## ${k}: ${fs.length}`);
    fs.sort((a, b) => a.pattern.length + (a.input?.length ?? 0) - b.pattern.length - (b.input?.length ?? 0));
    for (const f of fs.slice(0, Number(process.argv[4] ?? 5))) console.log(`  /${f.pattern}/${f.flags}${f.toPattern !== undefined ? ` => /${f.toPattern}/${f.toFlags}` : ''}  ${f.input !== undefined ? JSON.stringify(f.input) : ''} want ${f.expected ?? ''} got ${f.got ?? ''}`);
  }
  process.exitCode = failures.length ? 1 : 0;
}
