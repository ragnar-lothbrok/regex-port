import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { canRead } from './ast.ts';
import { checkBacktracking } from './backtracking.ts';
import { type Conversion, type Flavour, type Match, type Target, RegexSyntaxError, convert, flavourName, parse, simulate, toCode, underline } from './index.ts';
import type { BacktrackingReport } from './backtracking.ts';

const HELP = `Convert a regex between JavaScript, Python re and PCRE2, or to Java or Python's regex module, and show what changes.

Usage: regex-port --from <flavour> --to <flavour> [options] <pattern>
       regex-port --from <flavour> --to <flavour> --batch <file>

  -f, --from     js, python or pcre2
  -t, --to       js, python, pcre2, java or pyregex (Python's third-party regex
                 module; it and Java can be written but not read)
  -F, --flags    flags of the source pattern, for example im
                 (/pattern/flags also works for js and pcre2; pcre2 uses PHP's letters)
  -r, --replace  a replacement string to convert as well
  -x, --text     sample text; prints the matches before and after (simulated;
                 Java and pyregex matches are not simulated)
  -b, --batch    convert every pattern in a file and print one row for each:
                 a text file with one pattern on each line, or a .json file
                 holding a list of patterns or of {"pattern", "flags",
                 "replacement", "name"} objects (- reads lines from standard input)
      --json     print the result as JSON
      --no-check skip the backtracking check
  -h, --help     show this help

Use - as the pattern to read it from standard input.

Exit codes: 0 converted, 1 converted but behaves differently somewhere,
2 cannot be converted, 3 invalid pattern or arguments.
With --batch the exit code is the highest one any pattern would give.
`;

const ALIASES: Record<string, Flavour> = { js: 'js', javascript: 'js', ecmascript: 'js', py: 'python', python: 'python', pcre: 'pcre2', pcre2: 'pcre2', php: 'pcre2' };

const fail = (message: string): never => {
  process.stderr.write(`regex-port: ${message}\n`);
  process.exit(3);
};

/** Names that work with --to only. */
const WRITE_ONLY: Record<string, Target> = { java: 'java', pyregex: 'pyregex', regex: 'pyregex', 'python-regex': 'pyregex' };

/** Split /pattern/flags, which is accepted for JavaScript and PCRE2 when no flags were given. */
const undelimit = (pattern: string, from: Flavour, flags: string | undefined): { pattern: string; flags: string } => {
  const m = from !== 'python' && flags === undefined ? /^\/([\s\S]*)\/([a-zA-Z]*)$/.exec(pattern) : null;
  return m ? { pattern: m[1]!, flags: m[2]! } : { pattern, flags: flags ?? '' };
};

type Item = { pattern: string; flags?: string; replacement?: string; name?: string; line?: number };

const readBatch = (file: string): Item[] => {
  let text: string;
  try {
    text = readFileSync(file === '-' ? 0 : file, 'utf8');
  } catch (e) {
    return fail(`cannot read ${file}: ${(e as Error).message}`);
  }
  if (file.toLowerCase().endsWith('.json')) {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (e) {
      return fail(`${file} is not valid JSON: ${(e as Error).message}`);
    }
    if (!Array.isArray(data)) return fail(`${file} must hold a JSON list`);
    return data.map((x: unknown, i): Item => {
      if (typeof x === 'string') return { pattern: x };
      const o = x as Record<string, unknown> | null;
      const text = (k: string) => o![k] === undefined || typeof o![k] === 'string';
      if (o === null || typeof o !== 'object' || typeof o.pattern !== 'string' || !['flags', 'replacement', 'name'].every(text)) return fail(`${file}: item ${i + 1} must be a string or an object with a "pattern" string (and optional "flags", "replacement" and "name" strings)`);
      return { pattern: o.pattern, ...(o.flags === undefined ? {} : { flags: o.flags as string }), ...(o.replacement === undefined ? {} : { replacement: o.replacement as string }), ...(o.name === undefined ? {} : { name: o.name as string }) };
    });
  }
  return text.split(/\r?\n/).flatMap((pattern, i) => (pattern === '' ? [] : [{ pattern, line: i + 1 }]));
};

type Row = Item & { flags: string; status: 'converted' | 'differs' | 'cannot' | 'invalid'; error?: string; result?: Conversion; backtracking?: BacktrackingReport | null };
const EXIT = { converted: 0, differs: 1, cannot: 2, invalid: 3 };

