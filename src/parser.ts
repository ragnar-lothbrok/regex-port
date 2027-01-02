import { type EscKind, type EscMode, type Flavour, type Fold, type Node, type Parsed, type ParserNote, type Prop, RegexSyntaxError, type SetItem, type Unit, seq, some, walk } from './ast.ts';
import { callsItself, canBacktrack, groupBodies, len, pcreLookbehindError } from './analyse.ts';
import { MAX_CP, type Range, closeOver, complement, escContents, normalise, otherCases, variants } from './charset.ts';
import { parseJsProp, parsePcreProp } from './props.ts';

export type State = { i: boolean; m: boolean; s: boolean; x: boolean; xx: boolean; n: boolean; U: boolean; a: boolean; J: boolean; u: boolean; uc: boolean; d: boolean };

const ALLOWED: Record<Flavour, string> = { js: 'dgimsuvy', python: 'imsxau', pcre2: 'imsxnuADUJ', java: 'imsuUxd', pyregex: 'imsxaufVbeprwL' };

export const FLAG_HELP: Record<Flavour, Record<string, string>> = {
  js: { d: 'hasIndices', g: 'global', i: 'ignoreCase', m: 'multiline', s: 'dotAll', u: 'unicode', v: 'unicodeSets', y: 'sticky' },
  python: { i: 're.IGNORECASE', m: 're.MULTILINE', s: 're.DOTALL', x: 're.VERBOSE', a: 're.ASCII', u: 're.UNICODE (the default)' },
  pcre2: {
    i: 'PCRE2_CASELESS', m: 'PCRE2_MULTILINE', s: 'PCRE2_DOTALL', x: 'PCRE2_EXTENDED', n: 'PCRE2_NO_AUTO_CAPTURE',
    u: 'PCRE2_UTF | PCRE2_UCP', A: 'PCRE2_ANCHORED', D: 'PCRE2_DOLLAR_ENDONLY', U: 'PCRE2_UNGREEDY', J: 'PCRE2_DUPNAMES',
  },
  java: {
    i: 'Pattern.CASE_INSENSITIVE', m: 'Pattern.MULTILINE', s: 'Pattern.DOTALL', u: 'Pattern.UNICODE_CASE', U: 'Pattern.UNICODE_CHARACTER_CLASS',
    x: 'Pattern.COMMENTS', d: 'Pattern.UNIX_LINES',
  },
  pyregex: {
    i: 'regex.IGNORECASE', m: 'regex.MULTILINE', s: 'regex.DOTALL', x: 'regex.VERBOSE', a: 'regex.ASCII', u: 'regex.UNICODE (the default)', f: 'regex.FULLCASE', V: 'regex.VERSION1',
    b: 'regex.BESTMATCH', e: 'regex.ENHANCEMATCH', p: 'regex.POSIX', r: 'regex.REVERSE', w: 'regex.WORD', L: 'regex.LOCALE',
  },
};

const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';
const isOctal = (c: string | undefined) => c !== undefined && c >= '0' && c <= '7';
const isHex = (s: string) => /^[0-9a-fA-F]+$/.test(s);
const LETTERS: [number, number][] = [[0x41, 0x5a], [0x61, 0x7a]];
const range = (lo: number, hi = lo): SetItem => ({ t: 'range', lo, hi });

/** Format characters that PCRE2 counts as having a glyph: Cf without U+061C, U+180E and U+2066 to U+2069. */
const GLYPH_FORMATS: Range[] = [[0xad, 0xad], [0x600, 0x605], [0x6dd, 0x6dd], [0x70f, 0x70f], [0x890, 0x891], [0x8e2, 0x8e2], [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2064], [0x206a, 0x206f], [0xfeff, 0xfeff], [0xfff9, 0xfffb], [0x110bd, 0x110bd], [0x110cd, 0x110cd], [0x13430, 0x1343f], [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a], [0xe0001, 0xe0001], [0xe0020, 0xe007f]];
/** What PCRE2 takes for POSIX syntax: [:…:], [.….] or [=…=], seen from just after the bracket. */
const POSIX_LIKE = /^([:.=])(?:\\[\]\\]|(?!\[\1|\\[\]\\])[^\]])*?\1\]/;

export class Parser {
  src: string;
  flavour: Flavour;
  pos = 0;
  st: State;
  unit: Unit = 'codepoint';
  jsU = false;
  jsV = false;
  dollarEndOnly = false;
  sticky = false;
  groupCount = 0;
  totalGroups = 0;
  hasNamed = false;
  names = new Map<string, number>();
  shared = new Map<string, number[]>();
  /** Names that were looked up, to catch one that is given to another group afterwards. */
  usedNames = new Map<string, number>();
  notes: ParserNote[] = [];
  open: number[] = [];
  closed = new Set<number>();
  pendingNames: { name: string; index: number; node: Extract<Node, { t: 'cond' | 'call' }> }[] = [];
  droppedLayout = false;
  /** Where the piece that starts at each index ends, to give notes a span. */
  ends = new Map<number, number>();

  constructor(src: string, flags: string, flavour: Flavour) {
    this.src = src;
    this.flavour = flavour;
    for (const f of flags) if (!ALLOWED[flavour].includes(f)) throw new RegexSyntaxError(`Unknown ${flavour} flag "${f}"`, 0);
    const has = (f: string) => flags.includes(f);
    this.st = { i: has('i'), m: has('m'), s: has('s'), x: has('x'), xx: false, n: has('n'), U: has('U'), a: has('a'), J: has('J'), u: flavour === 'java' && (has('u') || has('U')), uc: flavour === 'java' && has('U'), d: has('d') };
    if (flavour === 'js') {
      this.jsV = has('v');
      this.jsU = has('u') || this.jsV;
      this.unit = this.jsU ? 'codepoint' : 'utf16';
      this.sticky = has('y');
      // Let the engine itself reject invalid JavaScript patterns.
      try {
        new RegExp(src, flags);
      } catch (e) {
        throw new RegexSyntaxError((e as Error).message, 0);
      }
    }
    if (flavour === 'python' && has('a') && has('u')) throw new RegexSyntaxError('ASCII and UNICODE flags are incompatible', 0);
    if (flavour === 'pcre2') {
      this.unit = has('u') ? 'codepoint' : 'byte';
      this.st.a = !has('u');
      this.dollarEndOnly = has('D');
      this.sticky = has('A');
      this.leadingVerbs();
      this.asciiBase = this.st.a;
    }
    this.scanGroups();
  }

  // --- helpers ---

  get js() { return this.flavour === 'js'; }
  get py() { return this.flavour === 'python'; }
  get pcre() { return this.flavour === 'pcre2'; }
  peek(o = 0): string | undefined { return this.src[this.pos + o]; }
  at(s: string): boolean { return this.src.startsWith(s, this.pos); }
  eat(s: string): boolean {
    if (!this.at(s)) return false;
    this.pos += s.length;
    return true;
  }
  fail(message: string, index = this.pos): never { throw new RegexSyntaxError(message, index); }
  cannot(code: string, message: string, index: number): Node {
    this.notes.push({ kind: 'cannot', code, message, index });
    return { t: 'empty' };
  }
  until(end: string, what: string): string {
    const i = this.src.indexOf(end, this.pos);
    if (i < 0) this.fail(`Missing ${end} after ${what}`);
    const s = this.src.slice(this.pos, i);
    this.pos = i + end.length;
    return s;
  }
  get fold(): Fold | null {
    if (!this.st.i) return null;
    if (this.js) return this.jsU ? 'uni' : 'js';
    if (this.py) return this.st.a ? 'ascii' : 'py';
    return this.unit === 'codepoint' ? 'uni' : 'ascii';
  }
  mode(k: EscKind): EscMode {
    if (this.js) return k === 's' ? 'js' : k === 'w' && this.jsU && this.st.i ? 'jsiu' : 'ascii';
    if (k === 'h' || k === 'v') return 'uni';
    if (this.st.a) return 'ascii';
    if (k === 'd') return 'uni';
    return this.py ? 'py' : 'pcre';
  }

