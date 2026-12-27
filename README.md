# regex-port

Convert a regex between JavaScript, Python `re` and PCRE2 (used by PHP, nginx, `grep -P` and others), or to Java, and see where the behaviour differs.

It is for developers who move validation rules between a browser front end and a Python or PHP back end, who port code from one language to another, or who keep the same pattern in several places.

**Try it in your browser: https://ragnar-lothbrok.github.io/regex-port/**

## Features

- Converts in all six directions between JavaScript, Python `re` and PCRE2, flags included.
- Converts from any of the three to Java (`java.util.regex`). Java can be written but not read yet.
- Says what it changed, in three kinds of note: rewritten safely, behaves differently, cannot be converted.
- Refuses instead of guessing. It does not return a pattern that compiles but means something else.
- Shows a small example for each difference and, when a search finds one, an input on which your own pattern differs.
- Marks the part of your pattern that each note is about.
- Converts a whole file of patterns in one run, with one row for each and one exit code for the lot.
- Converts replacement strings such as `$1` and `\g<name>` along with the pattern.
- Matches sample text before and after, side by side.
- Warns about patterns that can take a very long time on some inputs.
- Rejects invalid patterns with the position of the problem.
- Comes as a web page, a command line tool and a library. The converter has no runtime dependencies, and the web page sends nothing anywhere.

More detail is in the documentation pages under [docs/](docs/): an [overview](docs/index.html), the [command line and its JSON output](docs/cli.html) and the [library](docs/api.html). They are plain HTML files that open in a browser as they are.

## The problem

Most patterns look the same in every language, so people copy them across. Many then mean something slightly different:

- `^[a-z]+\.txt$` in Python accepts `"notes.txt\n"`. In JavaScript it does not.
- `\d` in Python matches `٣`. In JavaScript it matches only `0-9`.
- `(")?\w+\1` needs the quote on both sides in Python. In JavaScript the `\1` is ignored when the quote is missing.

None of these give an error. regex-port parses the pattern by the rules of the source language and writes one that matches the same text in the target language. Every change comes with a note of one of three kinds:

| Note | Meaning |
| --- | --- |
| Rewritten safely | The text changed so that the meaning could stay the same. |
| Behaves differently | There is no exact equivalent. You get a small example and, when a search finds one, an input on which your own pattern gives a different result. |
| Cannot be converted | You get the reason and no pattern. |

## Requirements