const batch = async (file: string, from: Flavour, to: Target, flagsOption: string | undefined, check: boolean, json: boolean): Promise<number> => {
  const rows: Row[] = [];
  for (const item of readBatch(file)) {
    const { pattern, flags } = undelimit(item.pattern, from, item.flags ?? flagsOption);
    const row: Row = { ...item, pattern, flags, status: 'invalid' };
    try {
      const r = convert(pattern, { from, to, flags, ...(item.replacement === undefined ? {} : { replacement: item.replacement }) });
      row.result = r;
      row.status = r.pattern === null ? 'cannot' : r.notes.some((n) => n.kind === 'differs') ? 'differs' : 'converted';
      if (check) row.backtracking = await checkBacktracking(pattern, flags, from);
    } catch (e) {
      if (!(e instanceof RegexSyntaxError)) throw e;
      row.error = `${e.message}${e.index ? ` (at position ${e.index})` : ''}`;
    }
    rows.push(row);
  }
  const count = (s: Row['status']) => rows.filter((r) => r.status === s).length;
  const summary = { total: rows.length, converted: count('converted'), differs: count('differs'), cannot: count('cannot'), invalid: count('invalid'), slow: rows.filter((r) => r.backtracking?.status === 'warning').length };
  const code = Math.max(0, ...rows.map((r) => EXIT[r.status]));
  if (json) {
    const results = rows.map(({ result, error, backtracking, name, line, status, pattern, flags, replacement }) => ({ ...(name === undefined ? {} : { name }), ...(line === undefined ? {} : { line }), source: { pattern, flags, ...(replacement === undefined ? {} : { replacement }) }, status, ...(error === undefined ? {} : { error }), ...(result ?? {}), ...(backtracking === undefined ? {} : { backtracking }) }));
    process.stdout.write(`${JSON.stringify({ from, to, summary, results }, null, 2)}\n`);
    return code;
  }
  const say = (s = '') => process.stdout.write(`${s}\n`);
  const label = (r: Row, i: number) => r.name ?? (r.line === undefined ? `${i + 1}` : `${r.line}`);
  const wide = Math.max(4, ...rows.map((r, i) => label(r, i).length));
  say(`${(rows.some((r) => r.name !== undefined) ? 'name' : rows.some((r) => r.line !== undefined) ? 'line' : 'item').padEnd(wide)}  result     ${flavourName(to)}`);
  rows.forEach((r, i) => {
    const codes = (kind: string) => [...new Set(r.result!.notes.filter((n) => n.kind === kind).map((n) => n.code))].join(', ');
    const shown = r.status === 'invalid' ? r.error! : r.status === 'cannot' ? codes('cannot') : r.result!.code!;
    say(`${label(r, i).padEnd(wide)}  ${r.status.padEnd(9)}  ${shown}`);
    const under = ' '.repeat(wide + 13);
    if (r.status !== 'cannot' && r.result?.replacement != null) say(`${under}replacement: ${r.result.replacement}`);
    if (r.status === 'differs') say(`${under}differs: ${codes('differs')}`);
    if (r.backtracking?.status === 'warning') say(`${under}warning: can be very slow on some inputs`);
  });
  const plural = (n: number) => `${n} pattern${n === 1 ? '' : 's'}`;
  say(`\n${plural(summary.total)}: ${summary.converted} converted, ${summary.differs} converted but ${summary.differs === 1 ? 'behaves' : 'behave'} differently somewhere, ${summary.cannot} cannot be converted, ${summary.invalid} invalid.${summary.slow ? ` ${summary.slow} can be very slow on some inputs.` : ''}`);
  if (summary.differs + summary.cannot) say('Run a single pattern without --batch to read the full notes.');
  return code;
};