  leadingVerbs(): void {
    for (;;) {
      const m = /^\(\*([A-Z0-9_]+)(=\d+)?\)/.exec(this.src.slice(this.pos));
      if (!m) return;
      const start = this.pos;
      if (m[1] === 'UTF') this.unit = 'codepoint';
      else if (m[1] === 'UCP') this.st.a = false;
      else if (/^(NO_JIT|NO_START_OPT|NO_AUTO_POSSESS|NO_DOTSTAR_ANCHOR|LIMIT_\w+)$/.test(m[1]!)) {
        this.notes.push({ kind: 'safe', code: 'engine-option', message: `${m[0]} only tunes the PCRE2 engine, so it was dropped.`, index: start });
      } else if (m[1] !== 'LF') return; // reported when the parser reaches it
      this.pos += m[0].length;
    }
  }

  /** Count groups up front: \10 and \k mean different things depending on them. */
  scanGroups(): void {
    let inClass = false;
    const noCapture = this.st.n;
    /** Open parentheses. Alternatives of (?|...) all count from `from`. */
    const open: ({ from: number; most: number } | null)[] = [];
    const branchEnd = (o: { from: number; most: number } | null | undefined, last: boolean) => {
      if (!o) return;
      o.most = Math.max(o.most, this.totalGroups);
      this.totalGroups = last ? o.most : o.from;
    };
    for (let i = this.pos; i < this.src.length; i++) {
      const c = this.src[i];
      if (c === '\\') {
        if (this.pcre && this.src[i + 1] === 'Q') {
          const e = this.src.indexOf('\\E', i);
          i = e < 0 ? this.src.length : e + 1;
        } else i++;
      } else if (inClass) {
        const posix = this.pcre && c === '[' ? /^\[:\^?[a-zA-Z]*:\]/.exec(this.src.slice(i)) : null;
        if (posix) i += posix[0].length - 1;
        else if (c === ']') inClass = false;
      } else if (c === '[') {
        inClass = true;
        if (!this.js) {
          if (this.src[i + 1] === '^') i++;
          if (this.src[i + 1] === ']') i++;
        }
      } else if (c === '#' && this.st.x) {
        const e = this.src.indexOf('\n', i);
        i = e < 0 ? this.src.length : e;
      } else if (c === '|') branchEnd(open[open.length - 1], false);
      else if (c === ')') branchEnd(open.pop(), true);
      else if (c === '(') {
        const rest = this.src.slice(i + 1);
        if (!rest.startsWith('?#')) open.push(this.pcre && rest.startsWith('?|') ? { from: this.totalGroups, most: 0 } : null);
        if (/^\?(P?<(?![=!])|'(?=[^']*'))/.test(rest)) {
          this.totalGroups++;
          this.hasNamed = true;
        } else if (rest.startsWith('?#')) {
          const e = this.src.indexOf(')', i);
          i = e < 0 ? this.src.length : e;
        } else if (/^\?\((?![?*])/.test(rest)) {
          open.push(null); // the condition in (?(1)...) is not a group
          i += 2;
        } else if (!/^[?*]/.test(rest) && !noCapture) this.totalGroups++;
      }
    }
  }

  // --- structure ---

  parse(): Parsed {
    if (this.py) this.pythonGlobalFlags();
    let node = this.alternatives();
    if (this.pos < this.src.length) this.fail('Unmatched closing parenthesis');
    for (const p of this.pendingNames) {
      const n = this.names.get(p.name);
      if (n === undefined) this.fail(`Unknown group name "${p.name}"`, p.index);
      p.node.n = n;
      if (p.node.t === 'cond' && this.shared.has(p.name)) this.cannot('duplicate-name', `The condition asks about "${p.name}", a name that several groups have. Ask about a number instead.`, p.index);
    }
    node = this.liftG(node);
    this.checkLookbehinds(node);
    if (some(node, (x) => x.t === 'call') && callsItself(node)) this.cannot('recursion-loop', 'A group calls itself before it has matched anything, so the pattern can go round for ever. Engines stop with an error when that happens.', 0);
    if (this.droppedLayout)
      this.notes.unshift({ kind: 'safe', code: 'verbose', message: 'Comments and layout whitespace were removed. The converted pattern is written in the compact form.' });
    for (const n of this.notes) if (n.index !== undefined) n.spans = [[n.index, this.ends.get(n.index) ?? Math.min(n.index + 1, this.src.length)]];
    return { flavour: this.flavour, node, groupCount: this.groupCount, names: this.names, shared: this.shared, unit: this.unit, sticky: this.sticky, notes: this.notes };
  }

  /** Python and PCRE2 reject lookbehinds whose length they cannot work out. */
  checkLookbehinds(root: Node): void {
    if (this.js) return;
    const groups = groupBodies(root);
    walk(root, (n) => {
      if (n.t !== 'look' || n.ahead) return;
      if (this.pcre) {
        const problem = pcreLookbehindError(n.body, groups, this.unit === 'byte');
        if (problem) this.fail(problem, n.at);
      } else {
        const { min, max } = len(n.body, { groups });
        if (min !== max) this.fail('Python needs a lookbehind to have a fixed length', n.at);
      }
    });
  }

  /** \G at the very start is the same as the sticky / anchored flag. */
  liftG(node: Node): Node {
    if (!this.gSeen.length) return node;
    if (node.t === 'seq' && node.items[0] === this.gSeen[0] && this.gSeen.length === 1) {
      this.sticky = true;
      return seq(node.items.slice(1));
    }
    if (node === this.gSeen[0]) {
      this.sticky = true;
      return { t: 'empty' };
    }
    this.cannot('g-anchor', '\\G is only supported as the first item of the pattern.', 0);
    return node;
  }
  gSeen: Node[] = [];

  pythonGlobalFlags(): void {
    let seen = this.st.a ? 'a' : '';
    for (;;) {
      if (this.st.x) this.skipLayout();
      const m = /^\(\?([a-zA-Z]+)\)/.exec(this.src.slice(this.pos));
      if (!m) return;
      this.pyFlags(m[1]!, this.st, true);
      seen += m[1]!;
      if (seen.includes('a') && seen.includes('u')) this.fail('ASCII and UNICODE flags are incompatible');
      this.pos += m[0].length;
    }
  }

  pyFlags(letters: string, st: State, on: boolean): void {
    for (const f of letters) {
      if (f === 'L') this.cannot('locale', 'The LOCALE flag only works on bytes patterns and depends on the machine, so it cannot be converted.', this.pos);
      else if (f === 'a') st.a = true;
      else if (f === 'u') st.a = false;
      else if ('imsx'.includes(f)) st[f as 'i'] = on;
      else this.fail(`Unknown inline flag "${f}"`);
    }
  }

  skipLayout(): void {
    const ws = this.pcre && this.unit === 'codepoint' ? /[\t\n\v\f\r \u0085\u200e\u200f\u2028\u2029]/ : /[\t\n\v\f\r ]/;
    for (;;) {
      const c = this.peek();
      if (c !== undefined && ws.test(c)) this.pos++;
      else if (c === '#') {
        const e = this.src.indexOf('\n', this.pos);
        this.pos = e < 0 ? this.src.length : e + 1;
      } else return;
      this.droppedLayout = true;
    }
  }

  /** Skip things that produce nothing: comments, layout, empty \Q\E. */
  skipNothing(): void {
    for (;;) {
      const before = this.pos;
      if (this.st.x) this.skipLayout();
      if (!this.js && this.at('(?#')) {
        this.until(')', 'comment');
        this.droppedLayout = true;
      }
      if (this.pcre) while (this.eat('\\Q\\E') || (!this.quoting && this.eat('\\E')));
      if (this.pos === before) return;
    }
  }
  quoting = false;

  alternatives(): Node {
    const saved = this.st;
    this.st = { ...saved };
    const alts: Node[] = [];
    do alts.push(this.sequence());
    while (this.eat('|'));
    this.st = saved;
    return alts.length === 1 ? alts[0]! : { t: 'alt', items: alts };
  }

  /** The inside of (?|...): every alternative numbers its groups from the same place. */
  resetAlternatives(): Node {
    const saved = this.st;
    this.st = { ...saved };
    const from = this.groupCount;
    let most = from;
    const alts: Node[] = [];
    do {
      this.groupCount = from;
      alts.push(this.sequence());
      most = Math.max(most, this.groupCount);
    } while (this.eat('|'));
    this.groupCount = most;
    this.st = saved;
    this.close();
    // Without groups, or with a single alternative, there is nothing to number again.
    return alts.length === 1 ? alts[0]! : { t: 'alt', items: alts, ...(most > from ? { reset: true } : {}) };
  }

  sequence(): Node {
    const items: Node[] = [];
    for (;;) {
      if (!this.quoting) this.skipNothing();
      const c = this.peek();
      if (c === undefined || (!this.quoting && (c === '|' || c === ')'))) break;
      const start = this.pos;
      const r = this.atom();
      if (!r) {
        this.ends.set(start, this.pos);
        continue;
      }
      r.node.span ??= [start, this.pos];
      const node = this.quantified(r.node, r.repeatable, start);
      node.span ??= [start, this.pos];
      this.ends.set(start, this.pos);
      items.push(node);
    }
    return seq(items);
  }

  quantifier(): { min: number; max: number } | null {
    const c = this.peek();
    if (c === '*' || c === '+' || c === '?') {
      this.pos++;
      return { min: c === '+' ? 1 : 0, max: c === '?' ? 1 : Infinity };
    }
    if (c !== '{') return null;
    const rest = this.src.slice(this.pos);
    const m = this.js
      ? /^\{(\d+)(,(\d*))?\}/.exec(rest)
      : this.py
        ? /^\{(\d*)(,(\d*))?\}/.exec(rest)
        : /^\{[ \t]*(\d*)[ \t]*(,[ \t]*(\d*)[ \t]*)?\}/.exec(rest);
    if (!m) return null;
    const [all, lo, comma, hi] = m;
    if (this.py ? all === '{}' : !lo && !hi) return null;
    const min = lo ? Number(lo) : 0;
    const max = comma === undefined ? min : hi ? Number(hi) : Infinity;
    if (max < min) this.fail('Numbers out of order in {} quantifier');
    if (this.pcre && (min > 65535 || (max !== Infinity && max > 65535))) this.fail('Number too big in {} quantifier');
    this.pos += all.length;
    return { min, max };
  }

  quantified(node: Node, repeatable: boolean, start: number): Node {
    if (this.quoting) return node;
    this.skipNothing();
    const qpos = this.pos;
    const q = this.quantifier();
    if (!q) return node;
    if (!repeatable) this.fail('Nothing to repeat', qpos);
    if (this.pcre && this.st.x) this.skipLayout();
    let kind: 'greedy' | 'lazy' | 'possessive' = this.st.U ? 'lazy' : 'greedy';
    if (this.eat('?')) kind = this.st.U ? 'greedy' : 'lazy';
    else if (!this.js && this.eat('+')) kind = 'possessive';
    if (!this.js) {
      this.skipNothing();
      const again = this.pos;
      if (this.quantifier()) this.fail('Multiple repeat', again);
    }
    // Without the u flag JavaScript repeats only the second half of a surrogate pair,
    // and PCRE2 without UTF repeats only the last byte.
    if (node.t === 'char' && ((this.unit === 'utf16' && node.cp > 0xffff) || (this.unit === 'byte' && node.cp > 127)))
      return this.cannot('split-char', `The quantifier applies to only part of "${String.fromCodePoint(node.cp)}" because the pattern is not in Unicode mode. Add the u flag to the source pattern first.`, start);
    // Python runs each pass of a possessive loop on its own and never goes back into it.
    if (this.py && kind === 'possessive' && canBacktrack(node)) node = { t: 'atomic', body: node };
    return { t: 'quant', ...q, kind, body: node };
  }

  char(cp: number): Node { return { t: 'char', cp, i: this.fold }; }

  takeChar(): number {
    const cp = this.src.codePointAt(this.pos)!;
    this.pos += cp > 0xffff ? 2 : 1;
    return cp;
  }

  literal(cp: number): { node: Node; repeatable: boolean } { return { node: this.char(cp), repeatable: true }; }

  atom(): { node: Node; repeatable: boolean } | null {
    const start = this.pos;
    const c = this.peek()!;
    if (this.quoting) {
      if (this.eat('\\E')) {
        this.quoting = false;
        return null;
      }
      const cp = this.takeChar();
      // A quantifier after \E applies to the last quoted character.
      if (this.eat('\\E')) this.quoting = false;
      return this.literal(cp);
    }
    const a = (k: 'bos' | 'eos' | 'eosnl' | 'bolLf' | 'bolPcre' | 'bolJs' | 'eolLf' | 'eolJs') => ({ node: { t: 'assert', k } as Node, repeatable: false });
    switch (c) {
      case '^':
        this.pos++;
        return a(!this.st.m ? 'bos' : this.js ? 'bolJs' : this.py ? 'bolLf' : 'bolPcre');
      case '$':
        this.pos++;
        if (this.st.m) return a(this.js ? 'eolJs' : 'eolLf');
        return a(this.js || this.dollarEndOnly ? 'eos' : 'eosnl');
      case '.':
        this.pos++;
        return { node: { t: 'dot', excl: this.st.s ? 'none' : this.js ? 'js' : 'lf' }, repeatable: true };
      case '[':
        this.pos++;
        return { node: this.charClass(start), repeatable: true };
      case '(':
        this.pos++;
        return this.group(start);
      case '\\':
        return this.escape();
      case '*':
      case '+':
      case '?':
        return this.fail('Nothing to repeat');
      case '{': {
        const q = this.quantifier();
        if (q) this.fail('Nothing to repeat', start);
      }
    }
    return this.literal(this.wholeChar(this.takeChar(), start));
  }

  /** Reject half surrogate pairs typed directly into the pattern. */
  wholeChar(cp: number, start: number): number { return cp >= 0xd800 && cp <= 0xdfff ? this.codePoint(cp, start) : cp; }

  name(end: string): string {
    const at = this.pos;
    let raw = this.until(end, 'group name');
    if (this.js) raw = raw.replace(/\\u(?:\{([0-9a-fA-F]+)\}|([0-9a-fA-F]{4}))/g, (_, a: string, b: string) => String.fromCodePoint(parseInt(a ?? b, 16)));
    const ok = this.js || /^[\p{L}\p{Nl}_][\p{L}\p{N}\p{Mn}\p{Mc}\p{Pc}_]*$/u.test(raw);
    if (!ok || (this.unit === 'byte' && /[^\x00-\x7f]/.test(raw))) this.fail(`Bad group name "${raw}"`, at);
    if (this.pcre && raw.length > 128) this.fail('Group name is too long', at);
    return raw;
  }

  capture(name: string | null, start: number): Node {
    const n = ++this.groupCount;
    if (name !== null) {
      if (this.names.has(name) && this.names.get(name) !== n) {
        if (this.py) this.fail(`Redefinition of group name "${name}"`, start);
        if (this.pcre && !this.st.J) this.fail(`Two groups are called "${name}", which needs the J flag`, start);
        if (this.pcre && this.usedNames.has(name)) this.cannot('duplicate-name', `"${name}" is used before a second group gets the same name. PCRE2 then looks at both groups, which has no equivalent.`, start);
        this.shared.set(name, [...(this.shared.get(name) ?? [this.names.get(name)!]), n]);
      } else {
        for (const [other, k] of this.names) if (k === n && other !== name) this.fail('Groups with the same number must have the same name', start);
        this.names.set(name, n);
      }
    }
    this.open.push(n);
    const body = this.alternatives();
    this.open.pop();
    this.close();
    this.closed.add(n);
    return { t: 'group', n, name, body };
  }

  close(): void { if (!this.eat(')')) this.fail('Missing closing parenthesis'); }

  inner(): Node {
    const body = this.alternatives();
    this.close();
    return body;
  }

  innerBehind(): Node {
    this.behind++;
    const body = this.innerLook();
    this.behind--;
    return body;
  }
  behind = 0;

  innerLook(): Node {
    this.looking++;
    const body = this.inner();
    this.looking--;
    return body;
  }
  looking = 0;

  group(start: number): { node: Node; repeatable: boolean } | null {
    const done = (node: Node, repeatable = true) => ({ node, repeatable });
    if (this.pcre && this.peek() === '*') return this.verb(start);
    if (this.peek() !== '?') {
      if (this.st.n) return done(this.inner());
      return done(this.capture(null, start));
    }
    this.pos++;
    if (this.eat(':')) return done(this.inner());
    if (this.eat('=')) return done({ t: 'look', ahead: true, neg: false, body: this.innerLook() });
    if (this.eat('!')) return done({ t: 'look', ahead: true, neg: true, body: this.innerLook() });
    if (this.eat('<=')) return done({ t: 'look', ahead: false, neg: false, body: this.innerBehind(), at: start });
    if (this.eat('<!')) return done({ t: 'look', ahead: false, neg: true, body: this.innerBehind(), at: start });
    if (!this.py && this.eat('<')) return done(this.capture(this.name('>'), start));
    if (this.js) return done(this.scopedFlags(start)!);
    if (this.eat('>')) return done({ t: 'atomic', body: this.inner() });
    if (this.eat('P<')) return done(this.capture(this.name('>'), start));
    if (this.eat('P=')) {
      const at = this.pos;
      return done(this.namedRef(this.name(')'), at));
    }
    if (this.eat('(')) return done(this.conditional(start));
    if (this.pcre) {
      if (this.eat("'")) return done(this.capture(this.name("'"), start));
      if (this.eat('|')) return done(this.resetAlternatives());
      const call = /^(R|[+-]?\d+|&\w+|P>\w+)\)/u.exec(this.src.slice(this.pos));
      if (call) {
        this.pos += call[0].length;
        return done(this.call(call[1]!.replace(/^(&|P>)/, ''), start));
      }
      if (/^(R|[+-]?\d|&|P>|C)/.test(this.src.slice(this.pos))) {
        const callout = this.peek() === 'C';
        this.until(')', 'group');
        return done(
          callout
            ? this.cannot('callout', 'Callouts (?C) call back into the host program and exist only in PCRE2.', start)
            : this.cannot('recursion', 'This form of subroutine call is not supported.', start),
        );
      }
    }
    const node = this.scopedFlags(start);
    return node ? done(node) : null;
  }

