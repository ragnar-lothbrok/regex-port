# Contributing to regex-port

Thanks for taking the time. This project is open source under the [MIT licence](LICENSE), and contributions are accepted under the same licence.

## The most useful report

A pattern that converts wrongly. Please include:

- the source flavour, the target flavour and the flags
- the pattern
- a short input on which the two patterns give different results
- what each engine returns for it, and the engine versions (`node --version`, `python3 --version`, `pcre2test -C` or `php -v`)

A pattern that is converted with no "behaves differently" note, and still behaves differently, is the kind of bug this project exists to prevent. Those come first.

## What you need

- Node 24
- `python3`, 3.11 or newer
- The PCRE2 library, 10.43 or newer: `brew install pcre2` on macOS, `apt install libpcre2-8-0` on Debian and Ubuntu

Python and PCRE2 are only used by the tests. The converter has no runtime dependencies, and that should stay so.

## Setup

```sh
git clone https://github.com/ragnar-lothbrok/regex-port.git
cd regex-port
npm ci
npm test
```

`npm ci` also builds `dist/` and `site/`. Neither is committed.

## Tests

| Command | What it runs | Needs |
| --- | --- | --- |
| `npm test` | Type check, then every suite below | Node, Python, PCRE2 |
| `npm run typecheck` | The TypeScript compiler, without writing files | Node |
| `node --test test/convert.test.ts` | Fixed conversions and their notes | Node |
| `node --test test/unit.test.ts` | Each module by itself, with expected values written by hand | Node |
| `node --test test/features.test.ts` | Batch mode, the marks under notes, and fixed Java and `regex` output | Node |
| `node --test test/docs.test.ts` | The pages under `docs/` against the code | Node |
| `node --test test/syntax.test.ts` | Valid and invalid patterns against the engines; every converted pattern must compile | Node, Python, PCRE2; a JDK if present |
| `node --test test/engines.test.ts` | The corpus and random patterns on the real engines, before and after conversion | Node, Python, PCRE2; a JDK if present |
| `npm run fuzz -- 3000 7` | 3,000 random patterns per flavour with seed 7. Use other seeds too | Node, Python, PCRE2; a JDK if present |

To run against another engine version, set `PYTHON` to the Python to use and `PCRE2_LIB` to the path of a `libpcre2-8` library file. The automated checks run Python 3.11 with PCRE2 10.43 and Python 3.14 with PCRE2 10.50, and a change has to pass on both.

Java output is checked only when a JDK (11 or newer) is found: `javac` and `java` on the path, or under `JAVA_HOME`. Without one, the Java checks are skipped and the first test of `test/engines.test.ts` says so. If you change anything that Java output depends on, run the suites and a few fuzz seeds with a JDK, and with an older one too if you can (`JAVA_HOME=/path/to/jdk-11 npm test`): Java 11 and 17 differ from 21 in places.

Output for Python's `regex` module is checked only when the module is found: `pip install regex`, or set `PYTHON_REGEX` to a Python that has it.

The figures in the README are draw.io files in `docs/diagrams/`. After changing one, run `npm run diagrams`; a test compares the SVG files with their sources.

There is no automated browser test. If you change `web/`, open the page at desktop and phone width, try the example buttons, and check that the browser console stays empty.

## Code layout

- `src/parse.ts` reads a pattern by the rules of its own flavour into a tree. The tree records what a construct matches, not how it was written.
- `src/generate.ts` writes the tree in the target flavour and collects the notes.
- `src/simulate.ts` is a small matcher that follows each engine's rules. `src/witness.ts` uses it to find an input on which two patterns differ.
- `src/index.ts` is the library, `src/cli.ts` the command line tool and `web/` the page.
- `test/corpus.ts` holds the patterns with the inputs to try. `test/syntax.txt` holds valid and invalid patterns, one per line. `test/engines/engines.py` runs Python, its `regex` module and PCRE2, and `test/engines/JavaEngine.java` runs Java. `test/features.test.ts` holds fixed cases for batch mode, note marks, Java and `regex` output. `test/unit.test.ts` holds the unit tests, in the order of the files in `src/`.

## Conventions

- TypeScript in strict mode. Node runs the `.ts` files directly, so use only syntax that can be removed without changing the code: no enums, no namespaces, no parameter properties. Import with the `.ts` extension.
- Two spaces, single quotes, semicolons. There is no linter or formatter; match the code around your change.
- Comments say why, not what.
- A rule about an engine comes from its official documentation and is then checked against the engine itself. Where the two disagree, the engine wins and the difference is noted in the README.
- Never return a pattern that compiles but quietly means something else. If there is no exact form, add a "behaves differently" note with a small example, or refuse with a reason.
- Messages for users are short, plain sentences.
- Commit messages: one line in the imperative that says what changed, for example "Fix unit handling for \R". No issue-tracker prefixes are needed.

## Proposing a change

1. For anything larger than a bug fix, open an issue first, so that nobody builds something that will not be merged.
2. Create a branch from `main`.
3. Add a test that fails without your change. For a conversion, that is usually one line in `test/corpus.ts` with inputs that show the behaviour. For a syntax rule, one line in `test/syntax.txt`.
4. Run `npm test`, and `npm run fuzz` with two or three seeds if you touched `src/`.
5. Update the README when behaviour changes, and the pages under `docs/` when an option, an output field or an export changes. `test/docs.test.ts` fails if they fall behind.
6. Open a pull request that says what was wrong and how you checked the fix.

A reviewer looks for these things:

- the new test fails without the change and passes with it, on both engine versions
- no conversion lost its note: the corpus and the random patterns still show no unannounced difference
- no new runtime dependency
- notes and messages read clearly to someone who does not know the other language
- limits are stated plainly in the README, with no claims the tests do not back

## Data

Use invented sample text only, such as `notes.txt` or `"one" two`. Never put real personal data, real log lines, passwords, keys, tokens or `.env` files in patterns, tests, issues or pull requests. If a bug only shows on private text, cut it down to an invented input that still shows it.

## Security

A pattern that makes the converter itself hang or crash is a bug worth reporting. If you think a problem should not be discussed in public, open an issue that says so without the details, and ask for a private way to send them.
