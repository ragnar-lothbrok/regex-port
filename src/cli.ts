import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { checkBacktracking } from './backtracking.ts';
import { type Flavour, type Match, RegexSyntaxError, convert, flavourName, parse, simulate, toCode } from './index.ts';

const HELP = `Convert a regex between JavaScript, Python re and PCRE2, and show what changes.

Usage: regex-port --from <flavour> --to <flavour> [options] <pattern>

  -f, --from     js, python or pcre2
  -t, --to       js, python or pcre2
  -F, --flags    flags of the source pattern, for example im
                 (/pattern/flags also works for js and pcre2; pcre2 uses PHP's letters)
  -r, --replace  a replacement string to convert as well
  -x, --text     sample text; prints the matches before and after (simulated)
      --json     print the result as JSON
      --no-check skip the backtracking check
  -h, --help     show this help

Use - as the pattern to read it from standard input.

Exit codes: 0 converted, 1 converted but behaves differently somewhere,
2 cannot be converted, 3 invalid pattern or arguments.
`;

const ALIASES: Record<string, Flavour> = { js: 'js', javascript: 'js', ecmascript: 'js', py: 'python', python: 'python', pcre: 'pcre2', pcre2: 'pcre2', php: 'pcre2' };

const fail = (message: string): never => {
  process.stderr.write(`regex-port: ${message}\n`);
  process.exit(3);
};

const main = async (): Promise<number> => {
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      from: { type: 'string', short: 'f' }, to: { type: 'string', short: 't' }, flags: { type: 'string', short: 'F' },
      replace: { type: 'string', short: 'r' }, text: { type: 'string', short: 'x' }, json: { type: 'boolean' },
      'no-check': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (v.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const flavour = (name: string | undefined, opt: string): Flavour => ALIASES[name?.toLowerCase() ?? ''] ?? fail(`--${opt} must be js, python or pcre2`);
  const from = flavour(v.from, 'from');
  const to = flavour(v.to, 'to');
  if (positionals.length !== 1) fail('expected exactly one pattern (quote it for your shell); see --help');
  let pattern = positionals[0] === '-' ? readFileSync(0, 'utf8').replace(/\r?\n$/, '') : positionals[0]!;
  let flags = v.flags ?? '';
  const delimited = from !== 'python' && v.flags === undefined ? /^\/([\s\S]*)\/([a-zA-Z]*)$/.exec(pattern) : null;
  if (delimited) {
    pattern = delimited[1]!;
    flags = delimited[2]!;
  }

  const r = convert(pattern, { from, to, flags, ...(v.replace === undefined ? {} : { replacement: v.replace }) });
  const backtracking = v['no-check'] ? null : await checkBacktracking(pattern, flags, from);
  let matches: { source: Match[]; target: Match[] } | null = null;
  if (v.text !== undefined && r.pattern !== null) matches = { source: simulate(parse(pattern, flags, from), v.text), target: simulate(parse(r.pattern, r.flags, to), v.text) };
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
    if (n.example) say(`  For example, on ${JSON.stringify(n.example.input)}: ${toCode(n.example.pattern, n.example.flags, from)} and ${toCode(n.example.toPattern, n.example.toFlags, to)} give different results.`);
  }
  if (r.witness) say(`\nYour whole pattern gives a different result on ${JSON.stringify(r.witness.input)}`);
  if (backtracking?.status === 'warning')
    say(`\nWARNING  This pattern can be very slow on some inputs (${backtracking.growth}${backtracking.degree ? `, degree ${backtracking.degree}` : ''} backtracking), for example ${backtracking.attack}`);
  if (matches) {
    const list = (ms: Match[]) => ms.map((m) => JSON.stringify(v.text!.slice(m[0]![0], m[0]![1])) + `@${m[0]![0]}`).join(' ') || '(none)';
    say(`\n${flavourName(from)} matches (simulated): ${list(matches.source)}\n${flavourName(to)} matches (simulated): ${list(matches.target)}`);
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
