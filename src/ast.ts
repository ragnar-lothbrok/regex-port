/**
 * The tree every flavour is parsed into. Nodes describe what a construct
 * matches, not how it was written, so `$` in JavaScript and `$` in Python
 * become different nodes.
 */
export type Flavour = 'js' | 'python' | 'pcre2' | 'java' | 'pyregex';

/** What a pattern can be converted to. "pyregex" is Python's third-party regex module. */
export type Target = Flavour;

/** Which characters count as "the same letter" when ignoring case. */
export type Fold = 'ascii' | 'js' | 'uni' | 'py' | 'pylow' | 'pyregex' | 'java'; // pylow: Python backreferences, java: with UNICODE_CASE

/** Which characters a shorthand such as \w stands for. */
export type EscMode = 'ascii' | 'js' | 'jsiu' | 'uni' | 'py' | 'pcre' | 'pyregex' | 'java'; // java: only for \b, where accent marks count as well
export type EscKind = 'd' | 'w' | 's' | 'h' | 'v';

export type Prop = {
  /** gc: general category, sc: script, scx: script extensions, bin: binary property. */
  kind: 'gc' | 'sc' | 'scx' | 'bin';
  value: string;
};

export type SetItem =
  | { t: 'range'; lo: number; hi: number }
  | { t: 'ranges'; ranges: [number, number][]; neg: boolean }
  | { t: 'esc'; k: EscKind; mode: EscMode; neg: boolean }
  | { t: 'prop'; prop: Prop; neg: boolean };

export type AssertKind =
  | 'search' // where this search started (\G); removed or rejected by the parser
  | 'bos' // start of the text
  | 'eos' // very end of the text
  | 'eosnl' // end of the text, or before one final \n
  | 'bolLf' // start, or after any \n
  | 'bolPcre' // start, or after a \n that is not the last character
  | 'bolJs' // start, or after \n \r U+2028 U+2029
  | 'eolLf' // end, or before any \n
  | 'eolJs'; // end, or before \n \r U+2028 U+2029

export type Node = (
  | { t: 'empty' }
  | { t: 'never' }
  | { t: 'char'; cp: number; i: Fold | null }
  /** `stray`: also matches a lone 0x85 byte, which \R does in PCRE2 without UTF mode. `dot`: this is how Java's "." is written out. */
  | { t: 'set'; neg: boolean; items: SetItem[]; i: Fold | null; stray?: boolean; dot?: boolean }
  | { t: 'dot'; excl: 'none' | 'lf' | 'js' }
  | { t: 'assert'; k: AssertKind }
  | { t: 'wordb'; neg: boolean; mode: EscMode }
  | { t: 'group'; n: number; name: string | null; body: Node }
  | { t: 'atomic'; body: Node }
  | { t: 'look'; ahead: boolean; neg: boolean; body: Node; at?: number }
  | { t: 'quant'; min: number; max: number; kind: 'greedy' | 'lazy' | 'possessive'; body: Node }
  | { t: 'backref'; n: number; i: Fold | null }
  | { t: 'cond'; n: number; yes: Node; no: Node }
  | { t: 'seq'; items: Node[] }
  /** `reset`: PCRE2's (?|...), where each alternative starts from the same group number. */
  | { t: 'alt'; items: Node[]; reset?: boolean }
  /** PCRE2: match group n again, or the whole pattern for 0. What the call captures is forgotten afterwards. */
  | { t: 'call'; n: number }
  /** PCRE2's \K: the reported match starts here. */
  | { t: 'keep' }
  /** One user-visible character, written \X. */
  | { t: 'grapheme' }
  /** PCRE2's (*SKIP) and (*PRUNE): no going back past this point. */
  | { t: 'verb'; k: 'SKIP' | 'PRUNE' }
) & {
  /** Where this piece was written in the source pattern: start and end index. */
  span?: Span;
};

/** A stretch of the source pattern, as [start, end) string indexes. */
export type Span = [start: number, end: number];

export type NoteKind = 'safe' | 'differs' | 'cannot';

export type Example = {
  /** A small pattern in the source flavour that shows the difference on its own. */
  pattern: string;
  flags: string;
  /** The same small pattern after conversion. */
  toPattern: string;
  toFlags: string;
  input: string;
};

export type Note = {
  kind: NoteKind;
  /** Stable identifier, for example "dollar-newline". */
  code: string;
  message: string;
  /** Position in the source pattern, when the note is about one place. */
  index?: number;
  /** Every place in the source pattern this note is about, in order. Absent for notes about the whole pattern. */
  spans?: Span[];
  example?: Example;
};

/** A small pattern in the source flavour that shows a difference on `input`. */
export type ExampleRequest = { pattern: string; flags: string; input: string };
/** A note whose example still has to be converted. */
export type ParserNote = Omit<Note, 'example'> & { ask?: ExampleRequest };

/** What one step of the engine's text cursor is. */
export type Unit = 'codepoint' | 'utf16' | 'byte';

export type Parsed = {
  flavour: Flavour;
  node: Node;
  groupCount: number;
  names: Map<string, number>;
  /** The regex module: groups with the same name are one group. Each further one has a number of its own here, above groupCount, and this gives its real number. */
  oneGroup?: Map<number, number>;
  /** Java: where the last character outside the BMP stands in the pattern, or -1. Java reads only the lookbehinds before it in whole characters. */
  lastAstral?: number;
  /** Names that several groups share, with all their numbers. `names` has the first. */
  shared: Map<string, number[]>;
  unit: Unit;
  /** Matches must start exactly where the search starts. */
  sticky: boolean;
  notes: ParserNote[];
};

export class RegexSyntaxError extends Error {
  index: number;
  constructor(message: string, index: number) {
    super(message);
    this.name = 'RegexSyntaxError';
    this.index = index;
  }
}

export const children = (n: Node): Node[] => {
  switch (n.t) {
    case 'group':
    case 'atomic':
    case 'look':
    case 'quant':
      return [n.body];
    case 'cond':
      return [n.yes, n.no];
    case 'seq':
    case 'alt':
      return n.items;
    default:
      return [];
  }
};

export const walk = (n: Node, visit: (n: Node) => void): void => {
  visit(n);
  for (const c of children(n)) walk(c, visit);
};

export const some = (n: Node, test: (n: Node) => boolean): boolean => test(n) || children(n).some((c) => some(c, test));

/** True when no match can set both groups, because they sit in different alternatives of the same choice. */
export const eitherOr = (root: Node, a: number, b: number): boolean => {
  const has = (n: Node, g: number) => some(n, (x) => x.t === 'group' && x.n === g);
  const both = children(root).find((c) => has(c, a) && has(c, b));
  return both ? eitherOr(both, a, b) : root.t === 'alt';
};

export const seq = (items: Node[]): Node => {
  const flat = items.flatMap((x) => (x.t === 'seq' ? x.items : x.t === 'empty' ? [] : [x]));
  return flat.length === 0 ? { t: 'empty' } : flat.length === 1 ? flat[0]! : { t: 'seq', items: flat };
};