- To use the command line tool or the library: Node 22 or newer. Nothing else.
- To run the tests: Node 24, `python3` (3.11 or newer) and the PCRE2 library (10.43 or newer). A JDK (11 or newer) is optional: with one, conversions to Java are checked on the real engine as well; without one, those checks are skipped and the run says so. See [How it is tested](#how-it-is-tested).

## Quick start

Use the [web page](https://ragnar-lothbrok.github.io/regex-port/), which needs nothing installed, or run the command line tool:

```sh
npx github:ragnar-lothbrok/regex-port --from python --to js 'cat$'
```

```text
/cat(?=\n?$)/u

REWRITTEN SAFELY  "$" in Python also matches just before a final newline, so "cat$" finds "cat" in "cat\n". JavaScript's $ does not, so it was written as (?=\n?$).
  cat$
     ^
```

Under each note, the tool repeats your pattern and marks the part the note is about.

The first run asks to install the package from GitHub and takes a little longer, because it builds the tool. Nothing is installed globally.

More examples:

```sh
npx github:ragnar-lothbrok/regex-port -f js -t python '/(?<y>\d{4})-(?<m>\d\d)/' --replace '$<m>/$<y>'
npx github:ragnar-lothbrok/regex-port -f python -t pcre2 --flags im '^\w+$'
npx github:ragnar-lothbrok/regex-port -f pcre2 -t js '/(?>a+)b/u' --text 'aab ab' --json
echo 'cat$' | npx github:ragnar-lothbrok/regex-port -f python -t js -
npx github:ragnar-lothbrok/regex-port -f python -t java '^\w+$'
npx github:ragnar-lothbrok/regex-port -f python -t js --batch patterns.txt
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

`regex-port --from <flavour> --to <flavour> --batch <file>`

| Option | Meaning |
| --- | --- |
| `-f`, `--from` | Source flavour: `js`, `python` or `pcre2` |
| `-t`, `--to` | Target flavour: the same names, or `java` |
| `-F`, `--flags` | Flags of the source pattern, for example `im` |
| `-r`, `--replace` | A replacement string to convert as well |
| `-x`, `--text` | Sample text. Prints the matches before and after, from the simulator. Java matches are not simulated |
| `-b`, `--batch` | Convert every pattern in a file and print one row for each. See [Many patterns at once](#many-patterns-at-once) |
| `--json` | Print the whole result as JSON |
| `--no-check` | Skip the backtracking check |
| `-h`, `--help` | Show the help |

- Other names for the flavours: `javascript` and `ecmascript` for `js`, `py` for `python`, `pcre` and `php` for `pcre2`.
- `java` works with `--to` only. `--from java` is refused, because the tool cannot read Java patterns yet.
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

### Many patterns at once

`--batch <file>` converts every pattern in a file. It is meant for moving a whole code base: collect the patterns, run them once, and look at the rows that are not plain "converted".

```sh
node dist/cli.js --from python --to js --batch patterns.txt
```

With these five lines in `patterns.txt`:

```text
^\d{4}-\d\d$
(")?\w+\1
(?P<q>")?\w+(?(q)")
(\w+
^(a+)+$
```

it prints:

```text
line  result     JavaScript
1     converted  /^\p{Nd}{4}-\p{Nd}\p{Nd}(?=\n?$)/u
2     differs    /(")?[\p{L}\p{N}_]+\1/u
                 differs: unset-backreference
3     cannot     conditional
4     invalid    Missing closing parenthesis (at position 4)
5     converted  /^(a+)+(?=\n?$)/u
                 warning: can be very slow on some inputs

5 patterns: 2 converted, 1 converted but behaves differently somewhere, 1 cannot be converted, 1 invalid. 1 can be very slow on some inputs.
Run a single pattern without --batch to read the full notes.
```

- A text file holds one pattern on each line. Empty lines are skipped, and the line number is kept in the first column. There is no comment syntax, because `#` can start a pattern. For JavaScript and PCRE2 a line may be `/pattern/flags`; `--flags` gives the same flags to every line instead.
- A file whose name ends in `.json` holds a list. Each item is a pattern as a string, or an object with `pattern` and, if you want, `flags`, `replacement` and `name`. Use this form for patterns that contain a line break, or when each pattern has its own replacement string.
- `--batch -` reads lines from standard input.
- An invalid pattern gets a row of its own and the run goes on.
- The exit code is the highest one that any single pattern would give: 3 if any line is invalid, otherwise 2 if any cannot be converted, otherwise 1 if any behaves differently, otherwise 0.
- `--json` prints a `summary` with the counts and a `results` list. Each result has the `source` pattern, a `status` (`converted`, `differs`, `cannot` or `invalid`) and the same fields as a single conversion.
- `--no-check` skips the backtracking check, which is the slow part on a long file. `--text` and `--replace` are for one pattern and are refused with `--batch`.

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
r.notes[0].spans; // [ [ 4, 6 ] ]: the note is about pattern.slice(4, 6), which is \1
r.witness.input; // 'b'
```

`to` can also be `'java'`. `from` cannot.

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

## Java as a target

`--to java` writes a pattern for `java.util.regex`, as a `Pattern.compile(...)` call with the backslashes doubled for a Java string:

```sh
node dist/cli.js --from python --to java '^\w+$'
```

```text
Pattern.compile("^[\\p{L}\\p{N}_]+$", Pattern.UNIX_LINES)

REWRITTEN SAFELY  \w and \b use a different list of letters in Python and Java. The list from Python was written out.
  ^\w+$
   ^^

REWRITTEN SAFELY  Java treats \r, U+0085, U+2028 and U+2029 as line ends too. This pattern uses only \n, which is what the UNIX_LINES flag (d) asks for.
```

The output is checked on Java 11, 17 and 21. It does not use `UNICODE_CASE` or `UNICODE_CHARACTER_CLASS`, whose rules match none of the source languages, so the result can be longer than what you would write by hand:

| Topic | What Java does | What the tool does |
| --- | --- | --- |
| `$`, `^` and `.` | Also treats `\r`, U+0085, U+2028 and U+2029 as line ends | Sets `UNIX_LINES`, or writes lookarounds for JavaScript's list |
| `\b` | Counts an accent mark after a letter as part of the word; before Java 19 it also counted letters outside ASCII | Writes `(?<!\w)` or `(?!\w)` next to a letter, otherwise the full pair of lookarounds |
| `i` flag | Ignores case for ASCII letters only | Writes the other letters out, such as `[Kk\u212A]` |
| `\d` `\w` `\s` | ASCII only | Writes Unicode lists as `\p{...}` classes |
| Emoji and other characters outside the BMP | Works in UTF-16 units unless the pattern text holds such a character: `.` can match half of one, and a lookbehind can miscount | Adds the character U+10000 followed by `{0}`, which matches nothing, at the end of patterns where it matters. In the Java string it is written `\uD800\uDC00{0}` |
| Group names | Letters and digits only | Renames, with a note |
| Possessive repeat of a group | Each pass is atomic on its own | Writes an atomic group around a plain repeat |
| Conditionals, script extensions, most binary properties | Missing | Refused |
| Lookbehind | Needs a maximum length; no backreference inside | Refused otherwise |

Four things cannot be made the same and get a "behaves differently" note:

- Java does not always clear a group when it backs out of an attempt, so a group inside a lookaround, an atomic group or a repeated group can hold text that the other engines do not report.
- Java leaves a loop as soon as one pass matches nothing, even when more passes are required.
- After an empty match, Java moves on by one UTF-16 unit, so it can report an empty match in the middle of an emoji. Python and PCRE2 also look for a longer match at the same place first, which Java does not.
- Java has no sticky flag and no way to test whether a group took part, so `y`, `A` and a JavaScript backreference to a group that did not match are announced and not translated.

On Java 17 and older, a backreference that ignores case throws an exception when the group holds a character outside the BMP. The tool says so in a note when your pattern has such a backreference.

## How it is tested

`npm test` runs patterns on Node, on `python3` and on the PCRE2 library, before and after conversion, and compares every match position and every group. When a JDK is installed, the Java output is run on `java.util.regex` in the same way.

- A corpus of 637 pattern and flag combinations in [test/corpus.ts](test/corpus.ts), each converted to the other two flavours and to Java, and run on about 12 inputs.
- 3,000 random patterns per run from a fixed seed. `npm run fuzz -- 3000 7` runs 3,000 per flavour with another seed.
- 450 valid and invalid patterns, most of them in [test/syntax.txt](test/syntax.txt), to confirm that the tool rejects what the engines reject and that its output compiles.
- Character classes and case folding for every assigned code point.
- Every example shown to a user is run to confirm that it does show a difference.
- Fixed cases for batch mode, for the marks under each note and for Java output, in [test/features.test.ts](test/features.test.ts). These need only Node.

A test fails if a result differs and the conversion had no "behaves differently" note.

- The pages under docs/ are checked against the code: every option and export must be described, and the printed examples must be what the tool prints.

You need `python3` and the PCRE2 library (`brew install pcre2` or `apt install libpcre2-8-0`; 10.43 or newer). For the Java checks you also need a JDK, 11 or newer, with `javac` and `java` on the path or `JAVA_HOME` set. Without one the Java checks are skipped, and the first test says so.

```sh
npm test                                   # type check, then every suite
node --test test/convert.test.ts           # one suite; this one needs only Node
node --test test/features.test.ts          # batch mode, marks and Java output; needs only Node
npm run fuzz -- 3000 7                     # 3,000 random patterns per flavour, seed 7
```

## Configuration

The tool has no configuration file and reads no environment variables. Everything is an option of the command or of `convert()`.

The tests read three environment variables, for running against other engine versions:

| Variable | Meaning | Default |
| --- | --- | --- |
| `PYTHON` | The Python to run | `python3` |
| `PCRE2_LIB` | Path to the PCRE2 8-bit library file | Found by the system's library search, then two usual install paths |
| `JAVA_HOME` | The JDK whose `bin/javac` and `bin/java` to run | `javac` and `java` from the path |

## What is simulated

- JavaScript matches on the web page come from your browser's own engine.
- Python and PCRE2 matches, on the web page and from `--text`, come from a simulator in this project and not from those engines. The tests compare the simulator with real Python and real PCRE2.
- Java matches are not simulated and not run anywhere by the tool. The web page and `--text` show the source side only, and no input for the whole pattern is searched for. The notes and their small examples still apply; the tests run those examples on real Java.
- The backtracking check is done by recheck, which reads JavaScript only. Other flavours are converted to JavaScript first, so the check is about the converted pattern.

## Known limits

Not supported, and refused with a reason:

- PCRE2 recursion, subroutine calls, control verbs such as `(*SKIP)`, callouts, branch reset `(?|...)`, duplicate group names, `\K`, `\X`, `\C`, references to a group that has not finished, and the `(?a)` and `(?r)` options
- JavaScript `v` flag set operations and nested classes
- `\p{...}` towards Python, unless the property is a short list
- `\N{NAME}` and the `L` flag in Python
- Lookbehinds with backreferences, or with groups of varying length, to or from JavaScript
- Java as a source. Towards Java: conditionals, script extensions, binary properties that Java does not have, and lookbehinds without a maximum length or with a backreference

Good to know:

- Results are for Python 3.11+, PCRE2 10.43+ and Java 11+. Syntax follows the newest versions, so a few things are accepted that older ones reject (`\z` needs Python 3.14, group names over 32 characters need PCRE2 10.44). `\B` in an empty string follows Python 3.14.
- Engines ship different Unicode versions, so newly added characters can differ.
- With `i`, JavaScript treats U+0345 (a combining Greek mark) as a letter. This one is not reported.
- PCRE2 has an optimisation called auto-possessification that is meant to be invisible but changes some results. In 10.49, `/.*\R/` does not match `"1\r"`, and `/ *(?>(?:xy)?) /` does not match two spaces. For PCRE2 patterns the tool follows the documented meaning, and it adds `(*NO_AUTO_POSSESS)` where its own output could be affected.
- V8 reports empty matches between the two halves of an emoji even with the `u` flag, which the specification does not allow. The tests ignore those.
- Patterns are checked for validity by this tool's own parser for Python and PCRE2, and by the running engine for JavaScript. Limits that depend on how an engine was built, such as the size of a compiled pattern, are not checked.

For stepping through a match, use [regex101](https://regex101.com/).

## Project layout

| Path | What is in it |
| --- | --- |
| `src/parse.ts` | One parser for the three flavours. It produces a tree that records what each part matches |
| `src/generate.ts` | Writes the tree in the target flavour and collects the notes |
| `src/simulate.ts`, `src/witness.ts` | The simulator, and the search for an input on which two patterns differ |
| `src/charset.ts`, `src/props.ts` | Character lists, case folding and Unicode properties |
| `src/replacement.ts` | Replacement strings |
| `src/index.ts`, `src/backtracking.ts`, `src/cli.ts` | The library, the backtracking check and the command line tool |
| `web/` | The web page |
| `docs/` | The documentation pages |
| `test/` | The corpus, the random pattern generator, and the programs that run Python, PCRE2 and Java (`test/engines/`) |
| `scripts/build.mjs` | Builds `dist/` (library and command line tool) and `site/` (web page and docs) |

## Development

```sh
npm ci          # installs, then builds dist/ and site/
npm test
npm run build
```

To look at the web page and the documentation locally, serve the built folder and open http://127.0.0.1:4731/ in a browser:

```sh
python3 -m http.server 4731 --bind 127.0.0.1 --directory site
```

## Decisions made for the owner to confirm

These were choices with more than one reasonable answer. Each is easy to change.

| Decision | What was chosen | Why |
| --- | --- | --- |
| Which new engine first | Java, as a target only | A JDK was at hand to check every result on the real engine; Go was not. Reading Java patterns needs a parser of its own and is left for later |
| Java versions | Output is meant for Java 11 and newer | Java 8 can start a match in the middle of an emoji in ways the marker does not fix. 11, 17 and 21 were tested |
| Java flags | Never `UNICODE_CASE` or `UNICODE_CHARACTER_CLASS` | Their rules match none of the three source languages, so lists are written out instead. The output is longer but means the same |
| Batch option name | `--batch <file>`, short `-b` | Says what it does; `--file` could be read as "the pattern is in this file" |
| Batch file format | One pattern on each line, or a `.json` list chosen by the file name | Lines are the easiest to produce with `grep`. No comment syntax, because `#` can start a pattern |
| Batch exit code | The highest code any pattern would give | A build script can fail on "anything not clean" with one check |
| Batch and `--text`, `--replace` | Refused together | One sample text or replacement for many patterns is more likely a mistake than a wish |
| Marks under a note | `^` under the pattern for patterns up to 100 characters without control characters; otherwise the pieces are named with their positions | Marks under a very long or multi-line pattern do not line up |
| Positions in `spans` | JavaScript string indexes, start and end | The same numbers work with `pattern.slice()` |

## Contributing

Bug reports with a pattern that converts wrongly are the most useful contribution. See [CONTRIBUTING.md](CONTRIBUTING.md) for the setup, the tests and what a change needs.

## Licence

[MIT](LICENSE). The built page and command line tool include recheck, also MIT. The idea of refusing what cannot be translated, with a clear error, owes a lot to [oniguruma-to-es](https://github.com/slevithan/oniguruma-to-es); no code was taken from it.
