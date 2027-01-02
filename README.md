# regex-port

A regex converter: turn a Python regex into JavaScript, PCRE2 (PHP, nginx, `grep -P`) or Java, or convert between JavaScript, Python, PCRE2 and Java in any direction, and see exactly where the meaning changes. Most patterns look the same in every language but do not match the same text, and nothing reports an error. regex-port does.

It is for developers who move validation rules between a browser front end and a Python or PHP back end, who port code from one language to another, or who keep the same pattern in several places.

**Try it in your browser: https://ragnar-lothbrok.github.io/regex-port/**

![The converter as an open phrasebook: a Python pattern on the left page with numbered stamps, the JavaScript version on the right page, and the notes below](docs/screenshots/desktop-light.png)

There is a [dark version](docs/screenshots/desktop-dark.png) too, and it [works on a phone](docs/screenshots/phone.png).

## Features

- Converts in all twenty directions between JavaScript, Python `re`, Python's third-party `regex` module, PCRE2 and Java, flags included.
- Says what it changed, in three kinds of note: rewritten safely, behaves differently, cannot be converted.
- Refuses instead of guessing. It does not return a pattern that compiles but means something else.
- Shows a small example for each difference and, when a search finds one, an input on which your own pattern differs.
- Marks the part of your pattern that each note is about.
- Converts a whole file of patterns in one run, with one row for each and one exit code for the lot.
- Converts the set operations of JavaScript's `v` flag, and of version 1 of the `regex` module, such as `[\p{L}--[a-z]]`, for engines that have none.
- Writes `\p{...}` out for Python's `re`, which has no such thing. `\p{L}` becomes a short form of `\w`.
- Handles names that several groups share, as JavaScript, PCRE2 and the `regex` module allow. Where the target does not, the later ones are renamed and a note says so.
- Converts PCRE2 patterns built from named parts, with `(?(DEFINE)...)` and `(?&name)`, for engines that cannot call a group. Recursion, `\K` and branch reset go to Python's `regex` module as they are.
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
- To run the tests: Node 24, `python3` (3.11 or newer) and the PCRE2 library (10.43 or newer). A JDK (11 or newer) is optional: with one, conversions to and from Java are checked on the real engine as well; without one, those checks are skipped and the run says so. The same goes for the `regex` module (`pip install regex`) and conversions to and from `pyregex`. See [How it is tested](#how-it-is-tested).

## How to use it

Three ways, all with the same converter inside. If you only have one pattern, use the web page.

| You want to | Use |
| --- | --- |
| Convert one pattern and try it on some text | [The web page](#on-the-web-page) |
| Convert from a terminal or a script | [The command line](#on-the-command-line) |
| Move all the patterns of a project | [A batch file](#a-whole-file-of-patterns) |
| Stop a build when a pattern is not portable | [Exit codes](#in-a-script-or-a-build) |
| Convert inside your own program | [The library](#in-your-own-code) |

### On the web page

Open https://ragnar-lothbrok.github.io/regex-port/. There is nothing to install.

1. Choose the language the pattern comes from, and the one it goes to.
2. Type or paste the pattern. For JavaScript and PCRE2 you can paste `/pattern/flags` into the empty field, and the flags are set for you. Otherwise type the pattern without slashes, and switch the flags on and off with the buttons under it.
3. Copy the result. It is written as code, for example `re.compile(r"...")`.
4. Look at the large stamp: it says whether the meaning stays or changes. Then read the numbered notes. Each number is stamped on the part of your pattern it is about.
5. Type some sample text to see the matches before and after, side by side. Add a replacement string if you use one.

The tabs at the top fill in an example, which is a quick way to see what the notes look like. The page follows the light or dark setting of your system; the button at the top right switches it until you reload, and the choice is not stored. To share a conversion, copy the address from the address bar: it holds everything you typed, after the `#`.

### On the command line

You need Node 22 or newer. Give the two languages and the pattern, in single quotes so that the shell leaves it alone:

```sh
npx github:ragnar-lothbrok/regex-port --from python --to js 'cat$'
```

The first run asks to fetch the package from GitHub and takes a little longer, because it builds the tool. Nothing is installed globally.

If you use it often, work from a clone. The command is then `node dist/cli.js`, which is the form used in the rest of this page:

```sh
git clone https://github.com/ragnar-lothbrok/regex-port.git
cd regex-port
npm ci
```

```sh
node dist/cli.js --from python --to js 'cat$'
```

```text
/cat(?=\n?$)/u

REWRITTEN SAFELY  "$" in Python also matches just before a final newline, so "cat$" finds "cat" in "cat\n". JavaScript's $ does not, so it was written as (?=\n?$).
  cat$
     ^
```

The first line is the pattern to paste. Under each note, the tool repeats your pattern and marks the part the note is about.

### Reading the notes

| Note | What it means | What to do |
| --- | --- | --- |
| No notes | The pattern means the same as it is | Paste it |
| REWRITTEN SAFELY | The spelling changed so that the meaning could stay | Paste it. The note says why it looks different |
| BEHAVES DIFFERENTLY | There is an input on which the two patterns disagree. The note shows a small example | Read it and decide whether such input can occur in your data |
| CANNOT CONVERT | The target has nothing that means the same, so there is no result | Change the pattern, or choose another target |

This one behaves differently. The sample text shows where:

```sh
node dist/cli.js --from python --to js --no-check '(")?a\1' --text '"a" a'
```

```text
/(")?a\1/u

BEHAVES DIFFERENTLY  Group 1 may not have matched when \1 is reached. Python then fails to match, but JavaScript treats the reference as empty and carries on. JavaScript has no way to test for this.
  (")?a\1
       ^^
  For example, on "b": re.compile(r"(a)?\1b") and /(a)?\1b/u give different results.

Your whole pattern gives a different result on "a"

Python matches (simulated): "\"a\""@0
JavaScript matches (simulated): "\"a\""@0 "a"@4
```

### Sample text and replacement strings

`--text` prints the matches of both patterns, with the position after the `@`. `--replace` converts the replacement string too:

```sh
node dist/cli.js --from js --to python --replace '$<m>/$<y>' --text 'due 2024-05' '/(?<y>\d{4})-(?<m>\d\d)/'
```

```text
re.compile(r"(?P<y>\d{4})-(?P<m>\d\d)", re.ASCII)
Replacement: \g<2>/\g<1>

JavaScript matches (simulated): "2024-05"@4
Python matches (simulated): "2024-05"@4
```

### A whole file of patterns

Put one pattern on each line of a file and pass it with `--batch`:

```sh
node dist/cli.js --from python --to js --batch patterns.txt
```

You get one row for each pattern and a count at the end. Look first at the rows that are not `converted`, and run those one by one to read the full notes. [Many patterns at once](#many-patterns-at-once) shows the output, and the JSON form for patterns with their own flags.

### In a script or a build

The exit code says how it went: 0 for the same behaviour, 1 for "behaves differently", 2 for "cannot be converted", 3 for an invalid pattern or wrong arguments. So this stops a build as soon as one pattern of the file is not fully portable:

```sh
node dist/cli.js --from python --to js --no-check --batch patterns.txt || exit 1
```

To accept patterns that behave differently but refuse the rest, test for 2 or more:

```sh
node dist/cli.js --from python --to js --no-check --batch patterns.txt
[ $? -lt 2 ] || exit 1
```

With `--json` a script can read the details. `code` in a note is a stable name such as `dollar-newline`; the message text may be reworded. This prints only the converted pattern:

```sh
node dist/cli.js --from python --to js --json 'cat$' | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).code'
```

```text
/cat(?=\n?$)/u
```

### In your own code

```js
import { convert } from './dist/index.js';

const r = convert('cat$', { from: 'python', to: 'js' });
if (r.pattern === null) console.error(r.notes[0].message);
else console.log(r.code); // /cat(?=\n?$)/u
```

See [Library](#library) for the fields and the other functions.

### Which target to choose

| Your code runs on | `--to` |
| --- | --- |
| A browser, Node, Deno or Bun | `js` |
| Python with `import re` | `python` |
| Python with `import regex` ([on PyPI](https://pypi.org/project/regex/)) | `pyregex`. Use it when `python` is refused because of `\p{...}` or a lookbehind of varying length |
| PHP, nginx, `grep -P` or anything else built on PCRE2 | `pcre2` |
| Java or another language on the JVM that uses `java.util.regex` | `java` |

### When something goes wrong

| You see | Reason |
| --- | --- |
| `invalid pattern: ... (at position 4)` | The pattern is not valid in the language given with `--from`. Positions count from 0 |
| The shell changed the pattern, or reports an event not found | Use single quotes, or pass the pattern on standard input with `-` |
| An unknown option error for a pattern that starts with `-` | Put `--` before the pattern |
| `CANNOT CONVERT` | See [Known limits](#known-limits) for what has no equivalent |
| A warning that the pattern can be very slow | See [Slow patterns](#slow-patterns). `--no-check` skips the check |

## Command line

`regex-port --from <flavour> --to <flavour> [options] <pattern>`

`regex-port --from <flavour> --to <flavour> --batch <file>`

| Option | Meaning |
| --- | --- |
| `-f`, `--from` | Source flavour: `js`, `python`, `pyregex`, `pcre2` or `java` |
| `-t`, `--to` | Target flavour: the same names |
| `-F`, `--flags` | Flags of the source pattern, for example `im` |
| `-r`, `--replace` | A replacement string to convert as well |
| `-x`, `--text` | Sample text. Prints the matches before and after, from the simulator. |
| `-b`, `--batch` | Convert every pattern in a file and print one row for each. See [Many patterns at once](#many-patterns-at-once) |
| `--json` | Print the whole result as JSON |
| `--no-check` | Skip the backtracking check |
| `-h`, `--help` | Show the help |

- Other names for the flavours: `javascript` and `ecmascript` for `js`, `py` for `python`, `pcre` and `php` for `pcre2`.
- `regex` and `python-regex` are other names for `pyregex`.
- For JavaScript and PCRE2 you can write `/pattern/flags` instead of using `--flags`. If you pass `--flags`, the slashes are read as part of the pattern.
- Flags are the letters each language uses. PCRE2 flags follow PHP's modifiers: `u` means UTF plus Unicode properties, `D` is dollar-end-only, `A` is anchored and `U` is ungreedy. Java flags are the letters of its inline flags, `imsuxdU`: `u` is `UNICODE_CASE`, `U` is `UNICODE_CHARACTER_CLASS` and `d` is `UNIX_LINES`.
- Give a Java pattern as the regex itself, `\d+`, not as it stands in a Java string, `"\\d+"`.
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

`from` and `to` are `'js'`, `'python'`, `'pyregex'`, `'pcre2'` or `'java'`.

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
| Calls to a group | `(?1)`, `(?&name)` and `(?(DEFINE)...)` exist in PCRE2 and the `regex` module | The text of the group is repeated where it is called, as long as the group does not call itself |
| `\p{...}` | Python's `re` has none | The characters are written out, with a note when the list is long. `pyregex` keeps the property |
| Group names | JavaScript, PCRE2 (`J`) and the `regex` module let several groups share a name | Kept where the target allows it, renamed with a note elsewhere |
| `v` flag classes | `[A--B]`, `[A&&B]`, nested classes and `\q{...}` exist only in JavaScript | Worked out to a plain class, or written as `(?!B)A` and `(?=A)B`. With `i`, a note where Chrome and Node leave out the other case |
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

## Java as a source

`--from java` reads `java.util.regex` patterns by the rules of Java 21:

```sh
node dist/cli.js --from java --to python '[a-z&&[^aeiou]]+'
```

```text
re.compile(r"[b-df-hj-np-tv-z]+")

REWRITTEN SAFELY  Java allows classes inside classes and && for what two of them have in common. The class was worked out and written in plain form.
  [a-z&&[^aeiou]]+
  ^^^^^^^^^^^^^^^^
```

| In a Java pattern | What is special | What the tool does |
| --- | --- | --- |
| `.` `^` `$` `\Z` | Line ends are `\n`, `\r\n`, `\r`, U+0085, U+2028 and U+2029 | Writes that list out. With the `d` flag only `\n` counts, which gives a shorter result |
| `^` with `m` | Never matches at the end of the text | Keeps that |
| `[a-z&&[^b]]`, `[a[b]]` | Classes inside classes | Works the class out. A note says where Java 11 and 21 read it differently |
| `\p{Alpha}`, `\p{IsGreek}`, `\p{javaLowerCase}` | ASCII, Unicode and `java.lang.Character` names | Translates them, with the wider meaning under the `U` flag. Blocks such as `\p{InGreek}` are refused |
| `i` alone, and with `u` | ASCII letters only, or Java's own Unicode rule | Writes the other letters out where the target differs |
| `\b` | Counts an accent mark after a letter as part of the word; before Java 19 also letters outside ASCII | Uses ASCII letters and says so in a note. With the `U` flag it is exact |
| `\1` before the group | Never matches | Written as something that always fails, or refused inside a loop |
| `a{2}{3}` | The second count has no effect | Drops it, with a note |
| `\ca` | Not the same as `\cA` | Translates the character Java uses |

Refused as well: `\b{g}`, `\N{NAME}`, an empty side of `&&`, a lookbehind with an open-ended repeat, and `\p{Lu}` and other properties about case with the `i` flag.

## Python's regex module as a target

[`regex`](https://pypi.org/project/regex/) is a module you install next to Python's own `re`. It knows `\p{...}` and lookbehinds of any length, so many patterns that `--to python` refuses can go there:

```sh
node dist/cli.js --from js --to pyregex '/(?<=\$\s?)\p{Lu}{3}/u'
```

```text
regex.compile(r"(?<=\$[\t-\r \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]?)\p{Lu}{3}")

REWRITTEN SAFELY  \s covers a slightly different list of characters in JavaScript and Python regex (for example U+FEFF, U+0085 and U+001C). The list from JavaScript was written out.
  (?<=\$\s?)\p{Lu}{3}
        ^^
```

It looks like `re`, but some things mean something else:

| Topic | What the module does | What the tool does |
| --- | --- | --- |
| `\w` `\b` `\s` | Its lists include accent marks and leave out some numbers | Writes the list of the source, or sets `regex.ASCII` where that is the same |
| `i` flag | `i` also matches `İ`, and `I` also matches `ı` | Writes those letters out when the source does not agree |
| `(?i:...)` inside a choice | `(?i:s)\|[^A-Za-z]/` misses a match that is there | Writes both cases out |
| `[^\d\D]` and the like | Version 2026.9 reads it as any character, or stops with an internal error | Writes the set as a lookahead instead |
| `\z` | Not known | `\Z` |
| Sticky `y`, `A` and `\G` | `\G` pins a match to where the search starts | Puts `\G` in front |
| `a{e}` | Allows one typing error | Escapes the braces when the source means plain text |
| Lookbehind | Any length, matched from right to left as in JavaScript | Kept as it is |

Four things cannot be made the same and get a "behaves differently" note: a group inside a loop that is used by a backreference, when the loop can split the text in more than one way, as in `(\w+)*\1`; loops over an empty match, coming from JavaScript or PCRE2; an optional part with a conditional or a backreference, as in `(?(1)a|b)?`; and a sticky pattern after an empty match.

The output is checked on versions 2.5.148 and 2026.9.29 of the module. `regex` and `python-regex` are accepted as other names for `pyregex`.

## Python's regex module as a source

`--from pyregex` reads patterns written for the module. Use it to move to another engine, or to go back to plain `re`:

```sh
node dist/cli.js --from pyregex --to js --flags V '[[a-z]--[aeiou]]+' --text 'why me'
```

```text
/[b-df-hj-np-tv-z]+/u

REWRITTEN SAFELY  Version 1 of the regex module allows classes inside classes and the operators ||, ~~, && and --. The class was worked out and written in plain form.
  [[a-z]--[aeiou]]+
  ^^^^^^^^^^^^^^^^^

Python regex matches (simulated): "why"@0 "m"@4
JavaScript matches (simulated): "why"@0 "m"@4
```

Flags are `i`, `m`, `s`, `x`, `a`, `u`, `f` and `V` (version 1). Inside the pattern, `(?V0)` and `(?V1)` work too. Without a version the tool reads version 0, as the module does.

| Topic | What the module does | What the tool does |
| --- | --- | --- |
| `[[a-z]--[aeiou]]` | Class operators, in version 1 only | Works the class out. Without `V` the same text means something else, and is read that way |
| Groups with one name | They are one group with one number | Gives each its own number and says which. Refused when a reference could mean either one in a loop |
| `(?&name)`, `(?1)`, `(?R)`, `(?(DEFINE)...)` | Calls to a group | Writes the group out where it is called, or keeps the call for PCRE2. Recursion goes to PCRE2 only |
| `\m` `\M` | Start and end of a word | Lookarounds |
| `(?\|...)` `\K` `(*SKIP)` `(*PRUNE)` | As in PCRE2 | Kept for PCRE2, refused elsewhere |
| `a{,3}` | No minimum | `a{0,3}` |
| `f` flag | `ß` also matches `ss` | Converts one letter to one letter, with a note |
| `\p{Greek}` with `i` | Sometimes also the other cases of its letters, depending on what stands next to it | Looks at the letter itself, with a note. In a class the other cases always count, and are written out |
| `(?i:x)\|[^ab]` | Can miss matches when only part of a choice ignores case | Converts the written meaning, with a note |

Refused, because no other engine has anything like it or because the module itself does not give one clear answer: fuzzy matching such as `(?:foo){e<=1}`, named lists `\L<name>`, the `r`, `p`, `w`, `b` and `e` flags, `\N{NAME}`, a flag such as `(?a)` in the middle of a pattern, a class that holds both `\d` and `\D`, and a call to a group that stands inside a lookbehind. In version 1 with `i`, some class operators on large properties are refused too.

## What is simulated

- JavaScript matches on the web page come from your browser's own engine.
- Matches of Python, its `regex` module, PCRE2 and Java, on the web page and from `--text`, come from a simulator in this project and not from those engines. The tests compare the simulator with the real ones. It does not know what Java leaves in a group that did not match, and it sees whole characters where Java can see half an emoji; notes say where that matters.
- A few things are left out of the simulator, such as full case folding (`ß` and `ss`) in the `regex` module, and half an emoji in a Java lookbehind. The tool then says that the matches are not known and does not guess.
- The backtracking check is done by recheck, which reads JavaScript only. Other flavours are converted to JavaScript first, so the check is about the converted pattern.

## Known limits

Not supported, and refused with a reason:

- PCRE2 recursion, branch reset `(?|...)`, `\K`, `(*SKIP)` and `(*PRUNE)` towards anything but Python's `regex` module, and `\X` towards JavaScript and Python's `re`. In the `regex` module, `\K` inside an atomic group and a verb inside a group are refused too, because the two engines do not agree there
- PCRE2 callouts, `(*ACCEPT)`, `(*COMMIT)`, `(*THEN)`, `\C`, references to a group that has not finished, negated Unicode classes such as `[[:^alnum:]]`, and the `(?r)` and `(?aD)`-style options
- `\p{Lu}`, `\p{Ll}` and other properties that are about case, together with the `i` flag
- `\N{NAME}` and the `L` flag in Python
- Lookbehinds with backreferences, or with groups of varying length, to or from JavaScript
- From Python's `regex` module: see [Python's regex module as a source](#pythons-regex-module-as-a-source)
- From Java: see [Java as a source](#java-as-a-source)
- Towards Java: conditionals, script extensions, binary properties that Java does not have, and lookbehinds without a maximum length or with a backreference

Good to know:

- Results are for Python 3.11+, PCRE2 10.43+, Java 11+ and `regex` 2.5+. Syntax follows the newest versions, so a few things are accepted that older ones reject (`\z` needs Python 3.14, group names over 32 characters need PCRE2 10.44). `\B` in an empty string follows Python 3.14.
- Engines ship different Unicode versions, so newly added characters can differ.
- With `i`, JavaScript treats U+0345 (a combining Greek mark) as a letter. This one is not reported.
- PCRE2 has an optimisation called auto-possessification that is meant to be invisible but changes some results. In 10.49, `/.*\R/` does not match `"1\r"`, `/ *(?>(?:xy)?) /` does not match two spaces, `/(*UTF)\v*\S/` does not match U+2028, and a pattern that calls itself with `(?R)` can miss matches because its last item is taken as the end. For PCRE2 patterns the tool follows the documented meaning, and it adds `(*NO_AUTO_POSSESS)` where its own output could be affected.
- With `i` and `v` together, V8 does not match the other case of `\q{k}` and `\p{ASCII}`, which the specification asks for. The tool follows the specification and says so in a note.
- PCRE2 (10.49) ends a `\X` after one or two flag letters even when a combining mark follows. Java and the `regex` module keep the mark with the flag, as Unicode says. In 10.43 it also joins two emoji that stand side by side.
- V8 reports empty matches between the two halves of an emoji even with the `u` flag, which the specification does not allow. The tests ignore those.
- Patterns are checked for validity by this tool's own parser for Python and PCRE2, and by the running engine for JavaScript. Limits that depend on how an engine was built, such as the size of a compiled pattern, are not checked.

For stepping through a match, use [regex101](https://regex101.com/).

## Architecture and design

regex-port is one converter with three ways in: a web page, a command line tool and a library. There is no server and no database. The page runs entirely in the browser, and the command line tool runs entirely on your machine.

### Architecture diagram

The figures here are draw.io files in [docs/diagrams/](docs/diagrams/). To change one, open the `.drawio` file at https://app.diagrams.net or in the desktop app, save it uncompressed, and run `npm run diagrams` to draw the SVG again.

![Architecture: the web page, the command line tool and your own code all use one converter core](docs/diagrams/architecture.svg)

[Edit in draw.io](docs/diagrams/architecture.drawio)

- **Web page** (`web/index.html`, `web/app.ts`, `web/marks.ts`, `web/style.css`): the form, the stamps, the notes and the match tables. It does no heavy work itself.
- **Web workers** (`web/worker.ts`): one script, started four times: one converts, two match the sample text (source side and target side) and one runs the backtracking check. Each has a time limit, and the page stops and restarts a worker that runs too long or whose answer is no longer wanted.
- **Address bar**: the page keeps what you typed in the part of the URL after `#`, so a link reopens the same conversion. That part of a URL is not sent to the web server.
- **Command line tool** (`src/cli.ts`): reads the options, one pattern or a batch file, calls the library and prints text or JSON.
- **Library entry** (`src/index.ts`): `convert()`, which ties the parts below together, plus `toCode()` and `underline()`.
- **Parser** (`src/parser.ts`, with `src/java.ts` and `src/regexmod.ts` for what Java and Python's `regex` module do differently): one parser for the five flavours. It checks that the pattern is valid and produces a tree that records what each part matches.
- **Writer** (`src/generate.ts`, helped by `src/analyse.ts`): writes the tree in the target flavour and collects the notes.
- **Replacement strings** (`src/replacement.ts`): reads a replacement string in the source flavour and writes it in the target one.
- **Simulator** (`src/simulate.ts`): a small backtracking matcher that follows the rules of each engine. It shows Python, `regex`, PCRE2 and Java matches without those engines being installed.
- **Difference search** (`src/witness.ts`): runs the source and converted patterns on generated inputs in the simulator and returns one on which they differ.
- **Character tables** (`src/charset.ts`, `src/props.ts`): what `\w`, `\s`, `\d` and `\p{...}` stand for in each engine, and which letters count as the same when case is ignored.
- **Backtracking check** (`src/backtracking.ts`): converts the pattern to JavaScript and hands it to recheck, which is bundled and loaded only when the check runs.
- **Build script** (`scripts/build.mjs`): bundles the library and the command line tool into `dist/`, and the page, the worker and the `docs/` pages into `site/`.
- **GitHub Pages**: serves the files in `site/`. It only delivers files; it receives no patterns or text.
- **Tests** (`test/`): the only place where real Python, its `regex` module, PCRE2 and Java are run. The tool itself never starts another program.

### Main flows

What happens to one pattern:

![Steps: read, tree of meaning, write, result, and what happens when a step cannot go on](docs/diagrams/conversion.svg)

[Edit in draw.io](docs/diagrams/conversion.drawio)

Converting a pattern on the web page:

![Sequence: you type a pattern, workers convert it, match the sample text and check it, and the page shows the results](docs/diagrams/flow-web.svg)

[Edit in draw.io](docs/diagrams/flow-web.drawio)

Converting a file of patterns on the command line:

![Sequence: the command line tool reads the batch file, converts and checks each pattern, and prints rows and an exit code](docs/diagrams/flow-batch.svg)

[Edit in draw.io](docs/diagrams/flow-batch.drawio)

### Data model

There is no database. Everything is held in memory for the length of one conversion. These are the structures the code passes around:

![Data model: options, the parsed tree, the conversion with its notes and examples, and the replacement pieces](docs/diagrams/data-model.svg)

[Edit in draw.io](docs/diagrams/data-model.drawio)

- **Node** has one of nineteen kinds: `empty`, `never`, `char`, `set`, `dot`, `assert`, `wordb`, `group`, `atomic`, `look`, `quant`, `backref`, `cond`, `seq`, `alt`, and four for things that JavaScript and Python's `re` lack: `call`, `keep`, `grapheme` and `verb`. A node says what it matches, so `$` in Python and `$` in JavaScript become `assert` nodes of different kinds (`eosnl` and `eos`).
- **Note** is the unit of explanation. `code` is a stable name such as `dollar-newline`; `spans` point back into the source pattern.
- **Match** is a list: entry 0 is the whole match and entry `n` is group `n`.

Where state is kept:

| Place | What is kept | For how long |
| --- | --- | --- |
| Memory | The tree, the notes and the result | One call of `convert()` |
| URL hash on the web page | `from`, `to`, `pattern`, `flags`, `replacement` and `text` | Until the page is closed or the link is shared |
| Nowhere else | The page uses no cookies, no local storage and no requests after loading | |

Files read and written:

| File | Read or written by | Format |
| --- | --- | --- |
| Batch text file, or standard input | Command line tool, read | One pattern on each line; empty lines are skipped |
| Batch `.json` file | Command line tool, read | A list of strings, or of objects with `pattern` and optional `flags`, `replacement` and `name` |
| Standard output | Command line tool, written | Text, or JSON with `--json` |
| `dist/` and `site/` | Build script, written | Bundled JavaScript, type files and the static page |

The tool writes no other files and reads no configuration file.

### Design decisions

- **A tree of meaning, not of syntax.** The parser records what each part matches. The writer then never has to know how the source language spelled it, and adding a target means writing one more output form.
- **Refuse instead of guess.** When there is no exact form and no honest note to give, the result has no pattern at all. A wrong pattern that compiles is worse than none.
- **Three kinds of note with stable codes.** Scripts can act on `code` and on the exit code, while the message text stays free to be reworded.
- **The writer tries more than one flag setting.** For each target it writes the pattern with and without Unicode mode and keeps the one with the fewest differences.
- **A simulator instead of bundled engines.** It keeps the page small and lets the tool search for an input on which two patterns differ. The cost is that it has to be checked against the real engines, which the tests do.
- **Heavy work runs in web workers.** A pattern can take very long to match, and a worker can be stopped where the page itself cannot.
- **State lives in the URL hash.** A conversion can be shared as a link, and the hash is never sent to a server, so sharing does not break the promise that nothing leaves the browser.
- **The backtracking check is a separate entry.** recheck is much larger than the converter, so it is loaded only when the check is asked for.
- **One class per family of rules.** Java and the `regex` module each extend the base parser and override only what they do differently, so a fix to the shared part reaches all five.
- **No runtime dependencies in the converter.** The library works in a browser, in Node and in a worker without any setup.

## Project layout

| Path | What is in it |
| --- | --- |
| `src/parse.ts` | Picks the parser for a flavour |
| `src/parser.ts` | The parser for JavaScript, Python and PCRE2. It produces a tree that records what each part matches |
| `src/java.ts` | The same for Java, built on that parser |
| `src/regexmod.ts` | The same for Python's `regex` module |
| `src/generate.ts` | Writes the tree in the target flavour and collects the notes |
| `src/analyse.ts` | Questions about a tree that the parser, the writer and the simulator share, such as how long a part can be |
| `src/simulate.ts`, `src/witness.ts` | The simulator, and the search for an input on which two patterns differ |
| `src/charset.ts`, `src/props.ts` | Character lists, case folding and Unicode properties |
| `src/replacement.ts` | Replacement strings |
| `src/index.ts`, `src/backtracking.ts`, `src/cli.ts` | The library, the backtracking check and the command line tool |
| `web/` | The web page, its preview picture, `sitemap.xml` and `robots.txt` |
| `docs/theme.css`, `docs/theme.js` | The look of the converter and the documentation: colours for light and dark, type, spacing, stamps, and the light and dark switch |
| `docs/` | The documentation pages, and the figures as draw.io files and SVG in `docs/diagrams/` |
| `test/` | The corpus, the random pattern generator, and the programs that run Python, `regex`, PCRE2 and Java (`test/engines/`) |
| `scripts/build.mjs` | Builds `dist/` (library and command line tool) and `site/` (web page and docs) |
| `scripts/diagrams.mjs` | Draws the SVG files from the draw.io files |
| `scripts/preview.html` | The source of `web/preview.png`, the picture shown when a link is shared |

## Development

```sh
npm ci          # installs, then builds dist/ and site/
npm test
npm run build
npm run diagrams   # after changing a .drawio file
```

To look at the web page and the documentation locally, serve the built folder and open http://127.0.0.1:4731/ in a browser:

```sh
python3 -m http.server 4731 --bind 127.0.0.1 --directory site
```

## How it is tested

`npm test` runs patterns on Node, on `python3` and on the PCRE2 library, before and after conversion, and compares every match position and every group. When a JDK is installed, Java patterns and Java output are run on `java.util.regex` in the same way, and when the `regex` module is installed, so are its patterns and the output for it.

- A corpus of 1148 pattern and flag combinations in [test/corpus.ts](test/corpus.ts), each converted to all the other flavours, and run on about 12 inputs.
- 4,000 random patterns per run (3,000 without a JDK) from a fixed seed. `npm run fuzz -- 3000 7` runs 3,000 per flavour with another seed.
- 450 valid and invalid patterns, most of them in [test/syntax.txt](test/syntax.txt), to confirm that the tool rejects what the engines reject and that its output compiles.
- Character classes and case folding for every assigned code point.
- Every example shown to a user is run to confirm that it does show a difference.
- Unit tests for each module, with expected values written by hand, in [test/unit.test.ts](test/unit.test.ts). These need only Node.
- The web pages: titles, descriptions, share tags, heading order, the light and dark switch and the stamps, in [test/site.test.ts](test/site.test.ts). These need only Node.
- Fixed cases for batch mode, for the marks under each note and for Java and `regex` output, in [test/features.test.ts](test/features.test.ts). These need only Node.

A test fails if a result differs and the conversion had no "behaves differently" note.

- The pages under docs/ are checked against the code: every option and export must be described, and the printed examples, here and there, must be what the tool prints. The figures must match their draw.io files.

You need `python3` and the PCRE2 library (`brew install pcre2` or `apt install libpcre2-8-0`; 10.43 or newer). For the Java checks you also need a JDK, 11 or newer, with `javac` and `java` on the path or `JAVA_HOME` set. Without one the Java checks are skipped, and the first test says so. For the `pyregex` checks, run `pip install regex`.

```sh
npm test                                   # type check, then every suite
node --test test/convert.test.ts           # one suite; this one needs only Node
node --test test/unit.test.ts              # each module by itself; needs only Node
node --test test/features.test.ts          # batch mode, marks, Java and regex output; needs only Node
npm run fuzz -- 3000 7                     # 3,000 random patterns per flavour, seed 7
```

## Configuration

The tool has no configuration file and reads no environment variables. Everything is an option of the command or of `convert()`.

The tests read four environment variables, for running against other engine versions:

| Variable | Meaning | Default |
| --- | --- | --- |
| `PYTHON` | The Python to run | `python3` |
| `PYTHON_REGEX` | The Python that has the `regex` module | The value of `PYTHON` |
| `PCRE2_LIB` | Path to the PCRE2 8-bit library file | Found by the system's library search, then two usual install paths |
| `JAVA_HOME` | The JDK whose `bin/javac` and `bin/java` to run | `javac` and `java` from the path |

## Decisions made for the owner to confirm

These were choices with more than one reasonable answer. Each is easy to change.

| Decision | What was chosen | Why |
| --- | --- | --- |
| Which new engine first | Java, in both directions | A JDK was at hand to check every result on the real engine; Go was not |
| Which Java is read | Java 21 | The newest at hand. Where Java 11 reads a pattern differently, a note says so |
| Java versions | Output is meant for Java 11 and newer | Java 8 can start a match in the middle of an emoji in ways the marker does not fix. 11, 17 and 21 were tested |
| Java flags | Never `UNICODE_CASE` or `UNICODE_CHARACTER_CLASS` | Their rules match none of the other languages, so lists are written out instead. The output is longer but means the same |
| Name of the `regex` flavour | `pyregex`, with `regex` and `python-regex` as other names | `regex` alone could be read as "any regex" |
| `regex` module | Both directions. Fuzzy matching, named lists and the `r`, `p`, `w`, `b` and `e` flags are refused | No other engine has anything like them. Its own `\w` and `\b` match none of the other languages, so lists are written out |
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
