import { type EscKind, type EscMode, type Flavour, type Fold, type Node, type Note, type Parsed, type Prop, RegexSyntaxError, type SetItem, type Unit, seq, walk } from './ast.ts';
import { canBacktrack, groupBodies, len, pcreLookbehindError } from './analyse.ts';
import { MAX_CP } from './charset.ts';
import { parseJsProp, parsePcreProp } from './props.ts';

type State = { i: boolean; m: boolean; s: boolean; x: boolean; xx: boolean; n: boolean; U: boolean; a: boolean };

const ALLOWED: Record<Flavour, string> = { js: 'dgimsuvy', python: 'imsxau', pcre2: 'imsxnuADUJ' };

export const FLAG_HELP: Record<Flavour, Record<string, string>> = {
  js: { d: 'hasIndices', g: 'global', i: 'ignoreCase', m: 'multiline', s: 'dotAll', u: 'unicode', v: 'unicodeSets', y: 'sticky' },
  python: { i: 're.IGNORECASE', m: 're.MULTILINE', s: 're.DOTALL', x: 're.VERBOSE', a: 're.ASCII', u: 're.UNICODE (the default)' },
  pcre2: {
    i: 'PCRE2_CASELESS', m: 'PCRE2_MULTILINE', s: 'PCRE2_DOTALL', x: 'PCRE2_EXTENDED', n: 'PCRE2_NO_AUTO_CAPTURE',
    u: 'PCRE2_UTF | PCRE2_UCP', A: 'PCRE2_ANCHORED', D: 'PCRE2_DOLLAR_ENDONLY', U: 'PCRE2_UNGREEDY', J: 'PCRE2_DUPNAMES',
  },
};

const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';
const isOctal = (c: string | undefined) => c !== undefined && c >= '0' && c <= '7';
const isHex = (s: string) => /^[0-9a-fA-F]+$/.test(s);
const LETTERS: [number, number][] = [[0x41, 0x5a], [0x61, 0x7a]];
const range = (lo: number, hi = lo): SetItem => ({ t: 'range', lo, hi });

/** What PCRE2 takes for POSIX syntax: [:…:], [.….] or [=…=], seen from just after the bracket. */
const POSIX_LIKE = /^([:.=])(?:\\[\]\\]|(?!\[\1|\\[\]\\])[^\]])*?\1\]/;

class Parser {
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
  notes: Note[] = [];
  open: number[] = [];
  closed = new Set<number>();
  pendingNames: { name: string; index: number; node: { n: number } }[] = [];
  droppedLayout = false;
  /** Where the piece that starts at each index ends, to give notes a span. */
  ends = new Map<number, number>();

  constructor(src: string, flags: string, flavour: Flavour) {
    this.src = src;
    this.flavour = flavour;
    for (const f of flags) if (!ALLOWED[flavour].includes(f)) throw new RegexSyntaxError(`Unknown ${flavour} flag "${f}"`, 0);
    const has = (f: string) => flags.includes(f);
    this.st = { i: has('i'), m: has('m'), s: has('s'), x: has('x'), xx: false, n: has('n'), U: has('U'), a: has('a') };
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
      } else if (c === '(') {
        const rest = this.src.slice(i + 1);
        if (/^\?(P?<(?![=!])|'(?=[^']*'))/.test(rest)) {
          this.totalGroups++;
          this.hasNamed = true;
        } else if (rest.startsWith('?#')) {
          const e = this.src.indexOf(')', i);
          i = e < 0 ? this.src.length : e;
        } else if (/^\?\((?![?*])/.test(rest)) i += 2; // the condition in (?(1)...) is not a group
        else if (!/^[?*]/.test(rest) && !noCapture) this.totalGroups++;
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
    }
    node = this.liftG(node);
    this.checkLookbehinds(node);
    if (this.droppedLayout)
      this.notes.unshift({ kind: 'safe', code: 'verbose', message: 'Comments and layout whitespace were removed. The converted pattern is written in the compact form.' });
    for (const n of this.notes) if (n.index !== undefined) n.spans = [[n.index, this.ends.get(n.index) ?? Math.min(n.index + 1, this.src.length)]];
    return { flavour: this.flavour, node, groupCount: this.groupCount, names: this.names, unit: this.unit, sticky: this.sticky, notes: this.notes };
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
      if (this.names.has(name)) {
        if (this.py) this.fail(`Redefinition of group name "${name}"`, start);
        this.cannot('duplicate-name', `The group name "${name}" is used more than once. Duplicate names are not supported.`, start);
      } else this.names.set(name, n);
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
    const body = this.inner();
    this.behind--;
    return body;
  }
  behind = 0;

  skipGroup(): void {
    // Parse and discard, so that positions and group numbers stay right.
    this.alternatives();
    this.close();
  }

