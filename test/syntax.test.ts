/**
 * Valid and invalid syntax. The parser must accept and reject the same
 * patterns as the real engines, and every converted pattern must compile.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { type Flavour, RegexSyntaxError, convert, parse } from '../src/index.ts';
import { type Job, hasJava, hasPyRegex, run, versions } from './harness.ts';

// Every ASCII punctuation mark, doubled and at both ends of a class, with a
// shorthand that forces the class to be split up when it is converted.
const marks = [...'!"#$%&\'()*+,-./:;<=>?@[]^_`{|}~'].map((c) => (/[\]^\\[-]/.test(c) ? `\\${c}` : c));
const classes = marks.flatMap((c) => [`[${c}${c}]`, `[${c}${c}\\W]`, `[^${c}${c}\\W]`, `[${c}a${c}\\W]`, `[^${c}a${c}\\W\\s]`, `[${c}${c}\\d]{0,2}`]);

// One pattern per line; an empty line is the empty pattern.
const patterns = [...readFileSync(new URL('./syntax.txt', import.meta.url), 'utf8').replace(/\n$/, '').split('\n'), ...classes];

/** Syntax that changed between engine versions. This tool follows the newest one. */
const changed = (from: Flavour, pattern: string): boolean =>
  (from === 'python' && minor('python') < 14 && ['\\z', '(b)(?(+1)a)'].includes(pattern)) ||
  (from === 'pcre2' && minor('pcre2') < 45 && ['\\x', '\\xg', '[\\x]', `(?<${'a'.repeat(35)}>b)`].includes(pattern));
const v = versions();
const minor = (engine: string) => Number(v[engine]!.split(/[. ]/)[1]);

const sources: [Flavour, string][] = [['js', ''], ['js', 'u'], ['js', 'iu'], ['python', ''], ['python', 'x'], ['python', 'ia'], ['pcre2', ''], ['pcre2', 'u'], ['pcre2', 'ux'], ['pcre2', 'iu'],
  ...(hasPyRegex() ? ([['pyregex', ''], ['pyregex', 'x'], ['pyregex', 'ia'], ['pyregex', 'V']] as [Flavour, string][]) : [])];

test('syntax: the same patterns are valid here and in the engines, and all output compiles', (t) => {
  const wrong: string[] = [];
  const out: { label: string; job: Job }[] = [];
  let invalid = 0;
  for (const [from, flags] of sources) {
    const real = run(patterns.map((pattern) => ({ flavour: from, pattern, flags, input: '' })));
    patterns.forEach((pattern, i) => {
      if (changed(from, pattern)) return;
      const label = `${from} /${pattern}/${flags}`;
      const error = real[i]!.error;
      if (error?.startsWith('internal error')) return; // a crash in the regex module says nothing about the pattern
      try {
        const parsed = parse(pattern, flags, from);
        // Refused constructs are not checked any further, so an engine may call them invalid.
        if (error && !parsed.notes.some((n) => n.kind === 'cannot')) wrong.push(`${label} accepted, but the engine says: ${error}`);
      } catch (e) {
        if (!(e instanceof RegexSyntaxError)) throw e;
        invalid++;
        if (!error) wrong.push(`${label} rejected, but the engine accepts it: ${e.message}`);
        return;
      }
      if (error) return;
      for (const to of ['js', 'python', 'pcre2', ...(hasJava() ? (['java'] as const) : []), ...(hasPyRegex() ? (['pyregex'] as const) : [])] as const) {
        if (to === from) continue;
        const r = convert(pattern, { from, to, flags, examples: false });
        if (r.pattern !== null) out.push({ label: `${label} > ${to} /${r.pattern}/${r.flags}`, job: { flavour: to, pattern: r.pattern, flags: r.flags, input: '' } });
      }
    });
  }
  run(out.map((o) => o.job)).forEach((r, i) => { if (r.error && r.error !== 'time limit') wrong.push(`${out[i]!.label} does not compile: ${r.error}`); });
  t.diagnostic(`${patterns.length} patterns in ${sources.length} modes: ${invalid} invalid, ${out.length} conversions compiled`);
  assert.deepEqual(wrong, []);
});
