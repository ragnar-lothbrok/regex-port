import { type Example, type Flavour, type Note, type Parsed, type Span, type Target, RegexSyntaxError } from './ast.ts';
import { type Draft, flavourName, generate } from './generate.ts';
import { parse } from './parse.ts';
import { parseReplacement, writeReplacement } from './replacement.ts';
import { type Match, NotSimulated, StepLimit, simulate } from './simulate.ts';
import { findWitness } from './witness.ts';

export type { Example, Flavour, Match, Note, Parsed, Span, Target };
export { FLAG_HELP, parse } from './parse.ts';
export { NotSimulated, RegexSyntaxError, StepLimit, flavourName, simulate };

export type Options = {
  from: Flavour;
  to: Target;
  flags?: string;
  /** A replacement string in the source flavour, to convert along with the pattern. */
  replacement?: string;
  /** Look for an input on which the converted pattern behaves differently. Default true. */
  examples?: boolean;
};

export type Conversion = {
  /** The converted pattern, or null when some part cannot be converted. */
  pattern: string | null;
  flags: string;
  /** Ready to paste: a JS literal, a re.compile(...) call, a delimited PCRE pattern, or a Pattern.compile(...) call. */
  code: string | null;
  replacement: string | null;
  notes: Note[];
  /** groups[n] is the number of source group n in the converted pattern. */
  groups: number[];
  /** An input on which the two patterns give different results, when one was found. Not every pattern can be tried out, so null does not prove that there is none. */
  witness: Witness | null;
};

export type Witness = { input: string; source: Match[]; target: Match[] };

const pythonCode = (pattern: string, flags: string, module: 're' | 'regex'): string => {
  const names: Record<string, string> = { i: 'IGNORECASE', m: 'MULTILINE', s: 'DOTALL', a: 'ASCII', x: 'VERBOSE', f: 'FULLCASE', V: 'VERSION1', b: 'BESTMATCH', e: 'ENHANCEMATCH', p: 'POSIX', r: 'REVERSE', w: 'WORD' };
  const fl = [...flags].filter((f) => names[f]).map((f) => `${module}.${names[f]}`).join(' | ');
  // A raw string cannot hold a line break, so such a pattern goes into an ordinary string.
  const quote = /[\n\r]/.test(pattern) ? null : !pattern.includes('"') ? '"' : !pattern.includes("'") ? "'" : !pattern.includes('"""') && !pattern.endsWith('"') ? '"""' : null;
  const lit = quote ? `r${quote}${pattern}${quote}` : JSON.stringify(pattern);
  return `${module}.compile(${lit}${fl ? `, ${fl}` : ''})`;
};

/** Between slashes, a "/" of the pattern has to be escaped and a line break written as an escape. */
const jsCode = (pattern: string, flags: string): string => {
  const breaks: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\u2028': '\\u2028', '\u2029': '\\u2029', '/': '\\/' };
  return `/${pattern.replace(/\\?([/\n\r\u2028\u2029])|\\[^]/g, (m, c?: string) => (c ? breaks[c]! : m)) || '(?:)'}/${flags}`;
};

const pcreCode = (pattern: string, flags: string): string => {
  const d = ['/', '~', '#', '%', '!', '@'].find((c) => !pattern.includes(c));
  return d ? `${d}${pattern}${d}${flags}` : `/${pattern.replace(/\\?\/|\\[^]/g, (m) => (m === '/' ? '\\/' : m))}/${flags}`;
};

const javaCode = (pattern: string, flags: string): string => {
  const names: Record<string, string> = { i: 'Pattern.CASE_INSENSITIVE', u: 'Pattern.UNICODE_CASE', U: 'Pattern.UNICODE_CHARACTER_CLASS', m: 'Pattern.MULTILINE', s: 'Pattern.DOTALL', x: 'Pattern.COMMENTS', d: 'Pattern.UNIX_LINES' };
  const fl = [...flags].map((f) => names[f]).filter(Boolean).join(' | ');
  // The marker the generator adds is U+10000. Written as an escape it survives any source file encoding and font.
  const text = pattern.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\u{10000}/gu, '\\uD800\\uDC00');
  return `Pattern.compile("${text}"${fl ? `, ${fl}` : ''})`;
};