  group(start: number): { node: Node; repeatable: boolean } | null {
    const done = (node: Node, repeatable = true) => ({ node, repeatable });
    if (this.pcre && this.peek() === '*') return this.verb(start);
    if (this.peek() !== '?') {
      if (this.st.n) return done(this.inner());
      return done(this.capture(null, start));
    }
    this.pos++;
    if (this.eat(':')) return done(this.inner());
    if (this.eat('=')) return done({ t: 'look', ahead: true, neg: false, body: this.inner() });
    if (this.eat('!')) return done({ t: 'look', ahead: true, neg: true, body: this.inner() });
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
      if (this.eat('|')) {
        const node = this.cannot('branch-reset', 'Branch reset groups (?|...) reuse group numbers, and neither JavaScript nor Python has them.', start);
        this.skipGroup();
        return done(node);
      }
      if (/^(R|[+-]?\d|&|P>|C)/.test(this.src.slice(this.pos))) {
        const callout = this.peek() === 'C';
        this.until(')', 'group');
        return done(
          callout
            ? this.cannot('callout', 'Callouts (?C) call back into the host program and exist only in PCRE2.', start)
            : this.cannot('recursion', 'Recursion and subroutine calls exist only in PCRE2. Python\'s re and JavaScript have no equivalent.', start),
        );
      }
    }
    const node = this.scopedFlags(start);
    return node ? done(node) : null;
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
          else if (f === 'a' || f === 'r') this.cannot('pcre-ascii-option', `The inline option "${f}" (restrict to ASCII) is not supported by this tool yet.`, start);
          else if (f !== 'J' && !'DSWPT'.includes(f)) this.fail(`Unknown inline option "${f}"`, start);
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
      const body = this.inner();
      return { node: kind === '>' ? { t: 'atomic', body } : { t: 'look', ahead: !kind.startsWith('<'), neg: kind.endsWith('!'), body, at: start }, repeatable: true };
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
    } else if (this.pcre && /^(R\d*|R&\w+|DEFINE|VERSION.*)$/.test(ref) && !this.names.has(ref)) {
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
    if (n !== undefined) return this.ref(n, at);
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
    if (this.unit === 'byte') {
      this.cannot('byte-escape', 'Unicode properties need the u flag here. Add it to the source pattern first.', start);
      return range(0);
    }
    if (this.st.i && prop.kind !== 'sc' && prop.kind !== 'scx' && ['Lu', 'Ll', 'Lt', 'LC', 'Uppercase', 'Lowercase', 'Cased', 'Changes_When_Lowercased', 'Changes_When_Uppercased'].includes(prop.value))
      this.cannot('cased-property', `\\p{${prop.value}} together with the i flag has different rules in each engine. Remove the i flag or use \\p{L}.`, start);
    return { t: 'prop', prop, neg };
  }

  set(items: SetItem[], neg = false): Node { return { t: 'set', neg, items, i: this.fold }; }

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
        case 'X': return one(this.cannot('grapheme', '\\X (one user-visible character) has no equivalent in Python\'s re or JavaScript.', start));
        case 'K': return zero(this.cannot('reset-start', '\\K moves the start of the match. Use a lookbehind, or a capture group around the part you want.', start));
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
    if (cls) return { node: this.set([cls]), repeatable: true };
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
      this.until(rest[0] === '<' ? '>' : "'", '\\g');
      if (rest[0] === "'") this.until("'", '\\g');
      return this.cannot('recursion', 'Subroutine calls exist only in PCRE2.', start);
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
      if (this.jsV && (this.peek() === '[' || this.at('--') || this.at('&&') || this.at('\\q'))) {
        this.cannot('set-operations', 'Nested classes and set operations from the v flag are not supported by this tool yet.', at);
        throw new Unsupported();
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
    try {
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
    } catch (e) {
      if (!(e instanceof Unsupported)) throw e;
      this.pos = this.endOfClass(start);
      return { t: 'empty' };
    }
    if (items.length === 0) return neg ? { t: 'dot', excl: 'none' } : { t: 'never' };
    return this.set(items, neg);
  }
  lastPosix = 0;

  endOfClass(start: number): number {
    let depth = 0;
    for (let i = start; i < this.src.length; i++) {
      if (this.src[i] === '\\') i++;
      else if (this.src[i] === '[') depth++;
      else if (this.src[i] === ']' && --depth === 0) return i + 1;
    }
    return this.src.length;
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
      case 'lower': if (u && !this.st.i) return gc('Ll'); if (!u) return many(...(this.st.i ? LETTERS : [LETTERS[1]!])); break;
      case 'upper': if (u && !this.st.i) return gc('Lu'); if (!u) return many(...(this.st.i ? LETTERS : [LETTERS[0]!])); break;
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
    this.cannot('posix-class', `[:${neg ? '^' : ''}${name}:] is not supported in Unicode mode by this tool yet. Write the characters out instead.`, at);
    return range(0);
  }
}

class Unsupported extends Error {}

export const parse = (pattern: string, flags: string, flavour: Flavour): Parsed => new Parser(pattern, flags, flavour).parse();