  /** (?R), (?1), (?-1), (?&name), \g<1> and friends: match that group again. */
  call(what: string, start: number): Node {
    const node: Extract<Node, { t: 'call' }> = { t: 'call', n: 0 };
    if (what === 'R') return node;
    if (!/^[+-]?\d+$/.test(what)) {
      this.pendingNames.push({ name: what, index: start, node });
      return node;
    }
    node.n = what[0] === '-' ? this.groupCount + 1 + Number(what) : what[0] === '+' ? this.groupCount + Number(what) : Number(what);
    if (node.n < (/^0+$/.test(what) ? 0 : 1) || node.n > this.totalGroups) this.fail(`Call to group ${what}, which does not exist`, start);
    return node;
  }

  /** (?i:...) in every flavour and (?i) in PCRE2. */
  scopedFlags(start: number): Node | null {
    const m = /^(\^?)([a-zA-Z]*)(?:-([a-zA-Z]*))?([:)])/.exec(this.src.slice(this.pos));
    if (!m) this.fail('Unknown group syntax (?', start);
    const [all, caret, on, off, end] = m as unknown as [string, string, string, string | undefined, string];
    if (this.py && end === ')') this.fail(off === undefined ? 'Global flags must be at the start of the expression' : 'Missing : after inline flags', start);
    if (this.py && caret) this.fail('Unknown group syntax (?^', start);
    const st: State = { ...this.st };
    if (caret) st.i = st.m = st.s = st.x = st.n = false;
    if (this.pcre) {
      const set = (letters: string, v: boolean) => {
        for (let k = 0; k < letters.length; k++) {
          const f = letters[k]!;
          if (f === 'x') {
            st.x = v;
            st.xx = v && letters.includes('xx');
          } else if ('imsnU'.includes(f)) st[f as 'i'] = v;
          else if (f === 'a' && !'DSWPT'.includes(letters[k + 1] ?? '-')) st.a = v || this.asciiBase;
          else if (f === 'a') this.cannot('pcre-ascii-option', `The inline option "a${letters[k + 1]}" limits only some classes to ASCII. This tool knows (?a), which limits all of them.`, start);
          else if (f === 'r') this.cannot('pcre-ascii-option', 'The inline option "r" stops ASCII letters from matching others when case is ignored. Other engines have no such switch.', start);
          else if (f === 'J') st.J = v;
          else if (!'DSWPT'.includes(f)) this.fail(`Unknown inline option "${f}"`, start);
        }
      };
      set(on, true);
      set(off ?? '', false);
    } else {
      if ([...on].some((f) => off?.includes(f))) this.fail('Inline flag turned on and off', start);
      if (on.includes('a') && on.includes('u')) this.fail('Inline flags a and u are incompatible', start);
      if (this.py && /[auL]/.test(off ?? '')) this.fail('Inline flags a, u and L cannot be turned off', start);
      if (this.py && off === '') this.fail('Missing flag after -', start);
      this.pyFlags(on, st, true);
      this.pyFlags(off ?? '', st, false);
    }
    this.pos += all.length;
    if (end === ')') {
      this.st = st; // lasts until the enclosing group ends, across | as well
      return null;
    }
    const saved = this.st;
    this.st = st;
    const body = this.inner();
    this.st = saved;
    return body;
  }

  verb(start: number): { node: Node; repeatable: boolean } {
    const m = /^\*([a-zA-Z_]*)(:?)/.exec(this.src.slice(this.pos))!;
    const alias: Record<string, string> = {
      atomic: '>', pla: '=', positive_lookahead: '=', nla: '!', negative_lookahead: '!', plb: '<=', positive_lookbehind: '<=', nlb: '<!', negative_lookbehind: '<!',
    };
    const kind = m[2] && alias[m[1]!];
    if (kind) {
      this.pos += m[0].length;
      const body = kind === '>' ? this.inner() : kind.startsWith('<') ? this.innerBehind() : this.innerLook();
      return { node: kind === '>' ? { t: 'atomic', body } : { t: 'look', ahead: !kind.startsWith('<'), neg: kind.endsWith('!'), body, at: start }, repeatable: true };
    }
    if (/^\*(F|FAIL)\)/.test(this.src.slice(this.pos))) {
      this.until(')', 'verb');
      return { node: { t: 'look', ahead: true, neg: true, body: { t: 'empty' }, at: start }, repeatable: false };
    }
    const plain = /^\*(SKIP|PRUNE)\)/.exec(this.src.slice(this.pos));
    if (plain) {
      this.pos += plain[0].length;
      return { node: { t: 'verb', k: plain[1] as 'SKIP' | 'PRUNE' }, repeatable: false };
    }
    this.until(')', 'verb');
    return { node: this.cannot('verb', `${this.src.slice(start, this.pos)} is a PCRE2 control verb with no equivalent in Python or JavaScript.`, start), repeatable: false };
  }

  conditional(start: number): Node {
    const at = this.pos;
    if (this.pcre && /^(\?|\*)/.test(this.src.slice(this.pos))) {
      const cond = this.group(at - 1)!.node;
      const [yes, no] = this.branches();
      if (cond.t !== 'look') return this.cannot('conditional', 'This kind of condition is not supported.', start);
      return { t: 'alt', items: [seq([cond, yes]), seq([{ ...cond, neg: !cond.neg }, no])] };
    }
    let ref = this.until(')', 'condition');
    if (this.pcre) ref = ref.replace(/^<(.*)>$|^'(.*)'$/, (_, a: string, b: string) => a ?? b);
    const node = { t: 'cond' as const, n: 0, yes: { t: 'empty' } as Node, no: { t: 'empty' } as Node };
    if (this.py ? /^\d+$/.test(ref) : /^[+-]?\d+$/.test(ref)) {
      node.n = /^[+-]/.test(ref) ? this.groupCount + Number(ref) + (ref[0] === '-' ? 1 : 0) : Number(ref);
      if (node.n < 1 || node.n > this.totalGroups) this.fail(`Reference to group ${ref}, which does not exist`, at);
    } else if (this.pcre && ref === 'DEFINE' && !this.names.has(ref)) {
      const body = this.inner();
      if (body.t === 'alt' && !body.reset) this.fail('A DEFINE group has more than one branch', at);
      return { t: 'quant', min: 0, max: 0, kind: 'greedy', body }; // never run where it stands, only called
    } else if (this.pcre && /^(R\d*|R&\w+|VERSION.*)$/.test(ref) && !this.names.has(ref)) {
      this.branches();
      return this.cannot('conditional', `The condition (${ref}) exists only in PCRE2.`, start);
    } else this.pendingNames.push({ name: ref, index: at, node });
    [node.yes, node.no] = this.branches();
    return node;
  }

  branches(): [Node, Node] {
    const at = this.pos;
    const body = this.inner();
    if (body.t !== 'alt') return [body, { t: 'empty' }];
    if (body.items.length > 2) this.fail('Conditional group has more than two branches', at);
    return [body.items[0]!, body.items[1]!];
  }

  // --- references ---

  ref(n: number, start: number): Node {
    if (n < 1 || n > this.totalGroups) this.fail(`Reference to group ${n}, which does not exist`, start);
    if (this.py && (this.open.includes(n) || n > this.groupCount)) this.fail(`Cannot refer to group ${n} before it has finished`, start);
    if (!this.js && !this.closed.has(n))
      return this.cannot('forward-reference', `\\${n} refers to a group that has not finished yet. PCRE2 uses the text from an earlier loop pass; the other engines cannot do that.`, start);
    if (this.js && this.behind > 0)
      return this.cannot('lookbehind-direction', 'JavaScript matches lookbehinds from right to left, so a backreference inside one has no equivalent elsewhere.', start);
    if (this.js && !this.closed.has(n)) {
      this.notes.push({ kind: 'safe', code: 'forward-reference', index: start, message: `\\${n} points at a group that has not matched yet. In JavaScript that always matches the empty string, so it was removed.` });
      return { t: 'empty' };
    }
    return { t: 'backref', n, i: this.fold === 'py' ? 'pylow' : this.fold };
  }
  namedRef(name: string, at: number): Node {
    const n = this.names.get(name);
    this.usedNames.set(name, at);
    const all = (this.shared.get(name) ?? []).filter((g) => this.closed.has(g));
    if (all.length > 1) {
      // JavaScript: at most one of them has matched, and a reference to the others is empty.
      if (this.js) return seq(all.map((g) => this.ref(g, at)));
      // PCRE2: the first one that has matched.
      return all.slice(0, -1).reduceRight((no: Node, g) => ({ t: 'cond', n: g, yes: this.ref(g, at), no }), this.ref(all[all.length - 1]!, at));
    }
    if (n !== undefined) return this.ref(all[0] ?? n, at);
    // The group is defined later, or not at all.
    const found = new RegExp(`\\(\\?(?:P?<|')${name.replace(/[$]/g, '\\$&')}[>']`).test(this.src);
    if (!found) this.fail(`Unknown group name "${name}"`, at);
    if (this.py) this.fail(`Cannot refer to group "${name}" before it has finished`, at);
    if (this.js) return this.ref(this.groupCount + 1, at);
    return this.cannot('forward-reference', `The reference to "${name}" comes before the group itself. PCRE2 uses the text from an earlier loop pass; the other engines cannot do that.`, at);
  }

  // --- escapes ---

  hex(digits: number): number {
    const s = this.src.slice(this.pos, this.pos + digits);
    if (s.length < digits || !isHex(s)) this.fail('Incomplete escape');
    this.pos += digits;
    return parseInt(s, 16);
  }

  codePoint(cp: number, start: number): number {
    if (cp > MAX_CP) this.fail('Character code is too large', start);
    if (this.unit === 'byte' && cp > 127) {
      this.cannot('byte-escape', 'This escape stands for a single byte because the pattern is not in UTF mode. Add the u flag to the source pattern first.', start);
      return 0;
    }
    if (cp >= 0xd800 && cp <= 0xdfff) {
      if (this.pcre) this.fail('Surrogate code points are not allowed', start);
      this.cannot('surrogate', 'The pattern contains half of a surrogate pair. Python and PCRE2 text is made of whole characters, so there is nothing equivalent.', start);
      return 0;
    }
    return cp;
  }

  /** Escapes that stand for one character, in or out of a class. Returns null when it is something else. */
  charEscape(inClass: boolean): number | null {
    const start = this.pos;
    const c = this.src[this.pos + 1];
    if (c === undefined) this.fail('Pattern ends with a backslash');
    const simple: Record<string, number> = { n: 10, r: 13, t: 9, f: 12 };
    if (!this.pcre) simple.v = 11;
    if (!this.js) simple.a = 7;
    if (this.pcre) simple.e = 27;
    if (inClass) simple.b = 8;
    if (c in simple) {
      this.pos += 2;
      return simple[c]!;
    }
    if (c === 'x') {
      this.pos += 2;
      if (this.js) {
        if (!isHex(this.src.slice(this.pos, this.pos + 2)) || this.pos + 2 > this.src.length) return 0x78;
        return this.codePoint(this.hex(2), start);
      }
      if (this.py) return this.hex(2);
      if (this.eat('{')) {
        const s = this.until('}', '\\x{').trim();
        if (!isHex(s)) this.fail('Bad \\x{} escape', start);
        return this.codePoint(parseInt(s, 16), start);
      }
      const m = /^[0-9a-fA-F]{1,2}/.exec(this.src.slice(this.pos));
      if (!m) this.fail('Digits missing after \\x', start);
      this.pos += m[0].length;
      return this.codePoint(parseInt(m[0], 16), start);
    }
    if (c === 'u' && !this.pcre) {
      this.pos += 2;
      if (this.js && this.jsU && this.eat('{')) return this.codePoint(parseInt(this.until('}', '\\u{'), 16), start);
      if (this.js && !/^[0-9a-fA-F]{4}/.test(this.src.slice(this.pos))) return 0x75;
      const hi = this.hex(4);
      if (this.js && hi >= 0xd800 && hi <= 0xdbff) {
        const m = /^\\u([dD][c-fC-F][0-9a-fA-F]{2})/.exec(this.src.slice(this.pos));
        if (m && (this.jsU || !inClass)) {
          this.pos += 6;
          return (hi - 0xd800) * 0x400 + (parseInt(m[1]!, 16) - 0xdc00) + 0x10000;
        }
      }
      return this.codePoint(hi, start);
    }
    if (c === 'U' && this.py) {
      this.pos += 2;
      return this.codePoint(this.hex(8), start);
    }
    if (c === 'c' && !this.py) {
      const d = this.src[this.pos + 2];
      if (this.js) {
        if (d !== undefined && (/[a-zA-Z]/.test(d) || (inClass && /[0-9_]/.test(d)))) {
          this.pos += 3;
          return d.charCodeAt(0) % 32;
        }
        this.pos++; // the backslash stands for itself
        return 0x5c;
      }
      if (d === undefined || d < ' ' || d > '~') this.fail('\\c must be followed by a printable ASCII character', start);
      this.pos += 3;
      return d.toUpperCase().charCodeAt(0) ^ 0x40;
    }
    if (c === 'o' && this.pcre) {
      this.pos += 2;
      if (!this.eat('{')) this.fail('Missing { after \\o', start);
      const s = this.until('}', '\\o{').trim();
      if (!/^[0-7]+$/.test(s)) this.fail('Bad \\o{} escape', start);
      return this.codePoint(parseInt(s, 8), start);
    }
    if (c === 'N' && this.peek(2) === '{') {
      if (this.py) {
        const name = (this.pos += 3, this.until('}', '\\N{'));
        this.cannot('named-character', `Look up the code point of "${name}" and write it as \\uXXXX. This tool does not carry the Unicode name table.`, start);
        return 0;
      }
      const m = /^\\N\{\s*U\+([0-9a-fA-F]+)\s*\}/.exec(this.src.slice(this.pos));
      if (m) {
        if (this.unit === 'byte') this.fail('\\N{U+...} needs UTF mode', start);
        this.pos += m[0].length;
        return this.codePoint(parseInt(m[1]!, 16), start);
      }
    }
    if (isDigit(c)) return this.digits(inClass);
    if (/[a-zA-Z]/.test(c)) return null;
    this.pos++;
    return this.takeChar();
  }

  /** \0, \12, \8 and friends. Returns null when the digits are a group reference. */
  digits(inClass: boolean): number | null {
    const start = this.pos;
    const ds = /^\d+/.exec(this.src.slice(start + 1))![0];
    const octal = (max: number): number => {
      let n = 1;
      while (n < max && isOctal(this.src[start + 1 + n])) n++;
      let v = parseInt(this.src.slice(start + 1, start + 1 + n), 8);
      if (this.js && v > 255) v = parseInt(this.src.slice(start + 1, start + 1 + --n), 8);
      this.pos = start + 1 + n;
      return v;
    };
    if (this.js) {
      if (this.jsU) {
        if (ds[0] === '0') {
          this.pos += 2;
          return 0;
        }
        return null;
      }
      if (!inClass && ds[0] !== '0' && Number(ds) <= this.totalGroups) return null;
      if (!isOctal(ds[0])) {
        this.pos += 2;
        return ds.charCodeAt(0);
      }
      return octal(3);
    }
    if (this.py) {
      if (ds[0] === '0') return octal(3);
      if (/^[0-3][0-7][0-7]/.test(ds)) return octal(3);
      if (inClass) {
        if (!isOctal(ds[0])) this.fail(`Bad escape \\${ds[0]}`, start);
        const v = octal(3);
        if (v > 0o377) this.fail('Octal escape is larger than \\377', start);
        return v;
      }
      return null;
    }
    if (ds[0] === '0') return this.codePoint(octal(3), start);
    if (!inClass && (Number(ds) < 10 || Number(ds) <= this.totalGroups)) return null;
    if (!isOctal(ds[0])) {
      this.pos += 2;
      return ds.charCodeAt(0);
    }
    return this.codePoint(octal(3), start);
  }

  /** \d \w \s \h \v \p{..} and their negations. */
  classEscape(): SetItem | null {
    const start = this.pos;
    const c = this.src[this.pos + 1]!;
    const lower = c.toLowerCase();
    if ('dws'.includes(lower) || (this.pcre && 'hv'.includes(lower))) {
      this.pos += 2;
      return { t: 'esc', k: lower as EscKind, mode: this.mode(lower as EscKind), neg: c !== lower };
    }
    if (lower !== 'p' || this.py || (this.js && !this.jsU)) return null;
    this.pos += 2;
    let raw: string;
    if (this.eat('{')) raw = this.until('}', '\\p{');
    else if (this.pcre) raw = this.src[this.pos++] ?? this.fail('Malformed \\p');
    else return this.fail('Malformed \\p');
    let neg = c === 'P';
    if (this.pcre && /^\s*\^/.test(raw)) {
      neg = !neg;
      raw = raw.replace('^', '');
    }
    const loose = raw.toLowerCase().replace(/[\s_-]/g, '');
    if (this.pcre) {
      if (loose === 'xsp' || loose === 'xps') return { t: 'esc', k: 's', mode: 'pcre', neg };
      if (loose === 'xwd') return { t: 'esc', k: 'w', mode: 'pcre', neg };
    }
    const prop: Prop | null = this.pcre ? parsePcreProp(raw) : parseJsProp(raw);
    if (!prop) {
      this.cannot('property', `\\p{${raw}} is not a property this tool knows how to translate.`, start);
      return range(0);
    }
    if (this.js && this.st.i && prop.value === 'ASCII') {
      // As a range, so that \u017F and \u212A match through "s" and "k" as they do in JavaScript.
      if (this.jsV) this.vCase('\\p{ASCII}', start);
      return !neg ? range(0, 0x7f) : this.jsV ? { t: 'ranges', ranges: [[0, 0x7f]], neg } : range(0x80, MAX_CP);
    }
    if (this.unit === 'byte') {
      this.cannot('byte-escape', 'Unicode properties need the u flag here. Add it to the source pattern first.', start);
      return range(0);
    }
    if (this.st.i && prop.kind !== 'sc' && prop.kind !== 'scx' && ['Lu', 'Ll', 'Lt', 'LC', 'Uppercase', 'Lowercase', 'Cased', 'Changes_When_Lowercased', 'Changes_When_Uppercased'].includes(prop.value))
      this.cannot('cased-property', `\\p{${prop.value}} together with the i flag has different rules in each engine. Remove the i flag or use \\p{L}.`, start);
    return { t: 'prop', prop, neg };
  }

  /** \d, \p{..} and so on. With the v flag a negated one is turned round after case is folded, not before. */
  shorthand(it: SetItem): Node {
    if (it.t === 'ranges' && it.neg) return this.set(it.ranges.map(([lo, hi]) => range(lo, hi)), true);
    return this.jsV && this.st.i && it.t === 'prop' && it.neg ? this.set([{ ...it, neg: false }], true) : this.set([it]);
  }
  set(items: SetItem[], neg = false): Node {
    const all = [...items];
    // When JavaScript ignores case, a property matches every other case of its characters as well. Elsewhere it does not.
    if (this.js && this.fold)
      for (const it of items) {
        const extra = it.t === 'prop' ? otherCases(it.prop, it.neg, this.fold) : [];
        if (extra.length && !all.some((x) => x.t === 'ranges' && x.ranges === extra)) all.push({ t: 'ranges', ranges: extra, neg: false });
      }
    return { t: 'set', neg, items: all, i: this.fold };
  }

  escape(): { node: Node; repeatable: boolean } | null {
    const start = this.pos;
    const c = this.src[this.pos + 1];
    if (c === undefined) this.fail('Pattern ends with a backslash');
    const zero = (node: Node) => {
      this.pos += 2;
      return { node, repeatable: false };
    };
    const one = (node: Node) => {
      this.pos += 2;
      return { node, repeatable: true };
    };
    if (c === 'b' || c === 'B') return zero({ t: 'wordb', neg: c === 'B', mode: this.mode('w') });
    if (this.py) {
      if (c === 'A') return zero({ t: 'assert', k: 'bos' });
      if (c === 'Z' || c === 'z') return zero({ t: 'assert', k: 'eos' });
    }
    if (this.pcre) {
      switch (c) {
        case 'A': return zero({ t: 'assert', k: 'bos' });
        case 'Z': return zero({ t: 'assert', k: 'eosnl' });
        case 'z': return zero({ t: 'assert', k: 'eos' });
        case 'G': {
          const node: Node = { t: 'assert', k: 'search' };
          this.gSeen.push(node);
          return zero(node);
        }
        case 'Q':
          this.pos += 2;
          this.quoting = true;
          return null;
        case 'E':
          this.pos += 2;
          return null;
        case 'R':
          return one({ t: 'atomic', body: { t: 'alt', items: [seq([{ t: 'char', cp: 13, i: null }, { t: 'char', cp: 10, i: null }]), { t: 'set', neg: false, i: null, stray: this.unit === 'byte', items: this.unit === 'byte' ? [range(10, 13)] : [range(10, 13), range(0x85), range(0x2028, 0x2029)] }] } });
        case 'N':
          if (this.peek(2) !== '{' || /^\{[\d ,]+\}/.test(this.src.slice(this.pos + 2))) return one({ t: 'dot', excl: 'lf' });
          break;
        case 'X':
          if (this.unit === 'byte') return one(this.cannot('grapheme', '\\X looks at single bytes because the pattern is not in UTF mode. Add the u flag to the source pattern first.', start));
          return one({ t: 'grapheme' });
        case 'K':
          if (this.looking) this.fail('\\K is not allowed in a lookaround', start);
          return zero({ t: 'keep' });
        case 'C': return one(this.cannot('code-unit', '\\C matches one raw code unit and exists only in PCRE2.', start));
        case 'g': return { node: this.gRef(start), repeatable: true };
        case 'k': {
          this.pos += 2;
          const close = { '{': '}', '<': '>', "'": "'" }[this.peek() ?? ''];
          if (!close) this.fail('Bad \\k reference', start);
          this.pos++;
          return { node: this.namedRef(this.name(close!).trim(), start), repeatable: true };
        }
      }
    }
    if (this.js && c === 'k' && (this.jsU || this.hasNamed)) {
      this.pos += 3;
      return { node: this.namedRef(this.name('>'), start), repeatable: true };
    }
    const cls = this.classEscape();
    if (cls) return { node: this.shorthand(cls), repeatable: true };
    const cp = this.charEscape(false);
    if (cp !== null) return this.literal(cp);
    if (isDigit(c)) {
      // Python reads at most two digits; the others read them all.
      const ds = (this.py ? /^\d{1,2}/ : /^\d+/).exec(this.src.slice(this.pos + 1))![0];
      this.pos += 1 + ds.length;
      return { node: this.ref(Number(ds), start), repeatable: true };
    }
    return this.unknownEscape(c, start);
  }

  unknownEscape(c: string, start: number): { node: Node; repeatable: boolean } {
    if (!this.js) this.fail(`Unknown escape \\${c}`, start);
    if ('AZzGQEKRXhHae'.includes(c))
      this.notes.push({ kind: 'safe', code: 'letter-escape', index: start, message: `In JavaScript without the u flag, \\${c} is just the letter "${c}". It was kept as a letter; if you meant the ${c === 'a' || c === 'e' ? 'control character' : 'PCRE meaning'}, fix the source pattern.` });
    this.pos += 2;
    return this.literal(c.charCodeAt(0));
  }

  gRef(start: number): Node {
    this.pos += 2;
    const rest = this.src.slice(this.pos);
    if (/^[<']/.test(rest)) {
      this.pos++;
      return this.call(this.until(rest[0] === '<' ? '>' : "'", '\\g').trim(), start);
    }
    const m = /^(?:\{\s*([+-]?\d+)\s*\}|([+-]?\d+)|\{\s*([^}]+?)\s*\})/.exec(rest);
    if (!m) this.fail('Bad \\g reference', start);
    this.pos += m[0].length;
    if (m[3] !== undefined) return this.namedRef(m[3], start);
    const s = (m[1] ?? m[2])!;
    const n = s[0] === '-' ? this.groupCount + 1 + Number(s) : s[0] === '+' ? this.groupCount + Number(s) : Number(s);
    return this.ref(n, start);
  }

  // --- character classes ---

  charClass(start: number): Node {
    if (this.jsV) return this.classSet(start);
    // PCRE2 reads [.x.] and [=x=] as POSIX syntax, and [:x:] is only allowed inside a class.
    if (this.pcre && POSIX_LIKE.test(this.src.slice(this.pos))) this.fail('POSIX syntax is only allowed inside a character class', start);
    const neg = this.eat('^');
    const items: SetItem[] = [];
    let first = true;
    let quoting = false;
    const wide = (cp: number, at: number) => {
      if ((this.unit === 'utf16' && cp > 0xffff) || (this.unit === 'byte' && cp > 127))
        this.cannot('split-char', `"${String.fromCodePoint(cp)}" is split into parts inside the class because the pattern is not in Unicode mode. Add the u flag to the source pattern first.`, at);
      return cp;
    };
    const member = (): SetItem | null => {
      const at = this.pos;
      if (quoting) return range(wide(this.takeChar(), at));
      if (this.peek() === '[' && this.pcre) {
        const m = /^\[([:.=])(\^?)([a-zA-Z]*)\1\]/.exec(this.src.slice(this.pos));
        if (m) return this.posix(m, at);
        if (POSIX_LIKE.test(this.src.slice(this.pos + 1))) this.fail('Unknown POSIX class name', at);
      }
      if (this.peek() !== '\\') return range(wide(this.wholeChar(this.takeChar(), at), at));
      const next = this.src[this.pos + 1];
      if (this.pcre && next === 'N') this.fail('\\N is not allowed in a class', at);
      if (next !== undefined) {
        const cls = this.classEscape();
        if (cls) return cls;
      }
      const cp = this.charEscape(true);
      if (cp !== null) return range(wide(cp, at));
      if (this.js) {
        this.pos += 2;
        return range(next!.charCodeAt(0));
      }
      return this.fail(`Unknown escape \\${next} in a character class`, at);
    };
    const skipQuote = () => {
      if (!this.pcre) return;
      for (;;) {
        if (this.eat('\\E')) quoting = false;
        else if (!quoting && this.eat('\\Q')) quoting = true;
        else if (!quoting && this.st.xx && /[ \t]/.test(this.peek() ?? '')) this.pos++;
        else return;
      }
    };
    for (;;) {
        skipQuote();
        const c = this.peek();
        if (c === undefined) this.fail('Unterminated character class', start);
        if (c === ']' && !quoting && (this.js || !first)) {
          this.pos++;
          break;
        }
        first = false;
        const from = this.pos;
        const lo = member()!;
        skipQuote();
        if (quoting || this.peek() !== '-') {
          items.push(lo);
          continue;
        }
        const dash = this.pos;
        this.pos++;
        skipQuote();
        const end = this.peek();
        if (end === undefined) this.fail('Unterminated character class', start);
        if (end === ']' && !quoting) {
          items.push(lo, range(0x2d));
          continue;
        }
        if (this.pcre && this.lastPosix && this.lastPosix === dash) {
          // PCRE2 rejects a range that starts with a POSIX class.
          this.fail('Invalid range in character class', dash);
        }
        const hi = member()!;
        if (lo.t !== 'range' || hi.t !== 'range') {
          if (!this.js || this.jsU) this.fail('Invalid range in character class', from);
          items.push(lo, range(0x2d), hi);
        } else {
          if (lo.lo > hi.lo) this.fail('Range out of order in character class', from);
          items.push(range(lo.lo, hi.lo));
        }
      }
    items.push(...this.more.splice(0));
    if (items.length === 0) return neg ? { t: 'dot', excl: 'none' } : { t: 'never' };
    return this.set(items, neg);
  }
  lastPosix = 0;
  /** Further members that one POSIX class stands for. */
  more: SetItem[] = [];
  /** Without UCP the classes are ASCII whatever (?-a) says. */
  asciiBase = false;

  // --- classes with the v flag: nested classes, && and --, and \q{...} ---

  /** A class as written with the v flag. Called just after the opening bracket; the engine has checked the syntax. */
  classSet(start: number): Node {
    this.setSyntax = false;
    const { one, strings } = this.classOperands(start);
    if (this.setSyntax) this.notes.push({ kind: 'safe', code: 'set-operations', message: 'Nested classes, &&, -- and \\q{...} inside a class belong to the v flag. The class was worked out and written in plain form: what is taken away becomes a (?!...) in front, and longer strings become alternatives.', index: start });
    if (strings.length === 0) return one;
    // The specification tries the longest string first, then single characters, then the empty string.
    const text = (cps: number[]): Node => seq(cps.map((cp): Node => ({ t: 'char', cp, i: this.fold })));
    const long = strings.filter((x) => x.length > 1).sort((a, b) => b.length - a.length).map(text);
    const empty = strings.filter((x) => x.length === 0).map(text);
    return { t: 'alt', items: [...long, ...(one.t === 'never' ? [] : [one]), ...empty] };
  }

  setSyntax = false;

  classOperands(start: number): ClassValue {
    const neg = this.eat('^');
    let value: ClassValue | null = null;
    let op: 'union' | 'and' | 'minus' = 'union';
    while (!this.eat(']')) {
      if (this.peek() === undefined) this.fail('Unterminated character class', start);
      if (this.eat('&&')) op = 'and';
      else if (this.eat('--')) op = 'minus';
      if (op !== 'union') this.setSyntax = true;
      const next = this.classOperand();
      value = value === null ? next : this.combine(value, next, op);
    }
    value ??= { one: { t: 'never' }, strings: [] };
    return neg ? { one: this.invert(value.one), strings: [] } : value;
  }

  classOperand(): ClassValue {
    const at = this.pos;
    if (this.at('[') || this.at('\\q{')) this.setSyntax = true;
    if (this.eat('[')) return this.classOperands(at);
    if (this.eat('\\q{')) {
      const strings: number[][] = [[]];
      for (;;) {
        if (this.peek() === undefined) this.fail('Missing } after \\q{', at);
        if (this.eat('}')) break;
        if (this.eat('|')) strings.push([]);
        else strings[strings.length - 1]!.push(this.classChar());
      }
      // A string of one character is the same as that character.
      const single = strings.filter((x) => x.length === 1).map((x) => range(x[0]!));
      if (this.fold && strings.some((x) => x.length === 1 && variants(x[0]!, this.fold!).length > 1)) this.vCase(`\\q{${String.fromCodePoint(strings.find((x) => x.length === 1 && variants(x[0]!, this.fold!).length > 1)![0]!)}}`, at);
      return { one: single.length ? this.set(single) : { t: 'never' }, strings: this.distinct(strings.filter((x) => x.length !== 1)) };
    }
    if (this.peek() === '\\') {
      const cls = this.classEscape();
      if (cls) return { one: this.shorthand(cls), strings: [] };
    }
    const lo = this.classChar();
    if (this.peek() !== '-' || this.at('--')) return { one: this.set([range(lo)]), strings: [] };
    this.pos++;
    return { one: this.set([range(lo, this.classChar())]), strings: [] };
  }

  vCase(what: string, index: number): void {
    this.notes.push({ kind: 'differs', code: 'v-ignore-case', message: `With the v and i flags together, ${what} should match the other case too. Chrome and Node leave that out; the converted pattern does what the specification says.`, index });
  }

  classChar(): number {
    if (this.peek() !== '\\') return this.takeChar();
    const cp = this.charEscape(true);
    if (cp !== null) return cp;
    this.pos += 2; // an escaped punctuation mark
    return this.src.charCodeAt(this.pos - 1);
  }

  /** One string for each that the i flag makes equal. */
  distinct(strings: number[][]): number[][] {
    const seen = new Set<string>();
    return strings.filter((x) => {
      const k = this.foldKey(x);
      return !seen.has(k) && !!seen.add(k);
    });
  }
  foldKey(cps: number[]): string { return cps.map((cp) => (this.fold ? Math.min(...variants(cp, this.fold)) : cp)).join(); }

  combine(a: ClassValue, b: ClassValue, op: 'union' | 'and' | 'minus'): ClassValue {
    if (op === 'union') return { one: this.union(a.one, b.one), strings: this.distinct([...a.strings, ...b.strings]) };
    const inB = new Set(b.strings.map((x) => this.foldKey(x)));
    return { one: this.both(op === 'and' ? b.one : this.invert(b.one), a.one), strings: a.strings.filter((x) => inB.has(this.foldKey(x)) === (op === 'and')) };
  }

  /** The characters a one-character node matches, when they do not depend on Unicode tables. */
  listed(n: Node): Range[] | null {
    if (n.t === 'never') return [];
    if (n.t === 'dot') return [[0, MAX_CP]];
    if (n.t !== 'set') return null;
    const all: Range[] = [];
    const folding: Range[] = [];
    for (const it of n.items) {
      if (it.t === 'prop') return null;
      const c = it.t === 'range' ? { ranges: [[it.lo, it.hi] as Range], gcs: [], neg: false } : it.t === 'ranges' ? { ranges: it.ranges, gcs: [], neg: it.neg } : { ...escContents(it.k, it.mode), neg: it.neg };
      if (c.gcs.length) return null;
      (it.t === 'range' ? folding : all).push(...(c.neg ? complement(c.ranges) : c.ranges));
    }
    const closed = normalise([...all, ...(n.i ? closeOver(folding, n.i) : folding)]);
    return n.neg ? complement(closed) : closed;
  }
  fromList(ranges: Range[]): Node {
    const list = normalise(ranges);
    if (list.length === 0) return { t: 'never' };
    const out = complement(list);
    if (out.length === 0) return { t: 'dot', excl: 'none' };
    // Written from whichever side is shorter.
    return out.length < list.length ? this.set(out.map(([lo, hi]) => range(lo, hi)), true) : this.set(list.map(([lo, hi]) => range(lo, hi)));
  }
  invert(n: Node): Node {
    if (n.t === 'never') return { t: 'dot', excl: 'none' };
    if (n.t === 'dot') return { t: 'never' };
    if (n.t === 'set') return { ...n, neg: !n.neg };
    return { t: 'seq', items: [{ t: 'look', ahead: true, neg: true, body: n }, { t: 'dot', excl: 'none' }] };
  }
  union(a: Node, b: Node): Node {
    if (a.t === 'never') return b;
    if (b.t === 'never' || a.t === 'dot') return a;
    if (b.t === 'dot') return b;
    if (a.t === 'set' && b.t === 'set' && !a.neg && !b.neg) return this.set([...a.items, ...b.items]);
    const [x, y] = [this.listed(a), this.listed(b)];
    if (x && y) return this.fromList([...x, ...y]);
    return { t: 'alt', items: [...(a.t === 'alt' ? a.items : [a]), ...(b.t === 'alt' ? b.items : [b])] };
  }
  /** Characters that both match: the first as a lookahead in front of the second, unless the list is known. */
  both(a: Node, b: Node): Node {
    if (a.t === 'never' || b.t === 'never') return { t: 'never' };
    if (a.t === 'dot') return b;
    if (b.t === 'dot') return a;
    const [x, y] = [this.listed(a), this.listed(b)];
    if (x && y) return this.fromList(complement([...complement(x), ...complement(y)]));
    if (a.t === 'set' && a.neg) return seq([{ t: 'look', ahead: true, neg: true, body: { ...a, neg: false } }, b]);
    return seq([{ t: 'look', ahead: true, neg: false, body: a }, b]);
  }

  posix(m: RegExpExecArray, at: number): SetItem {
    if (m[1] !== ':') this.fail('POSIX collating elements are not supported', at);
    const name = m[3]!;
    const neg = m[2] === '^';
    const u = !this.st.a;
    this.pos += m[0].length;
    this.lastPosix = this.pos;
    const gc = (value: string): SetItem => ({ t: 'prop', prop: { kind: 'gc', value }, neg });
    const many = (...ranges: [number, number][]): SetItem => ({ t: 'ranges', ranges, neg });
    switch (name) {
      case 'digit': return { t: 'esc', k: 'd', mode: u ? 'uni' : 'ascii', neg };
      case 'word': return { t: 'esc', k: 'w', mode: u ? 'pcre' : 'ascii', neg };
      case 'space': return { t: 'esc', k: 's', mode: u ? 'pcre' : 'ascii', neg };
      case 'alpha': if (u) return gc('L'); return many([0x41, 0x5a], [0x61, 0x7a]);
      case 'lower': if (u) return gc('Ll'); return many(...(this.st.i ? LETTERS : [LETTERS[1]!]));
      case 'upper': if (u) return gc('Lu'); return many(...(this.st.i ? LETTERS : [LETTERS[0]!]));
      case 'alnum': if (!u) return many([0x30, 0x39], [0x41, 0x5a], [0x61, 0x7a]); break;
      case 'ascii': return many([0, 0x7f]);
      case 'xdigit': if (!u) return many([0x30, 0x39], [0x41, 0x46], [0x61, 0x66]); break;
      case 'blank': if (u) return { t: 'esc', k: 'h', mode: 'uni', neg }; return many([9, 9], [0x20, 0x20]);
      case 'cntrl': if (u) return gc('Cc'); return many([0, 0x1f], [0x7f, 0x7f]);
      case 'punct': if (!u) return many([0x21, 0x2f], [0x3a, 0x40], [0x5b, 0x60], [0x7b, 0x7e]); break;
      case 'graph': if (!u) return many([0x21, 0x7e]); break;
      case 'print': if (!u) return many([0x20, 0x7e]); break;
      default: this.fail(`Unknown POSIX class name "${name}"`, at);
    }
    // These stand for several properties at once in Unicode mode.
    const prop = (value: string): SetItem => ({ t: 'prop', prop: { kind: 'gc', value }, neg: false });
    const all: SetItem[] = [];
    if (name === 'alnum') all.push(prop('L'), prop('N'));
    else if (name === 'xdigit') all.push(range(0x30, 0x39), range(0x41, 0x46), range(0x61, 0x66), range(0xff10, 0xff19), range(0xff21, 0xff26), range(0xff41, 0xff46));
    else if (name === 'punct') all.push(prop('P'), ...[...'$+<=>^`|~'].map((c) => range(c.charCodeAt(0))));
    else {
      all.push(...['L', 'M', 'N', 'P', 'S'].map(prop), { t: 'ranges', ranges: GLYPH_FORMATS, neg: false });
      if (name === 'print') all.push(prop('Zs'), range(0x180e));
    }
    if (neg) {
      this.cannot('posix-class', `[:^${name}:] stands for everything outside several Unicode properties, which cannot be one member of a class elsewhere. Use [^[:${name}:]] when it is the only member.`, at);
      return range(0);
    }
    this.more.push(...all.slice(1));
    return all[0]!;
  }
}

/** What a class with the v flag matches: one character, or one of a list of longer (or empty) strings. */
type ClassValue = { one: Node; strings: number[][] };