export const toCode = (pattern: string, flags: string, flavour: Target): string =>
  flavour === 'java' ? javaCode(pattern, flags) : flavour === 'js' ? jsCode(pattern, flags) : flavour === 'python' || flavour === 'pyregex' ? pythonCode(pattern, flags, flavour === 'python' ? 're' : 'regex') : pcreCode(pattern, flags);

/**
 * For showing where a note applies: the pattern, then a line with ^ under each span.
 * Long patterns and ones with control characters give one line that names the pieces instead.
 */
export const underline = (pattern: string, spans: Span[]): string[] => {
  const cps = [...pattern];
  if (cps.length > 100 || /[\u0000-\u001f\u007f\u2028\u2029]/.test(pattern))
    return [`In the pattern: ${spans.slice(0, 5).map(([a, b]) => `${JSON.stringify(pattern.slice(a, b))} at position ${a}`).join(', ')}${spans.length > 5 ? `, and ${spans.length - 5} more` : ''}`];
  let marks = '';
  let at = 0;
  for (const c of cps) {
    marks += spans.some(([a, b]) => at >= a && at < b) ? '^' : ' ';
    at += c.length;
  }
  return [pattern, marks.trimEnd()];
};

const attachExample = (d: Draft, from: Flavour, to: Target, wide: boolean): Note => {
  const { ask, ...note } = d;
  if (!ask) return note;
  const parsed = parse(ask.pattern, ask.flags, from);
  const small = generate(parsed, to, wide);
  if ([...parsed.notes, ...small.notes].some((n) => n.kind === 'cannot')) return note;
  const example: Example = { ...ask, toPattern: small.pattern, toFlags: small.flags };
  return { ...note, example };
};

/** Convert a pattern. Throws RegexSyntaxError when the source pattern is not valid. */
export const convert = (pattern: string, options: Options): Conversion => {
  const { from, to, flags = '', replacement, examples = true } = options;
  const parsed = parse(pattern, flags, from);
  const repl = replacement === undefined ? null : parseReplacement(replacement, from, parsed);

  if (from === to) return { pattern, flags, code: toCode(pattern, flags, to), replacement: replacement ?? null, notes: [], groups: Array.from({ length: parsed.groupCount + 1 }, (_, i) => i), witness: null };

  const drafts: Draft[] = [...parsed.notes];
  const g = generate(parsed, to);
  drafts.push(...g.notes);
  if (from === 'js' && /[gd]/.test(flags))
    drafts.push({ kind: 'safe', code: 'call-flags', message: `${flags.includes('g') ? 'g' : 'd'} is not part of the pattern outside JavaScript. ${flags.includes('g') ? (to === 'python' || to === 'pyregex' ? 'Use finditer(), findall() or sub() to work on every match.' : to === 'java' ? 'Call matcher.find() in a loop, or use replaceAll(), to work on every match.' : 'Use preg_match_all() in PHP, or call pcre2_match() in a loop.') : 'Match positions are always available.'}` });
  const written = repl && writeReplacement(repl, to, g.groups, (d) => drafts.push(d));
  if (repl && to === 'pcre2' && repl.some((p) => p.t === 'group' && p.n > 0))
    drafts.push({ kind: 'safe', code: 'replacement-unset', message: 'pcre2_substitute() reports an error for a group that did not match unless PCRE2_SUBSTITUTE_UNSET_EMPTY is set. JavaScript and Python insert an empty string.' });

  const order = { cannot: 0, differs: 1, safe: 2 };
  const notes = drafts.map((d) => (examples ? attachExample(d, from, to, g.wide) : (({ ask: _, ...n }) => n)(d))).sort((a, b) => order[a.kind] - order[b.kind]);
  const blocked = notes.some((n) => n.kind === 'cannot');
  const result: Conversion = {
    pattern: blocked ? null : g.pattern,
    flags: blocked ? '' : g.flags,
    code: blocked ? null : toCode(g.pattern, g.flags, to),
    replacement: blocked ? null : written,
    notes,
    groups: g.groups.slice(0, parsed.groupCount + 1),
    witness: null,
  };
  if (examples && !blocked && notes.some((n) => n.kind === 'differs')) result.witness = findWitness(parsed, parse(g.pattern, g.flags, to), result.groups);
  return result;
};
