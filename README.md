# regex-port

Convert a regex between JavaScript, Python `re` and PCRE2 (used by PHP, nginx, `grep -P` and others), and see where the behaviour differs.

**Try it in your browser: https://ragnar-lothbrok.github.io/regex-port/**

## The problem

Most patterns look the same in every language, so people copy them across. Many then mean something slightly different:

- `^\w+@example\.com$` in Python accepts `"sam@example.com\n"`. In JavaScript it does not.
- `\d` in Python matches `٣`. In JavaScript it matches only `0-9`.
- `(")?\w+\1` needs the quote on both sides in Python. In JavaScript the `\1` is ignored when the quote is missing.

None of these give an error. regex-port parses the pattern by the rules of the source language and writes one that matches the same text in the target language. Every change comes with a note of one of three kinds:

| Note | Meaning |
| --- | --- |
| Rewritten safely | The text changed so that the meaning could stay the same. |
| Behaves differently | There is no exact equivalent. You get a small example and, when a search finds one, an input on which your own pattern gives a different result. |
| Cannot be converted | You get the reason and no pattern. |

## Quick start

Use the [web page](https://ragnar-lothbrok.github.io/regex-port/), or run the command line tool with Node 22 or newer:

```sh
npx github:ragnar-lothbrok/regex-port --from python --to js 'cat$'
```

```text
/cat(?=\n?$)/u

REWRITTEN SAFELY  "$" in Python also matches just before a final newline, so "cat$" finds "cat" in "cat\n". JavaScript's $ does not, so it was written as (?=\n?$).
```

The first run asks to install the package from GitHub and takes a little longer, because it builds the tool. Nothing is installed globally.

More examples:

```sh
npx github:ragnar-lothbrok/regex-port -f js -t python '/(?<y>\d{4})-(?<m>\d\d)/' --replace '$<m>/$<y>'
npx github:ragnar-lothbrok/regex-port -f python -t pcre2 --flags im '^\w+$'
npx github:ragnar-lothbrok/regex-port -f pcre2 -t js '/(?>a+)b/u' --text 'aab ab' --json
echo 'cat$' | npx github:ragnar-lothbrok/regex-port -f python -t js -
```

You can also work from a clone, where the command is `node dist/cli.js`:

```sh
git clone https://github.com/ragnar-lothbrok/regex-port.git
cd regex-port
npm ci
node dist/cli.js --from python --to js 'cat$'
```

## Command line

`regex-port --from <flavour> --to <flavour> [options] <pattern>`

| Option | Meaning |
| --- | --- |
| `-f`, `--from` | Source flavour: `js`, `python` or `pcre2` |
| `-t`, `--to` | Target flavour, same names |
| `-F`, `--flags` | Flags of the source pattern, for example `im` |
| `-r`, `--replace` | A replacement string to convert as well |
| `-x`, `--text` | Sample text. Prints the matches before and after, from the simulator |
| `--json` | Print the whole result as JSON |
| `--no-check` | Skip the backtracking check |
| `-h`, `--help` | Show the help |

- Other names for the flavours: `javascript` and `ecmascript` for `js`, `py` for `python`, `pcre` and `php` for `pcre2`.
- For JavaScript and PCRE2 you can write `/pattern/flags` instead of using `--flags`. If you pass `--flags`, the slashes are read as part of the pattern.
- Flags are the letters each language uses. PCRE2 flags follow PHP's modifiers: `u` means UTF plus Unicode properties, `D` is dollar-end-only, `A` is anchored and `U` is ungreedy.
- Use `-` as the pattern to read it from standard input. One newline at the end is dropped.
- If a pattern starts with a dash, put `--` before it: `... -f js -t python -- '-a+'`.

| Exit code | Meaning |
| --- | --- |
| 0 | Converted, same behaviour |
| 1 | Converted, but something behaves differently |
| 2 | Cannot be converted |
| 3 | The pattern is invalid, or the arguments are wrong |

A pattern that uses something the tool refuses gives exit code 2 even if it is also invalid in another way.

### Slow patterns

Unless you pass `--no-check`, the tool also looks for patterns that can take a very long time on some inputs, and prints a warning with an example:

```sh
npx github:ragnar-lothbrok/regex-port -f js -t python '/^(a+)+$/u'
```

```text
WARNING  This pattern can be very slow on some inputs (exponential backtracking), for example 'a' + 'a'.repeat(31) + '\x00'
```

This does not change the exit code. It is a warning, not a guarantee: no warning does not mean that the pattern is safe. The check uses [recheck](https://github.com/makenowjust-labs/recheck), which reads JavaScript, so other flavours are converted first. Patterns that have no JavaScript form are not checked; `--json` then shows `"status": "unknown"` with the reason.

## Library

It is not on npm. From a clone, after `npm ci`, save this as a file in the clone's folder:

```js
import { convert } from './dist/index.js';

const r = convert('(a)?\\1b', { from: 'python', to: 'js' });
r.pattern; // '(a)?\\1b'
r.notes[0].kind; // 'differs'
r.witness.input; // 'b'
```

`r.pattern` is `null` when the pattern cannot be converted. An invalid pattern throws `RegexSyntaxError`.

The backtracking check is a separate entry, so that the converter stays small:

```js
import { checkBacktracking } from './dist/backtracking.js';

const b = await checkBacktracking('^(a+)+$', 'u', 'js');
b.status; // 'warning' ('ok' and 'unknown' are the others)
b.growth; // 'exponential'
```

If you add the repository as a dependency (`npm install github:ragnar-lothbrok/regex-port`), the same two are `regex-port` and `regex-port/backtracking`. Both come with TypeScript types.

## Differences it handles

| Topic | What differs | What the tool does |
| --- | --- | --- |
| `$` | Python and PCRE2 also match before a final `\n` | Uses `(?=\n?$)`, `\Z` or `\z` |
| `\A` `\Z` `\z` | `\Z` is the very end in Python, but allows a final `\n` in PCRE2. In JavaScript without `u`, all three are plain letters | Translated by meaning |
| `^` and `$` with `m` | JavaScript also breaks lines at `\r`, U+2028 and U+2029. PCRE2's `^` skips a newline that ends the text | Lookarounds |
| `.` | JavaScript also stops at `\r`, U+2028 and U+2029 | Character class |
| Dotall | `s`, `[^]`, `\N`, `(?s:.)` | Flag or character class |
| `\d` `\w` `\b` | ASCII in JavaScript, Unicode in Python, depends on the flags in PCRE2. PCRE2's `\w` also includes combining marks | `re.ASCII`, `(*UTF)`, `\p{...}` or explicit classes |
| `\s` | Each engine has its own list (U+FEFF, U+0085, U+001C to U+001F, U+180E) | Written out |
| `i` flag | `k` matches the Kelvin sign and `i` matches `İ` in some engines only | Picks flags that agree, or adds a note |
| No `u` flag | JavaScript counts UTF-16 units and PCRE2 counts bytes | Note when it can matter |
| Named groups | `(?<n>)`, `(?P<n>)`, `\k<n>`, `(?P=n)` and which names are allowed | Translated; renamed with a note if needed |
| Backreference to a group that did not match | Empty in JavaScript, fails in the others | `(?(1)\1)` from JavaScript; a note towards it |
| Groups inside loops | JavaScript clears them on each pass | Note |
| Loops over an empty match | Each engine stops them differently | Note |
| Lookbehind | Fixed length in Python, limited in PCRE2, right to left in JavaScript | Splits alternatives, otherwise refuses |
| Atomic groups and possessive quantifiers | Missing in JavaScript, Python 3.11+ | `(?=(...))\1`, with group numbers mapped |
| Conditionals | Missing in JavaScript | Refused unless there is an exact form |
| Inline flags | Python wants `(?i)` first; PCRE2 allows it anywhere | Scoped groups, or both cases written out for JavaScript |
| Verbose mode and comments | Different white space rules, missing in JavaScript | Removed |
| Sticky `y`, `A`, `\G` | No flag in Python | Translated, or a note to use `match()` |
| Escapes | `\v`, `\h`, `\R`, `\Q..\E`, `\x{...}`, `\uXXXX`, octal, `[:alpha:]`, `[]` | Translated by meaning |
| Replacement strings | `$1`, `$&`, `\1`, `\g<name>`, `${1}` | Translated with `--replace` |

The rules come from the [ECMAScript specification](https://tc39.es/ecma262/#sec-regexp-regular-expression-objects), the [Python `re` documentation](https://docs.python.org/3/library/re.html) and the [PCRE2 pattern documentation](https://pcre2project.github.io/pcre2/doc/pcre2pattern/), and were then checked against the engines.

## How it is tested

`npm test` runs patterns on Node, on `python3` and on the PCRE2 library, before and after conversion, and compares every match position and every group.

- A corpus of 637 pattern and flag combinations in [test/corpus.ts](test/corpus.ts), each converted to the other two flavours and run on about 12 inputs.
- 3,000 random patterns per run from a fixed seed. `npm run fuzz -- 3000 7` runs 3,000 per flavour with another seed.
- 450 valid and invalid patterns, most of them in [test/syntax.txt](test/syntax.txt), to confirm that the tool rejects what the engines reject and that its output compiles.
- Character classes and case folding for every assigned code point.
- Every example shown to a user is run to confirm that it does show a difference.

A test fails if a result differs and the conversion had no "behaves differently" note.

You need `python3` and the PCRE2 library (`brew install pcre2` or `apt install libpcre2-8-0`; 10.43 or newer). Set `PYTHON` or `PCRE2_LIB` to choose other versions.

## Known limits

Not supported, and refused with a reason:

- PCRE2 recursion, subroutine calls, control verbs such as `(*SKIP)`, callouts, branch reset `(?|...)`, duplicate group names, `\K`, `\X`, `\C`, references to a group that has not finished, and the `(?a)` and `(?r)` options
- JavaScript `v` flag set operations and nested classes
- `\p{...}` towards Python, unless the property is a short list
- `\N{NAME}` and the `L` flag in Python
- Lookbehinds with backreferences, or with groups of varying length, to or from JavaScript

Good to know:

- Results are for Python 3.11+ and PCRE2 10.43+. Syntax follows the newest versions, so a few things are accepted that older ones reject (`\z` needs Python 3.14, group names over 32 characters need PCRE2 10.44). `\B` in an empty string follows Python 3.14.
- Engines ship different Unicode versions, so newly added characters can differ.
- With `i`, JavaScript treats U+0345 (a combining Greek mark) as a letter. This one is not reported.
- PCRE2 has an optimisation called auto-possessification that is meant to be invisible but changes some results. In 10.49, `/.*\R/` does not match `"1\r"`, and `/ *(?>(?:xy)?) /` does not match two spaces. For PCRE2 patterns the tool follows the documented meaning, and it adds `(*NO_AUTO_POSSESS)` where its own output could be affected.
- V8 reports empty matches between the two halves of an emoji even with the `u` flag, which the specification does not allow. The tests ignore those.
- Python and PCRE2 matches shown on the page and by `--text` come from a simulator, not the engines. The tests compare it with the engines too.
- Patterns are checked for validity by this tool's own parser for Python and PCRE2, and by the running engine for JavaScript. Limits that depend on how an engine was built, such as the size of a compiled pattern, are not checked.

For stepping through a match, use [regex101](https://regex101.com/).

## Development

```sh
npm ci          # also builds dist/ and site/
npm test
npm run build
```

## Licence

[MIT](LICENSE). The built page and command line tool include recheck, also MIT. The idea of refusing what cannot be translated, with a clear error, owes a lot to [oniguruma-to-es](https://github.com/slevithan/oniguruma-to-es); no code was taken from it.