const main = async (): Promise<number> => {
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      from: { type: 'string', short: 'f' }, to: { type: 'string', short: 't' }, flags: { type: 'string', short: 'F' },
      replace: { type: 'string', short: 'r' }, text: { type: 'string', short: 'x' }, json: { type: 'boolean' },
      'no-check': { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, batch: { type: 'string', short: 'b' },
    },
  });
  if (v.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const flavour = (name: string | undefined, opt: string): Flavour => ALIASES[name?.toLowerCase() ?? ''] ?? fail(`--${opt} must be js, python${opt === 'to' ? ', pcre2, java or pyregex' : ' or pcre2'}`);
  const unread = WRITE_ONLY[v.from?.toLowerCase() ?? ''];
  if (unread) fail(unread === 'java' ? 'Java patterns cannot be read yet; java works only with --to' : 'Patterns for the regex module cannot be read yet; pyregex works only with --to. If the pattern has no regex-only syntax, use --from python');
  const from = flavour(v.from, 'from');
  const to: Target = WRITE_ONLY[v.to?.toLowerCase() ?? ''] ?? flavour(v.to, 'to');
  if (v.batch !== undefined) {
    if (positionals.length) fail('--batch reads its patterns from the file, so do not give a pattern as well');
    if (v.text !== undefined || v.replace !== undefined) fail('--text and --replace work on one pattern and cannot be used with --batch (a .json batch file can give a replacement for each pattern)');
    return batch(v.batch, from, to, v.flags, !v['no-check'], v.json === true);
  }
  if (positionals.length !== 1) fail('expected exactly one pattern (quote it for your shell); see --help');
  const { pattern, flags } = undelimit(positionals[0] === '-' ? readFileSync(0, 'utf8').replace(/\r?\n$/, '') : positionals[0]!, from, v.flags);

  const r = convert(pattern, { from, to, flags, ...(v.replace === undefined ? {} : { replacement: v.replace }) });
  const backtracking = v['no-check'] ? null : await checkBacktracking(pattern, flags, from);
  let matches: { source: Match[]; target: Match[] | null } | null = null;
  if (v.text !== undefined && r.pattern !== null) matches = { source: simulate(parse(pattern, flags, from), v.text), target: !canRead(to) ? null : simulate(parse(r.pattern, r.flags, to), v.text) };
  const code = r.pattern === null ? 2 : r.notes.some((n) => n.kind === 'differs') ? 1 : 0;

  if (v.json) {
    process.stdout.write(`${JSON.stringify({ from, to, ...r, backtracking, ...(matches ? { matches } : {}) }, null, 2)}\n`);
    return code;
  }
  const say = (s = '') => process.stdout.write(`${s}\n`);
  if (r.code === null) say(`Cannot be converted to ${flavourName(to)}.`);
  else {
    say(r.code);
    if (r.replacement !== null) say(`Replacement: ${r.replacement}`);
  }
  const title = { cannot: 'CANNOT CONVERT', differs: 'BEHAVES DIFFERENTLY', safe: 'REWRITTEN SAFELY' };
  for (const n of r.notes) {
    say(`\n${title[n.kind]}  ${n.message}`);
    if (n.spans?.length) for (const line of underline(pattern, n.spans)) say(`  ${line}`);
    if (n.example) say(`  For example, on ${JSON.stringify(n.example.input)}: ${toCode(n.example.pattern, n.example.flags, from)} and ${toCode(n.example.toPattern, n.example.toFlags, to)} give different results.`);
  }
  if (r.witness) say(`\nYour whole pattern gives a different result on ${JSON.stringify(r.witness.input)}`);
  if (backtracking?.status === 'warning')
    say(`\nWARNING  This pattern can be very slow on some inputs (${backtracking.growth}${backtracking.degree ? `, degree ${backtracking.degree}` : ''} backtracking), for example ${backtracking.attack}`);
  if (matches) {
    const list = (ms: Match[]) => ms.map((m) => JSON.stringify(v.text!.slice(m[0]![0], m[0]![1])) + `@${m[0]![0]}`).join(' ') || '(none)';
    say(`\n${flavourName(from)} matches (simulated): ${list(matches.source)}\n${matches.target ? `${flavourName(to)} matches (simulated): ${list(matches.target)}` : `${flavourName(to)} matches are not simulated. Run the converted pattern in ${to === 'java' ? 'Java' : 'Python'} to compare.`}`);
  }
  return code;
};

main().then(
  (code) => { process.exitCode = code; },
  (e: Error & { code?: string }) => {
    if (e instanceof RegexSyntaxError) fail(`invalid pattern: ${e.message}${e.index ? ` (at position ${e.index})` : ''}`);
    fail(e.message);
  },
);
